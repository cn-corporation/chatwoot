import { createStore } from 'vuex';
import { flushPromises } from '@vue/test-utils';
import conversations from 'dashboard/store/modules/conversations';
import conversationLabels from 'dashboard/store/modules/conversationLabels';
import types from 'dashboard/store/mutation-types';
import MessageApi from 'dashboard/api/inbox/message';
import ConversationApi from 'dashboard/api/inbox/conversation';
import ChatwootExtraAPI from 'dashboard/api/chatwootExtra';
import { emitter } from 'shared/helpers/mitt';
import {
  resetThreadCache,
  threadFlight,
} from 'dashboard/store/modules/conversations/threadCache';

vi.mock('dashboard/api/inbox/message', () => ({
  default: { getLatestMessages: vi.fn(), getPreviousMessages: vi.fn() },
}));

vi.mock('dashboard/api/inbox/conversation', () => ({
  default: { markMessageRead: vi.fn(), getAllAttachments: vi.fn() },
}));

vi.mock('dashboard/api/chatwootExtra', () => ({
  default: { markConversationAsRead: vi.fn() },
}));

const NOW = Date.parse('2026-12-07T10:00:00.000Z');
const PENDING_ID = '5d1b5a5e-4c1f-4a4e-9a51-0c4b2f9b6f10';

const idRange = (from, to) =>
  Array.from({ length: to - from + 1 }, (_, index) => from + index);

const messageFor = (id, overrides = {}) => ({
  id,
  conversation_id: 2,
  content: `message ${id}`,
  status: 'sent',
  message_type: 0,
  created_at: 1000 + id,
  updated_at: '2026-12-07T09:00:00.000Z',
  ...overrides,
});

const pageOf = (ids, { epoch = 1, labels = ['vip'] } = {}) => ({
  data: {
    meta: { labels, workflow_epoch: epoch, agent_last_seen_at: 999999 },
    payload: ids.map(id => messageFor(id)),
  },
});

const rowFor = (overrides = {}) => ({
  id: 2,
  inbox_id: 1,
  status: 'open',
  labels: ['support'],
  unread_count: 3,
  agent_last_seen_at: 1005,
  timestamp: 1012,
  updated_at: 100,
  meta: { sender: { id: 7 } },
  messages: [messageFor(12)],
  ...overrides,
});

const windowRow = (overrides = {}) =>
  rowFor({
    messages: idRange(10, 29).map(id => messageFor(id)),
    dataFetched: true,
    allMessagesLoaded: true,
    windowEpoch: 1,
    windowReconciledAt: NOW - 60000,
    ...overrides,
  });

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

/**
 * Builds a store with the real conversations and conversationLabels modules,
 * a stub conversationMetadata module and a stub contacts module.
 */
const buildStore = ({
  instantSwitch = true,
  rows = [rowFor()],
  selectedChatId = null,
  attachments = {},
  attachmentsLoaded = {},
} = {}) => {
  const metadata = vi.fn();
  const store = createStore({
    modules: {
      conversations: {
        ...conversations,
        state: () => ({
          ...structuredClone(conversations.state),
          instantSwitch,
          allConversations: rows,
          selectedChatId,
          attachments,
          attachmentsLoaded,
        }),
      },
      conversationLabels: {
        ...conversationLabels,
        state: () => ({ records: {}, uiFlags: {} }),
      },
      conversationMetadata: {
        namespaced: true,
        mutations: { [types.SET_CONVERSATION_METADATA]: metadata },
      },
      contacts: { namespaced: true, actions: { setContact: () => {} } },
    },
  });
  const row = id =>
    store.state.conversations.allConversations.find(c => c.id === id);
  const idsOf = id => row(id).messages.map(m => m.id);
  return { store, metadata, row, idsOf };
};

describe('reconcileThread', () => {
  beforeEach(() => {
    resetThreadCache();
    ConversationApi.getAllAttachments.mockResolvedValue({
      data: { payload: [] },
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('B2: open = paint the window, then reconcile', () => {
    it('a hit commits the selection and resolves before the page arrives', async () => {
      const request = deferred();
      MessageApi.getLatestMessages.mockReturnValue(request.promise);
      const { store, row, idsOf } = buildStore({ rows: [windowRow()] });

      let resolved = false;
      store.dispatch('setActiveChat', { data: row(2) }).then(() => {
        resolved = true;
      });
      await flushPromises();

      expect(resolved).toBe(true);
      expect(store.state.conversations.selectedChatId).toBe(2);
      expect(row(2).dataFetched).toBe(true);
      expect(row(2).allMessagesLoaded).toBe(true);
      expect(MessageApi.getLatestMessages).toHaveBeenCalledTimes(1);

      request.resolve(pageOf(idRange(12, 31)));
      await flushPromises();

      expect(idsOf(2)).toEqual(idRange(10, 31));
      expect(row(2).windowReconciledAt).toBe(NOW);
      expect(ConversationApi.markMessageRead).not.toHaveBeenCalled();
      expect(ChatwootExtraAPI.markConversationAsRead).not.toHaveBeenCalled();
    });

    it('a miss resolves after the page and sets dataFetched', async () => {
      const request = deferred();
      MessageApi.getLatestMessages.mockReturnValue(request.promise);
      const { store, row, idsOf } = buildStore();

      let resolved = false;
      store.dispatch('setActiveChat', { data: row(2) }).then(() => {
        resolved = true;
      });
      await flushPromises();

      expect(resolved).toBe(false);
      expect(store.state.conversations.selectedChatId).toBe(2);
      expect(row(2).dataFetched).toBeUndefined();

      request.resolve(pageOf(idRange(5, 12)));
      await flushPromises();

      expect(resolved).toBe(true);
      expect(row(2).dataFetched).toBe(true);
      expect(row(2).allMessagesLoaded).toBe(true);
      expect(row(2).windowEpoch).toBe(1);
      expect(idsOf(2)).toEqual(idRange(5, 12));
    });

    it('requests the latest page by id', async () => {
      MessageApi.getLatestMessages.mockResolvedValue(pageOf([12]));
      const { store, row } = buildStore();

      await store.dispatch('setActiveChat', { data: row(2) });

      expect(MessageApi.getLatestMessages).toHaveBeenCalledWith(2, {
        fresh: false,
      });
      expect(MessageApi.getPreviousMessages).not.toHaveBeenCalled();
    });

    it('a row with messages: [] gets its window', async () => {
      MessageApi.getLatestMessages.mockResolvedValue(pageOf([10, 11, 12]));
      const { store, row, idsOf } = buildStore({
        rows: [rowFor({ messages: [] })],
      });

      await store.dispatch('setActiveChat', { data: row(2) });

      expect(idsOf(2)).toEqual([10, 11, 12]);
      expect(row(2).dataFetched).toBe(true);
    });

    it('a missing row still sends the request and the commit is a no-op', async () => {
      MessageApi.getLatestMessages.mockResolvedValue(pageOf([10, 11, 12]));
      const { store } = buildStore({ rows: [] });

      await store.dispatch('reconcileThread', { id: 2 });

      expect(MessageApi.getLatestMessages).toHaveBeenCalledWith(2, {
        fresh: false,
      });
      expect(store.state.conversations.allConversations).toEqual([]);
    });

    it('skips the request when reconciled 4999 ms ago, not at 5000 ms', async () => {
      MessageApi.getLatestMessages.mockResolvedValue(pageOf(idRange(12, 31)));
      const { store } = buildStore({
        rows: [windowRow({ windowReconciledAt: NOW - 4999 })],
      });

      await store.dispatch('reconcileThread', { id: 2 });
      expect(MessageApi.getLatestMessages).not.toHaveBeenCalled();

      vi.setSystemTime(NOW + 1);
      await store.dispatch('reconcileThread', { id: 2 });
      expect(MessageApi.getLatestMessages).toHaveBeenCalledTimes(1);
    });

    it('a stale window is reconciled even when recent', async () => {
      MessageApi.getLatestMessages.mockResolvedValue(pageOf(idRange(12, 31)));
      const { store, row } = buildStore({
        rows: [windowRow({ windowReconciledAt: NOW - 1, windowStale: true })],
      });

      await store.dispatch('reconcileThread', { id: 2 });

      expect(MessageApi.getLatestMessages).toHaveBeenCalledTimes(1);
      expect(row(2).windowStale).toBe(false);
    });

    it('two calls while one is in flight make one request', async () => {
      const request = deferred();
      MessageApi.getLatestMessages.mockReturnValue(request.promise);
      const { store, idsOf } = buildStore({ rows: [windowRow()] });

      const first = store.dispatch('reconcileThread', { id: 2 });
      const second = store.dispatch('reconcileThread', { id: 2 });
      request.resolve(pageOf(idRange(12, 31)));
      await Promise.all([first, second]);

      expect(MessageApi.getLatestMessages).toHaveBeenCalledTimes(1);
      expect(idsOf(2)).toEqual(idRange(10, 31));
    });

    it('threadFlight is empty after settle', async () => {
      const request = deferred();
      MessageApi.getLatestMessages
        .mockReturnValueOnce(request.promise)
        .mockRejectedValueOnce({ response: { status: 500 } });
      const { store } = buildStore({ rows: [windowRow()] });

      const reconcile = store.dispatch('reconcileThread', { id: 2 });
      expect(threadFlight.has(2)).toBe(true);
      request.resolve(pageOf(idRange(12, 31)));
      await reconcile;
      expect(threadFlight.size).toBe(0);

      await store.dispatch('reconcileThread', { id: 2, force: true });
      expect(threadFlight.size).toBe(0);
    });

    it('sets labels from meta and leaves agent_last_seen_at and unread_count untouched', async () => {
      const response = pageOf(idRange(12, 31), { labels: ['vip'] });
      MessageApi.getLatestMessages.mockResolvedValue(response);
      const { store, row, metadata } = buildStore({ rows: [windowRow()] });

      await store.dispatch('reconcileThread', { id: 2 });

      expect(
        store.getters['conversationLabels/getConversationLabels'](2)
      ).toEqual(['vip']);
      expect(metadata).toHaveBeenCalledWith(expect.anything(), {
        id: 2,
        data: response.data.meta,
      });
      expect(row(2).agent_last_seen_at).toBe(1005);
      expect(row(2).unread_count).toBe(3);
      expect(row(2).labels).toEqual(['support']);
      expect(row(2).timestamp).toBe(1012);
    });

    it('409 drops the window silently', async () => {
      MessageApi.getLatestMessages.mockRejectedValue({
        response: { status: 409 },
      });
      const sending = messageFor(PENDING_ID, { status: 'progress' });
      const { store, row, idsOf } = buildStore({
        rows: [
          windowRow({
            messages: [...idRange(10, 29).map(id => messageFor(id)), sending],
          }),
        ],
      });

      await expect(
        store.dispatch('reconcileThread', { id: 2 })
      ).resolves.toBeUndefined();

      expect(idsOf(2)).toEqual([29, PENDING_ID]);
      expect(row(2).dataFetched).toBeUndefined();
      expect(row(2).windowEpoch).toBeUndefined();
      expect(row(2).windowReconciledAt).toBeUndefined();
    });

    it('a 500 leaves the window untouched', async () => {
      MessageApi.getLatestMessages.mockRejectedValue({
        response: { status: 500 },
      });
      const { store, row } = buildStore({ rows: [windowRow()] });
      const before = row(2).messages;

      await expect(
        store.dispatch('reconcileThread', { id: 2 })
      ).resolves.toBeUndefined();

      expect(row(2).messages).toBe(before);
      expect(row(2).dataFetched).toBe(true);
      expect(row(2).windowEpoch).toBe(1);
      expect(row(2).windowReconciledAt).toBe(NOW - 60000);
    });

    it('epoch differs from meta → window replaced, allMessagesLoaded false', async () => {
      MessageApi.getLatestMessages.mockResolvedValue(
        pageOf(idRange(15, 34), { epoch: 2 })
      );
      const { store, row, idsOf } = buildStore({ rows: [windowRow()] });

      await store.dispatch('reconcileThread', { id: 2 });

      expect(idsOf(2)).toEqual(idRange(15, 34));
      expect(row(2).allMessagesLoaded).toBe(false);
      expect(row(2).windowEpoch).toBe(2);
    });

    it('a window without an epoch is replaced', async () => {
      MessageApi.getLatestMessages.mockResolvedValue(pageOf(idRange(15, 34)));
      const { store, idsOf } = buildStore({
        rows: [windowRow({ windowEpoch: undefined })],
      });

      await store.dispatch('reconcileThread', { id: 2 });

      expect(idsOf(2)).toEqual(idRange(15, 34));
    });

    it('deep link after=… older than the window fetches the range after reconcile', async () => {
      MessageApi.getLatestMessages.mockResolvedValue(pageOf(idRange(31, 50)));
      MessageApi.getPreviousMessages.mockResolvedValue({
        data: { meta: {}, payload: idRange(5, 30).map(id => messageFor(id)) },
      });
      const { store, row, idsOf } = buildStore({
        rows: [rowFor({ messages: [messageFor(50)] })],
      });

      await store.dispatch('setActiveChat', { data: row(2), after: '5' });

      expect(MessageApi.getPreviousMessages).toHaveBeenCalledWith({
        conversationId: 2,
        after: '5',
        before: 31,
      });
      expect(
        MessageApi.getLatestMessages.mock.invocationCallOrder[0]
      ).toBeLessThan(
        MessageApi.getPreviousMessages.mock.invocationCallOrder[0]
      );
      expect(idsOf(2)).toEqual(idRange(5, 50));
    });

    it('deep link after=… inside the window fetches nothing more, and waits for the reconcile', async () => {
      const request = deferred();
      MessageApi.getLatestMessages.mockReturnValue(request.promise);
      const { store, row } = buildStore({ rows: [windowRow()] });

      let resolved = false;
      store
        .dispatch('setActiveChat', { data: row(2), after: '15' })
        .then(() => {
          resolved = true;
        });
      await flushPromises();
      expect(resolved).toBe(false);

      request.resolve(pageOf(idRange(12, 31)));
      await flushPromises();

      expect(resolved).toBe(true);
      expect(MessageApi.getPreviousMessages).not.toHaveBeenCalled();
    });

    it('a stale hit paints without a spinner and resolves after the page', async () => {
      const request = deferred();
      MessageApi.getLatestMessages.mockReturnValue(request.promise);
      const { store, row } = buildStore({
        rows: [windowRow({ windowReconciledAt: NOW - 1, windowStale: true })],
      });

      let resolved = false;
      store.dispatch('setActiveChat', { data: row(2) }).then(() => {
        resolved = true;
      });
      await flushPromises();

      expect(store.state.conversations.selectedChatId).toBe(2);
      expect(row(2).dataFetched).toBe(true);
      expect(row(2).allMessagesLoaded).toBe(true);
      expect(resolved).toBe(false);

      request.resolve(pageOf(idRange(12, 31)));
      await flushPromises();

      expect(resolved).toBe(true);
      expect(row(2).windowStale).toBe(false);
    });

    it('updateConversation with another workflow_epoch on the selected chat reconciles with fresh: true', async () => {
      const request = deferred();
      MessageApi.getLatestMessages.mockReturnValue(request.promise);
      const { store, row, idsOf } = buildStore({
        rows: [windowRow()],
        selectedChatId: 2,
      });

      store.dispatch('updateConversation', {
        ...rowFor({ messages: [messageFor(40)] }),
        workflow_epoch: 2,
        updated_at: 200,
      });

      expect(MessageApi.getLatestMessages).toHaveBeenCalledWith(2, {
        fresh: true,
      });
      expect(row(2).windowStale).toBe(true);
      expect(idsOf(2)).toEqual(idRange(10, 29));

      request.resolve(pageOf(idRange(31, 40), { epoch: 2 }));
      await flushPromises();

      expect(row(2).windowEpoch).toBe(2);
      expect(row(2).windowStale).toBe(false);
      expect(idsOf(2)).toEqual(idRange(31, 40));
    });

    it('an invalidating event on the selected chat reloads its attachments', async () => {
      MessageApi.getLatestMessages.mockResolvedValue(
        pageOf(idRange(31, 40), { epoch: 2 })
      );
      ConversationApi.getAllAttachments.mockResolvedValue({
        data: { payload: [{ message_id: 33, file_type: 'image' }] },
      });
      const { store } = buildStore({
        rows: [windowRow()],
        selectedChatId: 2,
        attachments: { 2: [{ id: 1, message_id: 12, file_type: 'image' }] },
        attachmentsLoaded: { 2: true },
      });

      store.dispatch('updateConversation', {
        ...rowFor({ messages: [messageFor(40)] }),
        workflow_epoch: 2,
        updated_at: 200,
      });
      await flushPromises();

      expect(ConversationApi.getAllAttachments).toHaveBeenCalledWith(2);
      expect(store.state.conversations.attachments[2]).toEqual([
        { message_id: 33, file_type: 'image' },
      ]);
    });

    it('flag off: updateConversation with another workflow_epoch neither drops nor reconciles', async () => {
      const { store, row, idsOf } = buildStore({
        instantSwitch: false,
        rows: [windowRow(), windowRow({ id: 3 })],
        selectedChatId: 3,
      });

      store.dispatch('updateConversation', {
        ...rowFor({ messages: [messageFor(40)] }),
        workflow_epoch: 2,
        updated_at: 200,
      });
      await flushPromises();

      expect(MessageApi.getLatestMessages).not.toHaveBeenCalled();
      expect(idsOf(2)).toEqual(idRange(10, 29));
      expect(row(2).dataFetched).toBe(true);
    });

    it('flag off: setActiveChat fetches before: messages[0].id as today', async () => {
      MessageApi.getPreviousMessages.mockResolvedValue({
        data: { meta: {}, payload: idRange(21, 39).map(id => messageFor(id)) },
      });
      const { store, row, idsOf } = buildStore({
        instantSwitch: false,
        rows: [rowFor({ messages: [messageFor(40)], allMessagesLoaded: true })],
      });

      await store.dispatch('setActiveChat', { data: row(2) });

      expect(MessageApi.getPreviousMessages).toHaveBeenCalledWith({
        after: undefined,
        before: 40,
        conversationId: 2,
      });
      expect(MessageApi.getLatestMessages).not.toHaveBeenCalled();
      expect(row(2).dataFetched).toBe(true);
      expect(row(2).allMessagesLoaded).toBe(false);
      expect(idsOf(2)).toEqual(idRange(21, 40));
    });

    it('flag off: a hit still clears allMessagesLoaded and sends no request', async () => {
      const { store, row } = buildStore({
        instantSwitch: false,
        rows: [windowRow()],
      });

      await store.dispatch('setActiveChat', { data: row(2) });

      expect(row(2).allMessagesLoaded).toBe(false);
      expect(MessageApi.getLatestMessages).not.toHaveBeenCalled();
      expect(MessageApi.getPreviousMessages).not.toHaveBeenCalled();
    });
  });

  describe('P4: out-of-order and outdated pages', () => {
    it('a non-forced page resolving after a forced one is ignored', async () => {
      const older = deferred();
      const forced = deferred();
      MessageApi.getLatestMessages
        .mockReturnValueOnce(older.promise)
        .mockReturnValueOnce(forced.promise);
      const { store, row, idsOf } = buildStore({
        rows: [windowRow()],
        selectedChatId: 2,
      });

      const first = store.dispatch('reconcileThread', { id: 2 });
      vi.setSystemTime(NOW + 100);
      const second = store.dispatch('reconcileThread', { id: 2, force: true });
      expect(MessageApi.getLatestMessages).toHaveBeenCalledTimes(2);

      forced.resolve(pageOf([...idRange(12, 24), ...idRange(26, 32)]));
      await second;
      vi.setSystemTime(NOW + 200);
      older.resolve(pageOf(idRange(12, 31)));
      await first;

      expect(idsOf(2)).toEqual([...idRange(10, 24), ...idRange(26, 32)]);
      expect(row(2).windowReconciledAt).toBe(NOW + 100);
    });

    it('a page resolving after a newer one keeps the newer labels and metadata', async () => {
      const older = deferred();
      const forced = deferred();
      MessageApi.getLatestMessages
        .mockReturnValueOnce(older.promise)
        .mockReturnValueOnce(forced.promise);
      const { store, metadata } = buildStore({
        rows: [windowRow()],
        selectedChatId: 2,
      });

      const first = store.dispatch('reconcileThread', { id: 2 });
      const second = store.dispatch('reconcileThread', { id: 2, force: true });
      const newer = pageOf(idRange(12, 31), { labels: ['billing'] });
      forced.resolve(newer);
      await second;
      older.resolve(pageOf(idRange(12, 31), { labels: ['vip'] }));
      await first;

      expect(
        store.getters['conversationLabels/getConversationLabels'](2)
      ).toEqual(['billing']);
      expect(metadata).toHaveBeenCalledTimes(1);
      expect(metadata).toHaveBeenCalledWith(expect.anything(), {
        id: 2,
        data: newer.data.meta,
      });
    });

    it('an older request settling does not forget the forced request still in flight', async () => {
      const older = deferred();
      const forced = deferred();
      MessageApi.getLatestMessages
        .mockReturnValueOnce(older.promise)
        .mockReturnValueOnce(forced.promise);
      const { store } = buildStore({ rows: [windowRow()], selectedChatId: 2 });

      const first = store.dispatch('reconcileThread', { id: 2 });
      const second = store.dispatch('reconcileThread', { id: 2, force: true });
      older.reject({ response: { status: 500 } });
      await first;

      expect(threadFlight.has(2)).toBe(true);
      const third = store.dispatch('reconcileThread', { id: 2 });
      expect(MessageApi.getLatestMessages).toHaveBeenCalledTimes(2);

      forced.resolve(pageOf(idRange(12, 31)));
      await Promise.all([second, third]);
      expect(threadFlight.has(2)).toBe(false);
    });

    it('a page with a lower epoch never replaces the window', async () => {
      MessageApi.getLatestMessages.mockResolvedValue(
        pageOf(idRange(40, 59), { epoch: 2 })
      );
      const { store, row, idsOf } = buildStore({
        rows: [windowRow({ windowEpoch: 3 })],
      });

      await store.dispatch('reconcileThread', { id: 2 });

      expect(idsOf(2)).toEqual(idRange(10, 29));
      expect(row(2).windowEpoch).toBe(3);
      expect(row(2).windowReconciledAt).toBe(NOW - 60000);
    });

    it('a page requested before a 409 drop does not resurrect the window', async () => {
      const older = deferred();
      MessageApi.getLatestMessages
        .mockReturnValueOnce(older.promise)
        .mockRejectedValueOnce({ response: { status: 409 } })
        .mockResolvedValueOnce(pageOf(idRange(31, 40), { epoch: 2 }));
      const { store, row, idsOf } = buildStore({ rows: [windowRow()] });

      const first = store.dispatch('reconcileThread', { id: 2 });
      await store.dispatch('reconcileThread', { id: 2, force: true });
      expect(row(2).dataFetched).toBeUndefined();

      older.resolve(pageOf(idRange(12, 31)));
      await first;

      expect(row(2).dataFetched).toBeUndefined();
      expect(idsOf(2)).toEqual([29]);

      await store.dispatch('reconcileThread', { id: 2 });
      expect(row(2).dataFetched).toBe(true);
      expect(idsOf(2)).toEqual(idRange(31, 40));
    });

    it('a page requested before an invalidating event does not restore the dropped window', async () => {
      const older = deferred();
      MessageApi.getLatestMessages.mockReturnValueOnce(older.promise);
      const { store, row, idsOf } = buildStore({ rows: [windowRow()] });

      const first = store.dispatch('reconcileThread', { id: 2 });
      store.dispatch('updateConversation', {
        ...rowFor({ messages: [messageFor(40)] }),
        workflow_epoch: 2,
        updated_at: 200,
      });
      older.resolve(pageOf(idRange(12, 31)));
      await first;

      expect(row(2).dataFetched).toBeUndefined();
      expect(idsOf(2)).toEqual([40]);
    });

    it('a page requested before DELETE_CONVERSATION does not apply to a re-added row', async () => {
      const older = deferred();
      MessageApi.getLatestMessages.mockReturnValueOnce(older.promise);
      const { store, row, idsOf } = buildStore({ rows: [windowRow()] });

      const first = store.dispatch('reconcileThread', { id: 2 });
      store.commit(types.DELETE_CONVERSATION, 2);
      store.commit(
        types.ADD_CONVERSATION,
        rowFor({ messages: [messageFor(40)] })
      );
      older.resolve(pageOf(idRange(12, 31)));
      await first;

      expect(row(2).dataFetched).toBeUndefined();
      expect(idsOf(2)).toEqual([40]);
    });

    it('an open after a drop asks for a fresh page instead of the request made before it', async () => {
      const older = deferred();
      MessageApi.getLatestMessages
        .mockReturnValueOnce(older.promise)
        .mockResolvedValueOnce(pageOf(idRange(31, 40), { epoch: 2 }));
      const { store, row, idsOf } = buildStore({
        rows: [windowRow(), windowRow({ id: 3 })],
        selectedChatId: 3,
      });

      store.dispatch('reconcileThread', { id: 2 });
      store.dispatch('dropOtherThreadWindows');
      await store.dispatch('setActiveChat', { data: row(2) });

      expect(MessageApi.getLatestMessages.mock.calls).toEqual([
        [2, { fresh: false }],
        [2, { fresh: true }],
      ]);
      expect(row(2).dataFetched).toBe(true);
      expect(idsOf(2)).toEqual(idRange(31, 40));

      older.resolve(pageOf(idRange(12, 31)));
      await flushPromises();
      expect(idsOf(2)).toEqual(idRange(31, 40));
    });
  });

  describe('I1: the first request after a drop bypasses the API cache', () => {
    it('after a 409 drop the next open asks for a fresh page', async () => {
      MessageApi.getLatestMessages
        .mockRejectedValueOnce({ response: { status: 409 } })
        .mockResolvedValueOnce(pageOf(idRange(31, 40)));
      const { store } = buildStore({ rows: [windowRow()] });

      await store.dispatch('reconcileThread', { id: 2 });
      await store.dispatch('reconcileThread', { id: 2 });

      expect(MessageApi.getLatestMessages.mock.calls).toEqual([
        [2, { fresh: false }],
        [2, { fresh: true }],
      ]);
    });

    it('after an invalidating event drops a window the next open asks for a fresh page', async () => {
      MessageApi.getLatestMessages.mockResolvedValue(
        pageOf(idRange(31, 40), { epoch: 2 })
      );
      const { store, row } = buildStore({
        rows: [windowRow(), windowRow({ id: 3 })],
        selectedChatId: 3,
      });

      store.dispatch('updateConversation', {
        ...rowFor({ messages: [messageFor(40)] }),
        workflow_epoch: 2,
        updated_at: 200,
      });
      expect(row(2).dataFetched).toBeUndefined();
      await store.dispatch('reconcileThread', { id: 2 });

      expect(MessageApi.getLatestMessages.mock.calls).toEqual([
        [2, { fresh: true }],
      ]);
    });

    it('after a forced reconcile fails the next open still asks for a fresh page', async () => {
      MessageApi.getLatestMessages
        .mockRejectedValueOnce({ response: { status: 500 } })
        .mockResolvedValueOnce(pageOf(idRange(31, 40), { epoch: 2 }));
      const { store } = buildStore({
        rows: [windowRow()],
        selectedChatId: 2,
      });

      store.dispatch('updateConversation', {
        ...rowFor({ messages: [messageFor(40)] }),
        workflow_epoch: 2,
        updated_at: 200,
      });
      await flushPromises();
      await store.dispatch('reconcileThread', { id: 2 });

      expect(MessageApi.getLatestMessages.mock.calls).toEqual([
        [2, { fresh: true }],
        [2, { fresh: true }],
      ]);
    });

    it('once a page is applied after the drop a later open asks for a normal page again', async () => {
      MessageApi.getLatestMessages
        .mockRejectedValueOnce({ response: { status: 409 } })
        .mockResolvedValue(pageOf(idRange(31, 40)));
      const { store, row } = buildStore({ rows: [windowRow()] });

      await store.dispatch('reconcileThread', { id: 2 });
      await store.dispatch('reconcileThread', { id: 2 });
      expect(row(2).dataFetched).toBe(true);
      vi.setSystemTime(NOW + 5000);
      await store.dispatch('reconcileThread', { id: 2 });

      expect(MessageApi.getLatestMessages.mock.calls).toEqual([
        [2, { fresh: false }],
        [2, { fresh: true }],
        [2, { fresh: false }],
      ]);
    });
  });

  describe('P5: messages delivered live during the request', () => {
    it('an in-range message delivered by websocket during the request survives a page that lacks it', async () => {
      const request = deferred();
      MessageApi.getLatestMessages.mockReturnValue(request.promise);
      const { store, idsOf } = buildStore({ rows: [windowRow()] });

      const reconcile = store.dispatch('reconcileThread', { id: 2 });
      vi.setSystemTime(NOW + 50);
      store.commit(types.ADD_MESSAGE, messageFor(30));
      request.resolve(pageOf([...idRange(12, 29), 31, 32]));
      await reconcile;

      expect(idsOf(2)).toEqual(idRange(10, 32));
    });

    it('a message delivered in the millisecond the request starts survives a page that lacks it', async () => {
      const request = deferred();
      MessageApi.getLatestMessages.mockReturnValue(request.promise);
      const { store, idsOf } = buildStore({ rows: [windowRow()] });

      store.commit(types.ADD_MESSAGE, messageFor(30));
      const reconcile = store.dispatch('reconcileThread', { id: 2 });
      request.resolve(pageOf([...idRange(12, 29), 31, 32]));
      await reconcile;

      expect(idsOf(2)).toEqual(idRange(10, 32));
    });

    it('an empty conversation keeps its first message delivered live during the request', async () => {
      const request = deferred();
      MessageApi.getLatestMessages.mockReturnValue(request.promise);
      const { store, row, idsOf } = buildStore({
        rows: [rowFor({ messages: [] })],
      });

      const reconcile = store.dispatch('reconcileThread', { id: 2 });
      store.commit(types.ADD_MESSAGE, messageFor(50));
      request.resolve(pageOf([]));
      await reconcile;

      expect(idsOf(2)).toEqual([50]);
      expect(row(2).allMessagesLoaded).toBe(true);
    });

    it('an epoch replace keeps an in-range message delivered live during the request', async () => {
      const request = deferred();
      MessageApi.getLatestMessages.mockReturnValue(request.promise);
      const { store, idsOf } = buildStore({ rows: [windowRow()] });

      const reconcile = store.dispatch('reconcileThread', { id: 2 });
      store.commit(types.ADD_MESSAGE, messageFor(30));
      request.resolve(
        pageOf([...idRange(15, 29), ...idRange(31, 35)], { epoch: 2 })
      );
      await reconcile;

      expect(idsOf(2)).toEqual(idRange(15, 35));
    });

    it('a gap page drops a message delivered live below it, so the window has no hole', async () => {
      const request = deferred();
      MessageApi.getLatestMessages.mockReturnValue(request.promise);
      const { store, idsOf } = buildStore({ rows: [windowRow()] });

      const reconcile = store.dispatch('reconcileThread', { id: 2 });
      store.commit(types.ADD_MESSAGE, messageFor(35));
      request.resolve(pageOf(idRange(40, 59)));
      await reconcile;

      expect(idsOf(2)).toEqual(idRange(40, 59));
    });

    it('a message delivered before the request and missing from the page is removed', async () => {
      MessageApi.getLatestMessages.mockResolvedValue(
        pageOf([...idRange(12, 29), 31, 32])
      );
      const { store, idsOf } = buildStore({ rows: [windowRow()] });

      store.commit(types.ADD_MESSAGE, messageFor(30));
      vi.setSystemTime(NOW + 50);
      await store.dispatch('reconcileThread', { id: 2 });

      expect(idsOf(2)).toEqual([...idRange(10, 29), 31, 32]);
    });
  });

  describe('B7: dropped windows', () => {
    it('flag on: a dropped window forgets attachmentsLoaded so the next open refetches', async () => {
      MessageApi.getLatestMessages.mockRejectedValue({
        response: { status: 409 },
      });
      ConversationApi.getAllAttachments.mockResolvedValue({
        data: { payload: [] },
      });
      const { store } = buildStore({
        rows: [windowRow()],
        attachments: { 2: [{ id: 1, message_id: 12 }] },
        attachmentsLoaded: { 2: true },
      });

      await store.dispatch('reconcileThread', { id: 2 });

      expect(store.state.conversations.attachmentsLoaded[2]).toBeUndefined();
      expect(store.state.conversations.attachments[2]).toBeUndefined();

      await store.dispatch('fetchAllAttachmentsIfMissing', 2);
      expect(ConversationApi.getAllAttachments).toHaveBeenCalledWith(2);
    });

    it('dropOtherThreadWindows drops the windows of the other conversations', () => {
      const { store, row } = buildStore({
        rows: [windowRow(), windowRow({ id: 3 })],
        selectedChatId: 3,
      });

      store.dispatch('dropOtherThreadWindows');

      expect(row(2).dataFetched).toBeUndefined();
      expect(row(3).dataFetched).toBe(true);
    });

    it('a page requested before dropOtherThreadWindows does not recreate the window', async () => {
      const older = deferred();
      MessageApi.getLatestMessages.mockReturnValueOnce(older.promise);
      const { store, row, idsOf } = buildStore({
        rows: [windowRow(), windowRow({ id: 3 })],
        selectedChatId: 3,
      });

      const first = store.dispatch('reconcileThread', { id: 2 });
      store.dispatch('dropOtherThreadWindows');
      older.resolve(pageOf(idRange(12, 31)));
      await first;

      expect(row(2).dataFetched).toBeUndefined();
      expect(idsOf(2)).toEqual([29]);
    });

    it('flag off: dropOtherThreadWindows changes nothing', () => {
      const { store, row, idsOf } = buildStore({
        instantSwitch: false,
        rows: [windowRow(), windowRow({ id: 3 })],
        selectedChatId: 3,
        attachments: { 2: [{ id: 1, message_id: 12 }] },
        attachmentsLoaded: { 2: true },
      });

      store.dispatch('dropOtherThreadWindows');

      expect(row(2).dataFetched).toBe(true);
      expect(idsOf(2)).toEqual(idRange(10, 29));
      expect(store.state.conversations.attachmentsLoaded).toEqual({ 2: true });
    });
  });

  describe('a failed open does not keep the spinner', () => {
    it.each([
      ['a 500', { response: { status: 500 } }],
      ['a network error', new Error('Network Error')],
      ['the 20 s abort', { code: 'ERR_CANCELED', message: 'canceled' }],
    ])(
      'a miss failing with %s marks the open chat fetched, as without instant switch',
      async (_, error) => {
        MessageApi.getLatestMessages.mockRejectedValue(error);
        const { store, row, idsOf } = buildStore();

        await store.dispatch('setActiveChat', { data: row(2) });

        expect(row(2).dataFetched).toBe(true);
        expect(idsOf(2)).toEqual([12]);
        expect(row(2).windowEpoch).toBeUndefined();
        expect(row(2).windowReconciledAt).toBeUndefined();
      }
    );

    it('a 409 on the open chat drops its window and ends the spinner', async () => {
      MessageApi.getLatestMessages.mockRejectedValue({
        response: { status: 409 },
      });
      const { store, row, idsOf } = buildStore({ rows: [windowRow()] });

      await store.dispatch('setActiveChat', { data: row(2) });
      await flushPromises();

      expect(idsOf(2)).toEqual([29]);
      expect(row(2).dataFetched).toBe(true);
      expect(row(2).windowEpoch).toBeUndefined();
      expect(row(2).windowReconciledAt).toBeUndefined();
    });

    it('a 409 on a miss ends the spinner too', async () => {
      MessageApi.getLatestMessages.mockRejectedValue({
        response: { status: 409 },
      });
      const { store, row } = buildStore();

      await store.dispatch('setActiveChat', { data: row(2) });

      expect(row(2).dataFetched).toBe(true);
    });

    it('a re-open after a failed miss requests the page again', async () => {
      MessageApi.getLatestMessages
        .mockRejectedValueOnce({ response: { status: 500 } })
        .mockResolvedValue(pageOf(idRange(5, 12)));
      const { store, row, idsOf } = buildStore({
        rows: [rowFor(), rowFor({ id: 3 })],
      });

      await store.dispatch('setActiveChat', { data: row(2) });
      await store.dispatch('setActiveChat', { data: row(3) });
      await store.dispatch('setActiveChat', { data: row(2) });
      await flushPromises();

      expect(MessageApi.getLatestMessages.mock.calls.map(([id]) => id)).toEqual(
        [2, 3, 2]
      );
      expect(idsOf(2)).toEqual(idRange(5, 12));
      expect(row(2).windowEpoch).toBe(1);
    });

    it('a re-open after a failed miss waits for its page without a spinner', async () => {
      const page = deferred();
      MessageApi.getLatestMessages
        .mockRejectedValueOnce({ response: { status: 500 } })
        .mockReturnValueOnce(page.promise);
      const { store, row, idsOf } = buildStore();
      await store.dispatch('setActiveChat', { data: row(2) });
      expect(row(2).windowStale).toBe(true);
      store.commit(types.CLEAR_CURRENT_CHAT_WINDOW);

      let opened = false;
      const reopen = store
        .dispatch('setActiveChat', { data: row(2) })
        .then(() => {
          opened = true;
        });
      await flushPromises();
      expect(opened).toBe(false);
      expect(row(2).dataFetched).toBe(true);
      page.resolve(pageOf(idRange(5, 12)));
      await reopen;

      expect(idsOf(2)).toEqual(idRange(5, 12));
      expect(row(2).windowStale).toBe(false);
    });

    it('a failed preload of a chat that is not open leaves it without a window', async () => {
      MessageApi.getLatestMessages.mockRejectedValue({
        response: { status: 500 },
      });
      const { store, row } = buildStore({ selectedChatId: 3 });

      await store.dispatch('reconcileThread', { id: 2 });

      expect(row(2).dataFetched).toBeUndefined();
    });

    it('a failure after the agent moved on leaves the chat without a window', async () => {
      const request = deferred();
      MessageApi.getLatestMessages.mockReturnValueOnce(request.promise);
      const { store, row } = buildStore({
        rows: [rowFor(), rowFor({ id: 3, dataFetched: true })],
      });

      const open = store.dispatch('setActiveChat', { data: row(2) });
      store.commit(types.SET_CURRENT_CHAT_WINDOW, row(3));
      request.reject({ response: { status: 500 } });
      await open;

      expect(row(2).dataFetched).toBeUndefined();
    });
  });

  describe('previous pages after the window changed', () => {
    const previousPage = ids => ({
      data: { meta: {}, payload: ids.map(id => messageFor(id)) },
    });

    it('a previous page landing after a reconcile replaced the window is dropped', async () => {
      const request = deferred();
      MessageApi.getPreviousMessages.mockReturnValue(request.promise);
      MessageApi.getLatestMessages.mockResolvedValue(
        pageOf(idRange(40, 59), { epoch: 2 })
      );
      const { store, row, idsOf } = buildStore({
        rows: [windowRow({ allMessagesLoaded: false })],
        selectedChatId: 2,
      });

      const previous = store.dispatch('fetchPreviousMessages', {
        conversationId: 2,
        before: 10,
      });
      await store.dispatch('reconcileThread', { id: 2 });
      expect(idsOf(2)).toEqual(idRange(40, 59));
      request.resolve(previousPage(idRange(1, 9)));
      await previous;

      expect(idsOf(2)).toEqual(idRange(40, 59));
      expect(row(2).allMessagesLoaded).toBe(false);
    });

    it('a previous page landing after a deselect trim is dropped, and the next scroll loads the gap', async () => {
      const request = deferred();
      MessageApi.getPreviousMessages
        .mockReturnValueOnce(request.promise)
        .mockResolvedValueOnce(previousPage(idRange(131, 150)));
      const { store, row, idsOf } = buildStore({
        rows: [
          windowRow({ messages: idRange(101, 250).map(id => messageFor(id)) }),
          windowRow({ id: 3 }),
        ],
        selectedChatId: 2,
      });

      const previous = store.dispatch('fetchPreviousMessages', {
        conversationId: 2,
        before: 101,
      });
      store.commit(types.SET_CURRENT_CHAT_WINDOW, row(3));
      request.resolve(previousPage(idRange(81, 100)));
      await previous;
      expect(idsOf(2)).toEqual(idRange(151, 250));

      await store.dispatch('fetchPreviousMessages', {
        conversationId: 2,
        before: 151,
      });
      expect(idsOf(2)).toEqual(idRange(131, 250));
    });

    it('an empty previous page landing after a trim marks no chat fully loaded', async () => {
      const request = deferred();
      MessageApi.getPreviousMessages.mockReturnValueOnce(request.promise);
      const { store, row } = buildStore({
        rows: [
          windowRow({ messages: idRange(1, 150).map(id => messageFor(id)) }),
          windowRow({ id: 3, allMessagesLoaded: false }),
        ],
        selectedChatId: 2,
      });

      const previous = store.dispatch('fetchPreviousMessages', {
        conversationId: 2,
        before: 1,
      });
      store.commit(types.SET_CURRENT_CHAT_WINDOW, row(3));
      request.resolve(previousPage([]));
      await previous;

      expect(row(2).allMessagesLoaded).toBe(false);
      expect(row(3).allMessagesLoaded).toBe(false);
    });

    it('a previous page for an unchanged window is prepended, and an empty one marks that chat fully loaded', async () => {
      const empty = deferred();
      MessageApi.getPreviousMessages
        .mockResolvedValueOnce(previousPage(idRange(1, 9)))
        .mockReturnValueOnce(empty.promise);
      const { store, row, idsOf } = buildStore({
        rows: [
          windowRow({ allMessagesLoaded: false }),
          windowRow({ id: 3, allMessagesLoaded: false }),
        ],
        selectedChatId: 2,
      });

      await store.dispatch('fetchPreviousMessages', {
        conversationId: 2,
        before: 10,
      });
      expect(idsOf(2)).toEqual(idRange(1, 29));

      const previous = store.dispatch('fetchPreviousMessages', {
        conversationId: 2,
        before: 1,
      });
      store.commit(types.SET_CURRENT_CHAT_WINDOW, row(3));
      empty.resolve(previousPage([]));
      await previous;

      expect(row(2).allMessagesLoaded).toBe(true);
      expect(row(3).allMessagesLoaded).toBe(false);
    });

    it('a previous page that adds no message marks the chat fully loaded', async () => {
      MessageApi.getPreviousMessages.mockResolvedValueOnce(previousPage([5]));
      const { store, row, idsOf } = buildStore({
        rows: [
          windowRow({
            allMessagesLoaded: false,
            messages: [
              messageFor(5, { status: 'failed', meta: { error: 'x' } }),
              ...idRange(10, 29).map(id => messageFor(id)),
            ],
          }),
        ],
        selectedChatId: 2,
      });

      await store.dispatch('fetchPreviousMessages', {
        conversationId: 2,
        before: 10,
      });

      expect(idsOf(2)).toEqual([5, ...idRange(10, 29)]);
      expect(row(2).messages[0]).toMatchObject({
        id: 5,
        status: 'failed',
        meta: { error: 'x' },
      });
      expect(row(2).allMessagesLoaded).toBe(true);
    });

    it('flag off: a previous page landing after the window changed is still prepended (today)', async () => {
      const request = deferred();
      MessageApi.getPreviousMessages.mockReturnValueOnce(request.promise);
      const { store, idsOf } = buildStore({
        instantSwitch: false,
        rows: [windowRow()],
        selectedChatId: 2,
      });

      const previous = store.dispatch('fetchPreviousMessages', {
        conversationId: 2,
        before: 10,
      });
      store.commit(types.SET_MISSING_MESSAGES, {
        id: 2,
        data: idRange(40, 59).map(id => messageFor(id)),
      });
      request.resolve(previousPage(idRange(1, 9)));
      await previous;

      expect(idsOf(2)).toEqual([...idRange(1, 9), ...idRange(40, 59)]);
    });

    it('flag off: an empty previous page marks the selected chat fully loaded (today)', async () => {
      const request = deferred();
      MessageApi.getPreviousMessages.mockReturnValueOnce(request.promise);
      const { store, row } = buildStore({
        instantSwitch: false,
        rows: [
          windowRow({ allMessagesLoaded: false }),
          windowRow({ id: 3, allMessagesLoaded: false }),
        ],
        selectedChatId: 2,
      });

      const previous = store.dispatch('fetchPreviousMessages', {
        conversationId: 2,
        before: 10,
      });
      store.commit(types.SET_CURRENT_CHAT_WINDOW, row(3));
      request.resolve(previousPage([]));
      await previous;

      expect(row(2).allMessagesLoaded).toBe(false);
      expect(row(3).allMessagesLoaded).toBe(true);
    });
  });

  describe('B3: preload', () => {
    const rowsWithIds = ids => ids.map(id => rowFor({ id }));

    const requestedIds = () =>
      MessageApi.getLatestMessages.mock.calls.map(([id]) => id);

    /**
     * Lets the idle preloader run its pending tick (a timeout where
     * requestIdleCallback is missing), then settles the promises it started.
     */
    const drainIdle = async (rounds = 1) => {
      for (let round = 0; round < rounds; round += 1) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise(resolve => {
          setTimeout(resolve, 0);
        });
        // eslint-disable-next-line no-await-in-loop
        await flushPromises();
      }
    };

    it('pointerdown then click share one request', async () => {
      const request = deferred();
      MessageApi.getLatestMessages.mockReturnValue(request.promise);
      const { store, row, idsOf } = buildStore({
        rows: [windowRow({ id: 1 }), rowFor()],
        selectedChatId: 1,
      });

      store.dispatch('preloadThread', { id: 2, reason: 'press' });
      await flushPromises();
      expect(MessageApi.getLatestMessages).toHaveBeenCalledTimes(1);

      const open = store.dispatch('setActiveChat', { data: row(2) });
      request.resolve(pageOf(idRange(5, 12)));
      await open;

      expect(MessageApi.getLatestMessages).toHaveBeenCalledTimes(1);
      expect(store.state.conversations.selectedChatId).toBe(2);
      expect(row(2).dataFetched).toBe(true);
      expect(idsOf(2)).toEqual(idRange(5, 12));
    });

    it('press is not limited by the budget', async () => {
      MessageApi.getLatestMessages.mockReturnValue(new Promise(() => {}));
      const { store } = buildStore({ rows: rowsWithIds(idRange(1, 25)) });

      idRange(1, 25).forEach(id =>
        store.dispatch('preloadThread', { id, reason: 'press' })
      );
      await flushPromises();

      expect(requestedIds()).toEqual(idRange(1, 25));
    });

    it('hover skips a row with a fresh window', async () => {
      MessageApi.getLatestMessages.mockReturnValue(new Promise(() => {}));
      const { store } = buildStore({
        rows: [
          windowRow({ windowReconciledAt: NOW - 3600000 }),
          windowRow({ id: 3, windowStale: true }),
          rowFor({ id: 4 }),
        ],
      });

      [2, 3, 4].forEach(id =>
        store.dispatch('preloadThread', { id, reason: 'hover' })
      );
      await flushPromises();

      expect(requestedIds()).toEqual([3, 4]);
    });

    it('hover and idle preloads ask for a normal page, not a forced one', async () => {
      MessageApi.getLatestMessages.mockReturnValue(new Promise(() => {}));
      const { store } = buildStore({ rows: rowsWithIds([2, 3]) });

      store.dispatch('preloadThread', { id: 2, reason: 'hover' });
      store.dispatch('queueIdlePreload', [3]);
      await drainIdle();

      expect(MessageApi.getLatestMessages.mock.calls).toEqual([
        [2, { fresh: false }],
        [3, { fresh: false }],
      ]);
    });

    it('hover skips a row that is not stored and a row whose request is in flight', async () => {
      MessageApi.getLatestMessages.mockReturnValue(new Promise(() => {}));
      const { store } = buildStore({ rows: rowsWithIds([2, 3, 4]) });

      store.dispatch('preloadThread', { id: 2, reason: 'press' });
      [9, 2, 3, 4].forEach(id =>
        store.dispatch('preloadThread', { id, reason: 'hover' })
      );
      await flushPromises();

      expect(requestedIds()).toEqual([2, 3, 4]);
    });

    it('preloads never change selection or read state', async () => {
      MessageApi.getLatestMessages.mockResolvedValue(pageOf(idRange(5, 12)));
      const { store, row } = buildStore({
        rows: [windowRow({ id: 1 }), ...rowsWithIds([2, 3, 4])],
        selectedChatId: 1,
      });

      store.dispatch('preloadThread', { id: 2, reason: 'press' });
      store.dispatch('preloadThread', { id: 3, reason: 'hover' });
      store.dispatch('queueIdlePreload', [4]);
      await drainIdle();

      expect(requestedIds()).toEqual([2, 3, 4]);
      expect(store.state.conversations.selectedChatId).toBe(1);
      expect(store.getters.getSelectedChat.id).toBe(1);
      [2, 3, 4].forEach(id => {
        expect(row(id).dataFetched).toBe(true);
        expect(row(id).unread_count).toBe(3);
        expect(row(id).agent_last_seen_at).toBe(1005);
      });
      expect(ConversationApi.markMessageRead).not.toHaveBeenCalled();
      expect(ChatwootExtraAPI.markConversationAsRead).not.toHaveBeenCalled();
    });

    it('hover and idle stay within 2 concurrent and 20 per minute', async () => {
      let inFlight = 0;
      let maxInFlight = 0;
      const pending = [];
      MessageApi.getLatestMessages.mockImplementation(() => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const request = deferred();
        pending.push(request);
        return request.promise.finally(() => {
          inFlight -= 1;
        });
      });
      const { store } = buildStore({ rows: rowsWithIds(idRange(1, 60)) });

      store.dispatch('queueIdlePreload', idRange(1, 6));
      for (let id = 7; id <= 50; id += 1) {
        store.dispatch('preloadThread', { id, reason: 'hover' });
        // eslint-disable-next-line no-await-in-loop
        await drainIdle();
        pending.shift()?.resolve(pageOf([1]));
        // eslint-disable-next-line no-await-in-loop
        await flushPromises();
      }
      while (pending.length) {
        pending.shift().resolve(pageOf([1]));
        // eslint-disable-next-line no-await-in-loop
        await drainIdle();
      }

      expect(maxInFlight).toBe(2);
      expect(MessageApi.getLatestMessages).toHaveBeenCalledTimes(20);

      vi.setSystemTime(NOW + 59999);
      store.dispatch('preloadThread', { id: 51, reason: 'hover' });
      expect(MessageApi.getLatestMessages).toHaveBeenCalledTimes(20);

      vi.setSystemTime(NOW + 60000);
      store.dispatch('preloadThread', { id: 52, reason: 'hover' });
      expect(MessageApi.getLatestMessages).toHaveBeenCalledTimes(21);
    });

    it('P17: an idle id whose request is in flight, or whose window is up to date, takes no slot', async () => {
      MessageApi.getLatestMessages.mockReturnValue(new Promise(() => {}));
      const { store } = buildStore({
        rows: [rowFor(), windowRow({ id: 3 }), ...rowsWithIds([4, 5])],
      });

      store.dispatch('preloadThread', { id: 2, reason: 'press' });
      store.dispatch('queueIdlePreload', [2, 3, 4, 5]);
      await drainIdle();

      expect(requestedIds()).toEqual([2, 4, 5]);
    });

    it('hover and idle never preload the selected chat, so its previous page in flight still lands', async () => {
      const request = deferred();
      MessageApi.getPreviousMessages.mockReturnValue(request.promise);
      MessageApi.getLatestMessages.mockResolvedValue(
        pageOf(idRange(40, 59), { epoch: 2 })
      );
      const { store, idsOf } = buildStore({
        rows: [windowRow({ allMessagesLoaded: false, windowStale: true })],
        selectedChatId: 2,
      });

      const previous = store.dispatch('fetchPreviousMessages', {
        conversationId: 2,
        before: 10,
      });
      store.dispatch('preloadThread', { id: 2, reason: 'hover' });
      store.dispatch('queueIdlePreload', [2]);
      await drainIdle();
      request.resolve({
        data: { meta: {}, payload: idRange(1, 9).map(id => messageFor(id)) },
      });
      await previous;

      expect(MessageApi.getLatestMessages).not.toHaveBeenCalled();
      expect(idsOf(2)).toEqual(idRange(1, 29));
    });

    it('a failed preload neither throws nor alerts', async () => {
      const unhandled = vi.fn();
      process.on('unhandledRejection', unhandled);
      const toast = vi.spyOn(emitter, 'emit');
      MessageApi.getLatestMessages
        .mockRejectedValueOnce({ response: { status: 500 } })
        .mockRejectedValueOnce(new Error('Network Error'))
        .mockRejectedValueOnce({ response: { status: 409 } });
      const { store, row } = buildStore({
        rows: [windowRow({ id: 1 }), ...rowsWithIds([2, 3, 4])],
        selectedChatId: 1,
      });

      await store.dispatch('preloadThread', { id: 2, reason: 'press' });
      await store.dispatch('preloadThread', { id: 3, reason: 'hover' });
      await store.dispatch('queueIdlePreload', [4]);
      await drainIdle(2);
      process.off('unhandledRejection', unhandled);
      const emitted = toast.mock.calls.map(([event]) => event);
      toast.mockRestore();

      expect(requestedIds()).toEqual([2, 3, 4]);
      expect(unhandled).not.toHaveBeenCalled();
      expect(emitted).not.toContain('newToastMessage');
      [2, 3, 4].forEach(id => expect(row(id).dataFetched).toBeUndefined());
      expect(store.state.conversations.selectedChatId).toBe(1);
    });

    it('the idle queue holds at most 6 ids', async () => {
      MessageApi.getLatestMessages.mockResolvedValue(pageOf([1]));
      const { store } = buildStore({ rows: rowsWithIds(idRange(1, 10)) });

      store.dispatch('queueIdlePreload', idRange(1, 10));
      await drainIdle(10);

      expect(requestedIds()).toEqual(idRange(1, 6));
    });

    it('a hidden tab preloads nothing, at idle or on a hover that ends after the tab was hidden', async () => {
      const visibility = vi
        .spyOn(document, 'visibilityState', 'get')
        .mockReturnValue('hidden');
      MessageApi.getLatestMessages.mockResolvedValue(pageOf([1]));
      const { store } = buildStore({ rows: rowsWithIds([1, 2, 3]) });

      store.dispatch('queueIdlePreload', [1, 2]);
      store.dispatch('preloadThread', { id: 3, reason: 'hover' });
      await drainIdle(3);
      visibility.mockRestore();
      await drainIdle(3);

      expect(MessageApi.getLatestMessages).not.toHaveBeenCalled();
    });

    it('a flag turned off mid-session starts none of the preloads still queued', async () => {
      const pending = [];
      MessageApi.getLatestMessages.mockImplementation(() => {
        const request = deferred();
        pending.push(request);
        return request.promise;
      });
      const { store, row } = buildStore({ rows: rowsWithIds([1, 2, 3, 4]) });

      store.dispatch('preloadThread', { id: 1, reason: 'hover' });
      store.dispatch('preloadThread', { id: 2, reason: 'hover' });
      store.dispatch('queueIdlePreload', [3, 4]);
      await drainIdle();
      store.commit(types.SET_INSTANT_SWITCH, false);
      pending.forEach(request => request.resolve(pageOf([1])));
      await drainIdle(3);

      expect(requestedIds()).toEqual([1, 2]);
      [3, 4].forEach(id => expect(row(id).dataFetched).toBeUndefined());
    });

    it('flag off: preloadThread and queueIdlePreload make no request', async () => {
      MessageApi.getLatestMessages.mockResolvedValue(pageOf([1]));
      const { store, row } = buildStore({
        instantSwitch: false,
        rows: rowsWithIds([2, 3, 4]),
      });

      store.dispatch('preloadThread', { id: 2, reason: 'press' });
      store.dispatch('preloadThread', { id: 3, reason: 'hover' });
      store.dispatch('preloadThread', { id: 4, reason: 'idle' });
      store.dispatch('queueIdlePreload', [2, 3, 4]);
      await drainIdle(3);

      expect(MessageApi.getLatestMessages).not.toHaveBeenCalled();
      expect(threadFlight.size).toBe(0);
      [2, 3, 4].forEach(id => expect(row(id).dataFetched).toBeUndefined());
    });
  });
});
