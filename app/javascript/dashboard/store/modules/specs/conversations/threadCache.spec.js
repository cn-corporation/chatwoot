import { createStore } from 'vuex';
import { flushPromises } from '@vue/test-utils';
import types from '../../../mutation-types';
import conversations, { mutations } from '../../conversations';
import conversationLabels from '../../conversationLabels';
import { buildConversationList } from '../../conversations/helpers/actionHelpers';
import MessageApi from '../../../../api/inbox/message';
import ConversationApi from '../../../../api/inbox/conversation';
import { emitter } from 'shared/helpers/mitt';
import { BUS_EVENTS } from 'shared/constants/busEvents';
import {
  MAX_THREAD_WINDOWS,
  bumpReconcileSeq,
  forgetReconcileState,
  forgetWindow,
  isFreshPageNeeded,
  isReconcileSuperseded,
  liveMessageIdsSince,
  markMessageLive,
  markReconcileApplied,
  nextReconcileSeq,
  resetThreadCache,
  settleReconcileRequest,
  startReconcileRequest,
  touchWindow,
  windowIdsToEvict,
  windowUseCount,
} from '../../conversations/threadCache';

vi.mock('dashboard/api/inbox/message', () => ({
  default: { getLatestMessages: vi.fn(), getPreviousMessages: vi.fn() },
}));

vi.mock('dashboard/api/inbox/conversation', () => ({
  default: { getAllAttachments: vi.fn() },
}));

const PENDING_ID = '5d1b5a5e-4c1f-4a4e-9a51-0c4b2f9b6f10';

const message = (id, overrides = {}) => ({
  id,
  conversation_id: 1,
  content: `message ${id}`,
  created_at: 1000 + (typeof id === 'number' ? id : 50),
  status: 'sent',
  message_type: 0,
  ...overrides,
});

const incoming = (id, unreadCount = 7) =>
  message(id, { conversation: { unread_count: unreadCount } });

const buildState = ({
  ids = [10, 11, 12],
  instantSwitch = true,
  selectedChatId = 1,
} = {}) => ({
  allConversations: [
    {
      id: 1,
      messages: ids.map(id => message(id)),
      dataFetched: true,
      timestamp: 1012,
      unread_count: 2,
    },
  ],
  sidebarCountsData: [{ id: 1, unread_count: 2 }],
  selectedChatId,
  instantSwitch,
});

const rowOf = state => state.allConversations[0];
const idsOf = state => rowOf(state).messages.map(m => m.id);

describe('threadCache', () => {
  beforeEach(() => {
    vi.spyOn(emitter, 'emit').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('B6: ADD_MESSAGE keeps the window in id order', () => {
    it("appends a newer message with today's side effects", () => {
      const state = buildState();
      mutations[types.ADD_MESSAGE](state, incoming(13, 3));

      expect(idsOf(state)).toEqual([10, 11, 12, 13]);
      expect(rowOf(state).timestamp).toBe(1013);
      expect(rowOf(state).unread_count).toBe(3);
      expect(state.sidebarCountsData[0].unread_count).toBe(3);
      expect(emitter.emit).toHaveBeenCalledWith(BUS_EVENTS.SCROLL_TO_MESSAGE);
      expect(emitter.emit).toHaveBeenCalledWith(
        BUS_EVENTS.FETCH_LABEL_SUGGESTIONS
      );
    });

    it('inserts a missed in-range message by id', () => {
      const state = buildState({ ids: [10, 12] });
      mutations[types.ADD_MESSAGE](state, incoming(11, 5));

      expect(idsOf(state)).toEqual([10, 11, 12]);
      expect(rowOf(state).timestamp).toBe(1012);
      expect(rowOf(state).unread_count).toBe(2);
      expect(state.sidebarCountsData[0].unread_count).toBe(2);
      expect(emitter.emit).toHaveBeenCalledWith(BUS_EVENTS.SCROLL_TO_MESSAGE);
      expect(emitter.emit).not.toHaveBeenCalledWith(
        BUS_EVENTS.FETCH_LABEL_SUGGESTIONS
      );
    });

    it('inserts into a non-selected row without emitting', () => {
      const state = buildState({ ids: [10, 12], selectedChatId: 2 });
      mutations[types.ADD_MESSAGE](state, incoming(11, 5));

      expect(idsOf(state)).toEqual([10, 11, 12]);
      expect(rowOf(state).timestamp).toBe(1012);
      expect(rowOf(state).unread_count).toBe(2);
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('ignores an update for a message older than the window', () => {
      const state = buildState();
      const before = [...rowOf(state).messages];
      mutations[types.ADD_MESSAGE](state, incoming(5, 0));

      expect(rowOf(state).messages).toEqual(before);
      expect(rowOf(state).timestamp).toBe(1012);
      expect(rowOf(state).unread_count).toBe(2);
      expect(state.sidebarCountsData[0].unread_count).toBe(2);
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('appends to a row with messages: []', () => {
      const state = buildState({ ids: [] });
      mutations[types.ADD_MESSAGE](state, incoming(13, 1));

      expect(idsOf(state)).toEqual([13]);
      expect(rowOf(state).timestamp).toBe(1013);
      expect(rowOf(state).unread_count).toBe(1);
    });

    it("appends an own pending message with today's side effects", () => {
      const state = buildState();
      mutations[types.ADD_MESSAGE](
        state,
        message(PENDING_ID, { echo_id: PENDING_ID, status: 'progress' })
      );

      expect(idsOf(state)).toEqual([10, 11, 12, PENDING_ID]);
      expect(emitter.emit).toHaveBeenCalledWith(BUS_EVENTS.SCROLL_TO_MESSAGE);
    });

    it('still replaces a pending message by echo_id', () => {
      const state = buildState();
      rowOf(state).messages.push(
        message(PENDING_ID, { echo_id: PENDING_ID, status: 'progress' })
      );
      mutations[types.ADD_MESSAGE](state, message(13, { echo_id: PENDING_ID }));

      expect(idsOf(state)).toEqual([10, 11, 12, 13]);
      expect(rowOf(state).messages[3].echo_id).toBe(PENDING_ID);
    });

    /**
     * A window where a reconcile page already added the confirmed copy 13 of
     * an own message (the messages index returns no echo_id), while its
     * local copy still waits at the tail.
     */
    const windowWithUnechoedSend = options => {
      const state = buildState(options);
      rowOf(state).messages.push(
        message(13, { updated_at: '2026-12-07T10:00:05.000Z' }),
        message(PENDING_ID, { echo_id: PENDING_ID, status: 'progress' })
      );
      return state;
    };

    it.each([
      ['as old as', '2026-12-07T10:00:05.000Z'],
      ['newer than', '2026-12-07T10:00:06.000Z'],
    ])(
      'flag on: an echo %s the confirmed copy from a reconcile removes the local copy',
      (_, updatedAt) => {
        const state = windowWithUnechoedSend();

        mutations[types.ADD_MESSAGE](
          state,
          message(13, { echo_id: PENDING_ID, updated_at: updatedAt })
        );

        expect(idsOf(state)).toEqual([10, 11, 12, 13]);
        expect(rowOf(state).messages[3].updated_at).toBe(updatedAt);
      }
    );

    it('flag on: a pending message committed again stays in place (pin)', () => {
      const LATER_ID = '7f3c2a10-1b2d-4e5f-8a9b-0c1d2e3f4a5b';
      const state = buildState();
      rowOf(state).messages.push(
        message(PENDING_ID, { echo_id: PENDING_ID, status: 'progress' }),
        message(LATER_ID, { echo_id: LATER_ID, status: 'progress' })
      );

      mutations[types.ADD_MESSAGE](
        state,
        message(PENDING_ID, { echo_id: PENDING_ID, status: 'failed' })
      );

      expect(idsOf(state)).toEqual([10, 11, 12, PENDING_ID, LATER_ID]);
      expect(rowOf(state).messages[3].status).toBe('failed');
      expect(rowOf(state).timestamp).toBe(1012);
    });

    it('flag off: an echo matching a confirmed copy leaves the local copy as before (pin)', () => {
      const state = windowWithUnechoedSend({ instantSwitch: false });

      mutations[types.ADD_MESSAGE](
        state,
        message(13, {
          echo_id: PENDING_ID,
          updated_at: '2026-12-07T10:00:05.000Z',
        })
      );

      expect(idsOf(state)).toEqual([10, 11, 12, 13, PENDING_ID]);
    });

    it('still replaces a known message in place', () => {
      const state = buildState();
      mutations[types.ADD_MESSAGE](
        state,
        message(11, { content: 'edited', status: 'read' })
      );

      expect(idsOf(state)).toEqual([10, 11, 12]);
      expect(rowOf(state).messages[1].content).toBe('edited');
      expect(rowOf(state).timestamp).toBe(1012);
    });

    it('flag on: an older websocket copy does not overwrite a newer window copy', () => {
      const state = buildState();
      const current = message(11, {
        content: 'edited',
        updated_at: '2026-12-07T10:00:05.000Z',
      });
      rowOf(state).messages[1] = current;

      mutations[types.ADD_MESSAGE](
        state,
        message(11, {
          content: 'before the edit',
          updated_at: '2026-12-07T10:00:04.000Z',
        })
      );

      expect(rowOf(state).messages[1]).toBe(current);
    });

    it('flag on: a newer websocket copy replaces the window copy', () => {
      const state = buildState();
      rowOf(state).messages[1] = message(11, {
        updated_at: '2026-12-07T10:00:04.000Z',
      });
      const update = message(11, {
        status: 'read',
        updated_at: '2026-12-07T10:00:05.000Z',
      });

      mutations[types.ADD_MESSAGE](state, update);

      expect(rowOf(state).messages[1]).toBe(update);
    });

    it('flag off: an older websocket copy overwrites the window copy (today)', () => {
      const state = buildState({ instantSwitch: false });
      rowOf(state).messages[1] = message(11, {
        content: 'edited',
        updated_at: '2026-12-07T10:00:05.000Z',
      });
      const older = message(11, {
        content: 'before the edit',
        updated_at: '2026-12-07T10:00:04.000Z',
      });

      mutations[types.ADD_MESSAGE](state, older);

      expect(rowOf(state).messages[1]).toBe(older);
    });

    it('flag off: an update for an older unknown message is pushed to the bottom (today)', () => {
      const state = buildState({ instantSwitch: false });
      mutations[types.ADD_MESSAGE](state, incoming(5, 0));

      expect(idsOf(state)).toEqual([10, 11, 12, 5]);
      expect(rowOf(state).timestamp).toBe(1005);
      expect(rowOf(state).unread_count).toBe(0);
      expect(state.sidebarCountsData[0].unread_count).toBe(0);
      expect(emitter.emit).toHaveBeenCalledWith(BUS_EVENTS.SCROLL_TO_MESSAGE);
    });

    it('flag off: a missed in-range message is pushed to the bottom (today)', () => {
      const state = buildState({ ids: [10, 12], instantSwitch: false });
      mutations[types.ADD_MESSAGE](state, incoming(11, 5));

      expect(idsOf(state)).toEqual([10, 12, 11]);
      expect(rowOf(state).timestamp).toBe(1011);
      expect(rowOf(state).unread_count).toBe(5);
      expect(emitter.emit).toHaveBeenCalledWith(BUS_EVENTS.SCROLL_TO_MESSAGE);
    });
  });

  describe('B7: invalidation', () => {
    const windowRow = (id, overrides = {}) => ({
      id,
      updated_at: 100,
      labels: [],
      messages: [10, 11, 12].map(messageId =>
        message(messageId, { conversation_id: id })
      ),
      dataFetched: true,
      allMessagesLoaded: true,
      windowEpoch: 1,
      windowReconciledAt: 1000,
      ...overrides,
    });

    const buildB7State = ({
      instantSwitch = true,
      rows = [windowRow(1), windowRow(2)],
      selectedChatId = 1,
    } = {}) => ({
      allConversations: rows,
      selectedChatId,
      instantSwitch,
      cachedConversationIds: new Set(),
      sidebarCountsData: [],
      attachments: {
        1: [{ id: 1, message_id: 10 }],
        2: [{ id: 2, message_id: 10 }],
        3: [{ id: 3, message_id: 5 }],
      },
      attachmentsLoaded: { 1: true, 2: true, 3: true },
    });

    const eventFor = (id, overrides = {}) => ({
      id,
      updated_at: 200,
      labels: [],
      messages: [message(50, { conversation_id: id })],
      ...overrides,
    });

    const rowById = (state, id) =>
      state.allConversations.find(conversation => conversation.id === id);

    it("an event with another workflow_epoch drops a non-selected window to the event's last message", () => {
      const sending = message(PENDING_ID, {
        conversation_id: 2,
        status: 'progress',
      });
      const state = buildB7State({
        rows: [
          windowRow(1),
          windowRow(2, {
            messages: [...windowRow(2).messages, sending],
            windowStale: true,
          }),
        ],
      });
      const event = eventFor(2, { workflow_epoch: 2 });

      mutations[types.UPDATE_CONVERSATION](state, event);

      const row = rowById(state, 2);
      expect(row.messages).toEqual([event.messages[0], sending]);
      expect(row.dataFetched).toBeUndefined();
      expect(row.allMessagesLoaded).toBeUndefined();
      expect(row.windowEpoch).toBeUndefined();
      expect(row.windowReconciledAt).toBeUndefined();
      expect(row.windowStale).toBeUndefined();
      expect(row.updated_at).toBe(200);
      expect(state.attachments[2]).toBeUndefined();
      expect(state.attachmentsLoaded[2]).toBeUndefined();
      expect(rowById(state, 1).dataFetched).toBe(true);
      expect(state.attachmentsLoaded[1]).toBe(true);
    });

    it('retention_active drops it', () => {
      const state = buildB7State();

      mutations[types.UPDATE_CONVERSATION](
        state,
        eventFor(2, { workflow_epoch: 1, retention_active: true })
      );

      expect(rowById(state, 2).messages.map(m => m.id)).toEqual([50]);
      expect(rowById(state, 2).dataFetched).toBeUndefined();
    });

    it('an event with the window epoch keeps the window and its attachments', () => {
      const state = buildB7State();
      const { messages } = rowById(state, 2);

      mutations[types.UPDATE_CONVERSATION](
        state,
        eventFor(2, { workflow_epoch: 1, retention_active: false })
      );

      expect(rowById(state, 2).messages).toBe(messages);
      expect(rowById(state, 2).dataFetched).toBe(true);
      expect(state.attachmentsLoaded[2]).toBe(true);
    });

    it('the selected window is kept and marked stale', () => {
      const state = buildB7State();
      const { messages } = rowById(state, 1);

      mutations[types.UPDATE_CONVERSATION](
        state,
        eventFor(1, { workflow_epoch: 2 })
      );

      const row = rowById(state, 1);
      expect(row.messages).toBe(messages);
      expect(row.dataFetched).toBe(true);
      expect(row.windowEpoch).toBe(1);
      expect(row.windowStale).toBe(true);
      expect(state.attachmentsLoaded[1]).toBeUndefined();
    });

    it('an out-of-order event with another epoch changes nothing', () => {
      const state = buildB7State();
      const { messages } = rowById(state, 2);

      mutations[types.UPDATE_CONVERSATION](
        state,
        eventFor(2, { workflow_epoch: 2, updated_at: 50 })
      );

      expect(rowById(state, 2).messages).toBe(messages);
      expect(rowById(state, 2).dataFetched).toBe(true);
    });

    it('DROP_THREAD_WINDOW keeps the last confirmed message and the pending messages, and forgets the attachments', () => {
      const sending = message(PENDING_ID, {
        conversation_id: 2,
        status: 'progress',
      });
      const state = buildB7State({
        rows: [
          windowRow(1),
          windowRow(2, { messages: [...windowRow(2).messages, sending] }),
        ],
      });

      mutations[types.DROP_THREAD_WINDOW](state, 2);

      expect(rowById(state, 2).messages.map(m => m.id)).toEqual([
        12,
        PENDING_ID,
      ]);
      expect(rowById(state, 2).dataFetched).toBeUndefined();
      expect(state.attachments[2]).toBeUndefined();
      expect(state.attachmentsLoaded[2]).toBeUndefined();
    });

    it('DROP_OTHER_THREAD_WINDOWS keeps the selected window and local pending messages', () => {
      const sending = message(PENDING_ID, {
        conversation_id: 2,
        status: 'failed',
        meta: { error: 'Network Error' },
      });
      const state = buildB7State({
        rows: [
          windowRow(1),
          windowRow(2, { messages: [...windowRow(2).messages, sending] }),
          { id: 3, messages: [message(5, { conversation_id: 3 })] },
        ],
      });
      const selected = rowById(state, 1);
      const { messages } = selected;
      const unfetched = rowById(state, 3).messages;

      mutations[types.DROP_OTHER_THREAD_WINDOWS](state);

      expect(rowById(state, 1)).toBe(selected);
      expect(selected.messages).toBe(messages);
      expect(selected.dataFetched).toBe(true);
      expect(rowById(state, 2).messages.map(m => m.id)).toEqual([
        12,
        PENDING_ID,
      ]);
      expect(rowById(state, 2).dataFetched).toBeUndefined();
      expect(rowById(state, 3).messages).toBe(unfetched);
      expect(state.attachmentsLoaded).toEqual({});
      expect(state.attachments).toEqual({ 1: [{ id: 1, message_id: 10 }] });
    });

    it('the flag-on carry-over keeps windowEpoch on the selected row across a page-1 replace', () => {
      const state = buildB7State({
        rows: [
          windowRow(1, {
            windowEpoch: 4,
            windowReconciledAt: 1234,
            windowStale: true,
          }),
        ],
      });
      const { messages } = rowById(state, 1);

      mutations[types.SET_ALL_CONVERSATION](state, {
        conversations: [
          { id: 1, updated_at: 300, messages: [message(13)] },
          { id: 2, updated_at: 300, messages: [message(20)] },
        ],
        replace: true,
      });

      const row = rowById(state, 1);
      expect(row.updated_at).toBe(300);
      expect(row.messages).toBe(messages);
      expect(row.dataFetched).toBe(true);
      expect(row.allMessagesLoaded).toBe(true);
      expect(row.windowEpoch).toBe(4);
      expect(row.windowReconciledAt).toBe(1234);
      expect(row.windowStale).toBe(true);
    });

    it('the flag-on carry-over keeps windowEpoch on the selected row across a next-page merge', () => {
      const state = buildB7State({
        rows: [windowRow(1, { windowEpoch: 4, windowReconciledAt: 1234 })],
      });

      mutations[types.SET_ALL_CONVERSATION](state, {
        conversations: [{ id: 1, updated_at: 300, messages: [message(13)] }],
        replace: false,
      });

      const row = rowById(state, 1);
      expect(row.updated_at).toBe(300);
      expect(row.messages.map(m => m.id)).toEqual([10, 11, 12]);
      expect(row.windowEpoch).toBe(4);
      expect(row.windowReconciledAt).toBe(1234);
    });

    it('flag off: the selected carry-over copies only messages, dataFetched and allMessagesLoaded', () => {
      const state = buildB7State({
        instantSwitch: false,
        rows: [windowRow(1, { windowEpoch: 4, windowReconciledAt: 1234 })],
      });
      const { messages } = rowById(state, 1);

      mutations[types.SET_ALL_CONVERSATION](state, {
        conversations: [{ id: 1, updated_at: 300, messages: [message(13)] }],
        replace: true,
      });

      expect(rowById(state, 1)).toStrictEqual({
        id: 1,
        updated_at: 300,
        messages,
        dataFetched: true,
        allMessagesLoaded: true,
      });
    });

    it('flag off: UPDATE_CONVERSATION with another epoch keeps messages', () => {
      const state = buildB7State({ instantSwitch: false });
      const { messages } = rowById(state, 2);

      mutations[types.UPDATE_CONVERSATION](
        state,
        eventFor(2, { workflow_epoch: 2, retention_active: true })
      );

      expect(rowById(state, 2).messages).toBe(messages);
      expect(rowById(state, 2).dataFetched).toBe(true);
      expect(rowById(state, 2).windowEpoch).toBe(1);
      expect(state.attachmentsLoaded[2]).toBe(true);
      expect(state.attachments[2]).toEqual([{ id: 2, message_id: 10 }]);
    });
  });

  describe('threadCache.js', () => {
    const START = Date.parse('2026-12-07T10:00:00.000Z');

    beforeEach(() => {
      resetThreadCache();
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(START);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('forgets live message times older than a minute', () => {
      markMessageLive(1);
      vi.setSystemTime(START + 30000);
      markMessageLive(2);
      vi.setSystemTime(START + 60001);
      markMessageLive(3);

      expect(liveMessageIdsSince(0)).toEqual(new Set([2, 3]));
      expect(liveMessageIdsSince(START + 30000)).toEqual(new Set([2, 3]));
      expect(liveMessageIdsSince(START + 30001)).toEqual(new Set([3]));
    });

    it('a message delivered again moves to the time of its last delivery', () => {
      markMessageLive(1);
      markMessageLive(2);
      vi.setSystemTime(START + 50000);
      markMessageLive(1);
      vi.setSystemTime(START + 60001);
      markMessageLive(3);

      expect(liveMessageIdsSince(0)).toEqual(new Set([1, 3]));
    });

    it('a bumped conversation needs a fresh page until a page is applied', () => {
      expect(isFreshPageNeeded(2)).toBe(false);

      bumpReconcileSeq(2);
      expect(isFreshPageNeeded(2)).toBe(true);
      expect(isFreshPageNeeded(3)).toBe(false);

      markReconcileApplied(2, nextReconcileSeq());
      expect(isFreshPageNeeded(2)).toBe(false);
    });

    it('resetThreadCache forgets which conversations need a fresh page', () => {
      bumpReconcileSeq(2);

      resetThreadCache();

      expect(isFreshPageNeeded(2)).toBe(false);
    });

    it('keeps at most 40 windows', () => {
      expect(MAX_THREAD_WINDOWS).toBe(40);
    });

    it('windowIdsToEvict returns the least recently used windows past the cap, never the selected one', () => {
      const rows = [1, 2, 3, 4, 5].map(id => ({ id, dataFetched: true }));
      [1, 2, 3, 4, 5].forEach(id => touchWindow(id, START + id));

      expect(windowIdsToEvict(rows, 1, 3).sort()).toEqual([2, 3]);
      expect(windowIdsToEvict(rows, null, 3).sort()).toEqual([1, 2]);
      expect(windowIdsToEvict(rows, 1, 5)).toEqual([]);
    });

    it('windowIdsToEvict evicts the windows never used first and ignores rows without a window', () => {
      const rows = [
        { id: 1, dataFetched: true },
        { id: 2, dataFetched: true },
        { id: 3, dataFetched: true },
        { id: 4 },
        { id: 5, dataFetched: false },
      ];
      touchWindow(2, START + 2);
      touchWindow(3, START + 3);
      touchWindow(4, START + 4);

      expect(windowIdsToEvict(rows, null, 2)).toEqual([1]);
      expect(windowIdsToEvict(rows, null, 1)).toEqual([2, 1]);
    });

    it('windowIdsToEvict forgets the uses of conversations without a window', () => {
      const rows = [{ id: 1, dataFetched: true }, { id: 2 }];
      touchWindow(1);
      touchWindow(2);
      touchWindow(99);
      expect(windowUseCount()).toBe(3);

      windowIdsToEvict(rows, 2);

      expect(windowUseCount()).toBe(1);
      expect(windowIdsToEvict([{ id: 1, dataFetched: true }], null, 0)).toEqual(
        [1]
      );
    });

    it('a window used again moves to the time of its last use', () => {
      const rows = [1, 2].map(id => ({ id, dataFetched: true }));
      touchWindow(1, START + 1);
      touchWindow(2, START + 2);
      vi.setSystemTime(START + 3);
      touchWindow(1);

      expect(windowIdsToEvict(rows, null, 1)).toEqual([2]);
    });

    it('forgetWindow and resetThreadCache forget uses', () => {
      touchWindow(1);
      touchWindow(2);

      forgetWindow(1);
      expect(windowUseCount()).toBe(1);

      resetThreadCache();
      expect(windowUseCount()).toBe(0);
    });

    it('forgetReconcileState forgets the request order and the fresh-page mark', () => {
      bumpReconcileSeq(2);
      expect(isReconcileSuperseded(2, 0)).toBe(true);

      forgetReconcileState(2);

      expect(isReconcileSuperseded(2, 0)).toBe(false);
      expect(isFreshPageNeeded(2)).toBe(false);
    });

    it('forgetReconcileState keeps both while a request for the conversation is in flight', () => {
      startReconcileRequest(2);
      startReconcileRequest(2);
      bumpReconcileSeq(2);

      forgetReconcileState(2);
      settleReconcileRequest(2);
      forgetReconcileState(2);

      expect(isReconcileSuperseded(2, 0)).toBe(true);
      expect(isFreshPageNeeded(2)).toBe(true);

      settleReconcileRequest(2);
      forgetReconcileState(2);
      expect(isReconcileSuperseded(2, 0)).toBe(false);
    });

    it('forgetReconcileState keeps the fresh-page mark of a stale window', () => {
      bumpReconcileSeq(2);

      forgetReconcileState(2, { stale: true });

      expect(isReconcileSuperseded(2, 0)).toBe(false);
      expect(isFreshPageNeeded(2)).toBe(true);
    });

    it('startReconcileRequest returns a new sequence number', () => {
      const first = startReconcileRequest(2);

      expect(startReconcileRequest(3)).toBe(first + 1);
    });

    it('resetThreadCache forgets the requests in flight', () => {
      startReconcileRequest(2);
      bumpReconcileSeq(2);

      resetThreadCache();
      bumpReconcileSeq(2);
      forgetReconcileState(2);

      expect(isReconcileSuperseded(2, 0)).toBe(false);
    });
  });

  describe('B1: windows survive list reloads; LRU of 40; trim on deselect', () => {
    const NOW = Date.parse('2026-12-07T10:00:00.000Z');

    const idRange = (from, to) =>
      Array.from({ length: to - from + 1 }, (_, index) => from + index);

    const messageOf = (conversationId, id, overrides = {}) =>
      message(id, {
        conversation_id: conversationId,
        created_at: 1000 + (typeof id === 'number' ? id : 0),
        updated_at: '2026-12-07T09:00:00.000Z',
        ...overrides,
      });

    const listRow = (id, lastId, overrides = {}) => ({
      id,
      inbox_id: 1,
      status: 'open',
      updated_at: 100,
      labels: [],
      unread_count: 0,
      meta: { sender: { id: 7 } },
      messages: [messageOf(id, lastId)],
      ...overrides,
    });

    const windowedRow = (id, from, to, overrides = {}) =>
      listRow(id, to, {
        messages: idRange(from, to).map(messageId => messageOf(id, messageId)),
        dataFetched: true,
        allMessagesLoaded: true,
        windowEpoch: 1,
        windowReconciledAt: NOW - 60000,
        ...overrides,
      });

    const pageOf = (conversationId, ids, epoch = 1) => ({
      data: {
        meta: { labels: [], workflow_epoch: epoch },
        payload: ids.map(id => messageOf(conversationId, id)),
      },
    });

    const latestTwentyOf = conversationId =>
      pageOf(
        conversationId,
        idRange(conversationId * 1000 + 1, conversationId * 1000 + 20)
      );

    const deferred = () => {
      let resolve;
      const promise = new Promise(res => {
        resolve = res;
      });
      return { promise, resolve };
    };

    const buildStore = ({
      instantSwitch = true,
      rows = [],
      selectedChatId = null,
      attachments = {},
      attachmentsLoaded = {},
    } = {}) => {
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
            mutations: { [types.SET_CONVERSATION_METADATA]: () => {} },
          },
          contacts: {
            namespaced: true,
            actions: { setContact: () => {} },
            mutations: { [types.SET_CONTACTS]: () => {} },
          },
        },
      });
      const { state } = store;
      const row = id =>
        state.conversations.allConversations.find(c => c.id === id);
      const idsOfRow = id => row(id).messages.map(m => m.id);
      const windowedIds = () =>
        state.conversations.allConversations
          .filter(c => c.dataFetched === true)
          .map(c => c.id);
      const select = id => store.commit(types.SET_CURRENT_CHAT_WINDOW, row(id));
      const replaceWith = (fresh, replaceScope) =>
        store.commit(types.SET_ALL_CONVERSATION, {
          conversations: fresh,
          replace: true,
          replaceScope,
        });
      const mergeWith = fresh =>
        store.commit(types.SET_ALL_CONVERSATION, {
          conversations: fresh,
          replace: false,
        });
      return {
        store,
        state: state.conversations,
        row,
        idsOfRow,
        windowedIds,
        select,
        replaceWith,
        mergeWith,
      };
    };

    const openInTurn = (store, row, ids) =>
      ids.reduce(
        (chain, id) =>
          chain.then(async () => {
            vi.setSystemTime(NOW + id * 1000);
            await store.dispatch('setActiveChat', { data: row(id) });
            await flushPromises();
          }),
        Promise.resolve()
      );

    beforeEach(() => {
      resetThreadCache();
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(NOW);
      MessageApi.getLatestMessages.mockImplementation(id =>
        Promise.resolve(latestTwentyOf(id))
      );
      ConversationApi.getAllAttachments.mockResolvedValue({
        data: { payload: [] },
      });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    describe('list reloads', () => {
      it('a page-1 replace keeps every window', () => {
        const { state, row, replaceWith } = buildStore({
          rows: [
            windowedRow(1, 10, 29),
            windowedRow(2, 10, 39, {
              windowEpoch: 2,
              allMessagesLoaded: false,
            }),
          ],
          selectedChatId: 1,
        });
        const { messages } = row(2);

        replaceWith([
          listRow(1, 29),
          listRow(2, 39, { status: 'pending', unread_count: 4 }),
        ]);

        expect(row(2).messages).toBe(messages);
        expect(row(2).messages).toHaveLength(30);
        expect(row(2).dataFetched).toBe(true);
        expect(row(2).allMessagesLoaded).toBe(false);
        expect(row(2).windowEpoch).toBe(2);
        expect(row(2).windowReconciledAt).toBe(NOW - 60000);
        expect(row(2).windowStale).toBeUndefined();
        expect(row(2).status).toBe('pending');
        expect(row(2).unread_count).toBe(4);
        expect(state.allConversations).toHaveLength(2);
      });

      it('a next-page merge keeps windows', () => {
        const { row, mergeWith } = buildStore({
          rows: [windowedRow(1, 10, 29), windowedRow(2, 10, 39)],
          selectedChatId: 1,
        });
        const { messages } = row(2);

        mergeWith([listRow(2, 39, { status: 'pending' })]);

        expect(row(2).messages).toBe(messages);
        expect(row(2).dataFetched).toBe(true);
        expect(row(2).windowEpoch).toBe(1);
        expect(row(2).status).toBe('pending');
      });

      it("a carried window becomes stale when the fresh row's last message is newer, and the fresh message is not spliced in", () => {
        const { row, idsOfRow, replaceWith, mergeWith } = buildStore({
          rows: [windowedRow(2, 10, 39), windowedRow(3, 10, 39)],
        });

        replaceWith([listRow(2, 41), listRow(3, 39)]);
        mergeWith([listRow(3, 40)]);

        expect(row(2).windowStale).toBe(true);
        expect(idsOfRow(2)).toEqual(idRange(10, 39));
        expect(row(3).windowStale).toBe(true);
        expect(idsOfRow(3)).toEqual(idRange(10, 39));
      });

      it('rows without a window are replaced by the fresh row', () => {
        const { row, replaceWith, mergeWith } = buildStore({
          rows: [listRow(2, 12), listRow(3, 12)],
        });
        const freshTwo = listRow(2, 40, { status: 'resolved' });
        const freshThree = listRow(3, 41, { status: 'pending' });

        replaceWith([freshTwo, listRow(3, 12)]);
        mergeWith([freshThree]);

        expect(row(2)).toEqual(freshTwo);
        expect(row(3)).toEqual(freshThree);
      });

      it("a tab A → B → A round-trip keeps A's window", () => {
        const inTabA = c => c.inbox_id === 1;
        const inTabB = c => c.inbox_id === 2;
        const { row, idsOfRow, replaceWith } = buildStore({
          rows: [windowedRow(1, 10, 29), windowedRow(2, 10, 29)],
        });

        replaceWith(
          [listRow(3, 50, { inbox_id: 2 }), listRow(4, 60, { inbox_id: 2 })],
          inTabB
        );
        replaceWith([listRow(1, 29), listRow(2, 29)], inTabA);

        expect(idsOfRow(1)).toEqual(idRange(10, 29));
        expect(idsOfRow(2)).toEqual(idRange(10, 29));
        expect(row(1).dataFetched).toBe(true);
        expect(row(2).windowEpoch).toBe(1);
        expect(row(2).windowStale).toBeUndefined();
      });

      it('a window dropped by an epoch event is not resurrected by the next page-1 replace', () => {
        const { store, row, replaceWith } = buildStore({
          rows: [windowedRow(1, 10, 29), windowedRow(2, 10, 29)],
          selectedChatId: 1,
        });
        store.commit(types.UPDATE_CONVERSATION, {
          ...listRow(2, 30),
          updated_at: 200,
          workflow_epoch: 2,
        });
        expect(row(2).dataFetched).toBeUndefined();
        const fresh = listRow(2, 30, { updated_at: 300 });

        replaceWith([listRow(1, 29), fresh]);

        expect(row(2)).toEqual(fresh);
      });

      it('flag off: a page-1 replace replaces non-selected rows wholesale', () => {
        const { state, row, replaceWith } = buildStore({
          instantSwitch: false,
          rows: [windowedRow(1, 10, 29), windowedRow(2, 10, 39)],
          selectedChatId: 1,
          attachments: { 2: [{ id: 1, message_id: 12 }] },
          attachmentsLoaded: { 2: true },
        });
        const fresh = listRow(2, 41);

        replaceWith([listRow(1, 29), fresh]);

        expect(row(2)).toStrictEqual(fresh);
        expect(state.attachmentsLoaded).toEqual({ 2: true });
        expect(windowUseCount()).toBe(0);
      });

      it('flag off: a next-page merge replaces non-selected rows wholesale (today)', () => {
        const { row, mergeWith } = buildStore({
          instantSwitch: false,
          rows: [windowedRow(1, 10, 29), windowedRow(2, 10, 39)],
          selectedChatId: 1,
        });
        const fresh = listRow(2, 41);

        mergeWith([fresh]);

        expect(row(2)).toStrictEqual(fresh);
      });
    });

    describe('LRU of 40', () => {
      it('60 opens leave at most 40 windows, the selected one included, and windowUseCount() <= 40', async () => {
        const { store, state, row, windowedIds } = buildStore({
          rows: idRange(1, 60).map(id => listRow(id, id * 1000 + 20)),
        });

        await openInTurn(store, row, idRange(1, 60));

        expect(state.selectedChatId).toBe(60);
        expect(windowedIds()).toEqual(idRange(21, 60));
        expect(windowUseCount()).toBeLessThanOrEqual(40);
        expect(row(1).messages.map(m => m.id)).toEqual([1020]);
      });

      it('every deselected window holds at most 100 messages after 60 opens', async () => {
        const { store, state, row, windowedIds } = buildStore({
          rows: idRange(1, 60).map(id =>
            windowedRow(id, id * 1000 - 129, id * 1000 + 20)
          ),
        });

        await openInTurn(store, row, idRange(1, 60));

        expect(windowedIds().length).toBeLessThanOrEqual(40);
        expect(windowUseCount()).toBeLessThanOrEqual(40);
        state.allConversations
          .filter(c => c.id !== 60)
          .forEach(c => expect(c.messages.length).toBeLessThanOrEqual(100));
        idRange(21, 40).forEach(id => {
          expect(row(id).messages).toHaveLength(100);
          expect(row(id).allMessagesLoaded).toBe(false);
        });
      });

      it('the selected row is never evicted', async () => {
        const { store, row, idsOfRow, windowedIds } = buildStore({
          rows: [
            windowedRow(1, 1001, 1020),
            ...idRange(2, 46).map(id => listRow(id, id * 1000 + 20)),
          ],
        });
        await store.dispatch('setActiveChat', { data: row(1) });

        await idRange(2, 46).reduce(
          (chain, id) =>
            chain.then(() => {
              vi.setSystemTime(NOW + id * 1000);
              return store.dispatch('reconcileThread', { id });
            }),
          Promise.resolve()
        );

        expect(row(1).dataFetched).toBe(true);
        expect(idsOfRow(1)).toEqual(idRange(1001, 1020));
        expect(windowedIds()).toEqual([1, ...idRange(8, 46)]);
      });

      it('eviction keeps the last confirmed message plus local pending/failed messages', () => {
        const sending = messageOf(1, PENDING_ID, { status: 'progress' });
        const failedSend = messageOf(
          1,
          'a3c9e1f0-3b8d-4f61-9f2a-6d1e0c7b5a42',
          {
            status: 'failed',
            meta: { error: 'Network Error' },
          }
        );
        const { row, select } = buildStore({
          rows: [
            windowedRow(1, 10, 29, {
              messages: [
                ...idRange(10, 29).map(id => messageOf(1, id)),
                sending,
                failedSend,
              ],
            }),
            ...idRange(2, 41).map(id => windowedRow(id, 10, 29)),
          ],
          attachments: { 1: [{ id: 1, message_id: 12 }] },
          attachmentsLoaded: { 1: true },
        });
        touchWindow(1, NOW);
        idRange(2, 41).forEach(id => touchWindow(id, NOW + id));

        select(41);

        expect(row(1).messages.map(m => m.id)).toEqual([
          29,
          PENDING_ID,
          failedSend.id,
        ]);
        expect(row(1).dataFetched).toBeUndefined();
        expect(row(1).windowEpoch).toBeUndefined();
        expect(row(2).dataFetched).toBe(true);
      });

      it('an evicted window forgets its attachments', () => {
        const { state, select } = buildStore({
          rows: idRange(1, 41).map(id => windowedRow(id, 10, 29)),
          attachments: {
            1: [{ id: 1, message_id: 12 }],
            2: [{ id: 2, message_id: 12 }],
          },
          attachmentsLoaded: { 1: true, 2: true },
        });
        idRange(1, 41).forEach(id => touchWindow(id, NOW + id));

        select(41);

        expect(state.attachments).toEqual({ 2: [{ id: 2, message_id: 12 }] });
        expect(state.attachmentsLoaded).toEqual({ 2: true });
      });

      it('a preload of a non-selected row counts as a use', async () => {
        const { store, row, windowedIds } = buildStore({
          rows: [
            ...idRange(1, 40).map(id => windowedRow(id, 10, 29)),
            listRow(41, 41020),
          ],
        });
        idRange(1, 40).forEach(id => touchWindow(id, NOW - 1000 + id));
        MessageApi.getLatestMessages.mockImplementation(id =>
          Promise.resolve(pageOf(id, idRange(10, 29)))
        );

        await store.dispatch('reconcileThread', { id: 1 });
        vi.setSystemTime(NOW + 1000);
        MessageApi.getLatestMessages.mockImplementation(id =>
          Promise.resolve(latestTwentyOf(id))
        );
        await store.dispatch('setActiveChat', { data: row(41) });

        expect(row(1).dataFetched).toBe(true);
        expect(row(2).dataFetched).toBeUndefined();
        expect(windowedIds()).toEqual([1, ...idRange(3, 41)]);
      });

      it('the chat being left counts as used, so it outlives windows used while it was open', async () => {
        const { store, row, windowedIds } = buildStore({
          rows: [
            windowedRow(1, 1001, 1020),
            ...idRange(2, 41).map(id => listRow(id, id * 1000 + 20)),
            listRow(42, 42020),
          ],
        });
        await store.dispatch('setActiveChat', { data: row(1) });
        await idRange(2, 41).reduce(
          (chain, id) =>
            chain.then(() => {
              vi.setSystemTime(NOW + id * 1000);
              return store.dispatch('reconcileThread', { id });
            }),
          Promise.resolve()
        );
        vi.setSystemTime(NOW + 50000);

        await store.dispatch('setActiveChat', { data: row(42) });

        expect(row(1).dataFetched).toBe(true);
        expect(windowedIds()).toEqual([1, ...idRange(4, 42)]);
      });

      it('opening a chat counts as a use even when its window is fresh and no page is requested', async () => {
        const { store, state, row } = buildStore({
          rows: [
            windowedRow(1, 1001, 1020, { windowReconciledAt: NOW }),
            ...idRange(2, 40).map(id => windowedRow(id, 10, 29)),
          ],
        });
        idRange(2, 40).forEach(id => touchWindow(id, NOW - 1000 + id));
        vi.setSystemTime(NOW + 1000);

        await store.dispatch('setActiveChat', { data: row(1) });
        await flushPromises();

        expect(MessageApi.getLatestMessages).not.toHaveBeenCalled();
        expect(windowIdsToEvict(state.allConversations, null, 39)).toEqual([2]);
      });

      it('DELETE_CONVERSATION forgets the LRU entry', async () => {
        const { store, row } = buildStore({
          rows: [listRow(1, 1020), listRow(2, 2020)],
        });
        await store.dispatch('setActiveChat', { data: row(1) });
        await store.dispatch('setActiveChat', { data: row(2) });
        expect(windowUseCount()).toBe(2);

        store.commit(types.DELETE_CONVERSATION, 1);

        expect(windowUseCount()).toBe(1);
      });

      it('DROP_THREAD_WINDOW and DROP_OTHER_THREAD_WINDOWS forget the LRU entries', async () => {
        const { store, row } = buildStore({
          rows: [listRow(1, 1020), listRow(2, 2020), listRow(3, 3020)],
        });
        await openInTurn(store, row, [1, 2, 3]);
        expect(windowUseCount()).toBe(3);

        store.commit(types.DROP_THREAD_WINDOW, 1);
        expect(windowUseCount()).toBe(2);

        store.commit(types.DROP_OTHER_THREAD_WINDOWS);
        expect(windowUseCount()).toBe(1);
      });

      it('eviction forgets the request order and the fresh-page mark of evicted conversations', async () => {
        const { store, row } = buildStore({
          rows: idRange(1, 60).map(id => listRow(id, id * 1000 + 20)),
        });

        await openInTurn(store, row, idRange(1, 60));

        idRange(1, 20).forEach(id => {
          expect(isReconcileSuperseded(id, 0)).toBe(false);
          expect(isFreshPageNeeded(id)).toBe(false);
        });
        expect(isReconcileSuperseded(21, 0)).toBe(true);
        expect(isReconcileSuperseded(60, 0)).toBe(true);
      });

      it('an evicted conversation keeps its request order while an older request for it is in flight', async () => {
        const older = deferred();
        MessageApi.getLatestMessages
          .mockReturnValueOnce(older.promise)
          .mockResolvedValueOnce(pageOf(1, idRange(10, 30)))
          .mockResolvedValueOnce(latestTwentyOf(41));
        const { store, row } = buildStore({
          rows: [
            ...idRange(1, 40).map(id => windowedRow(id, 10, 29)),
            listRow(41, 41020),
          ],
        });

        const first = store.dispatch('reconcileThread', { id: 1 });
        await store.dispatch('reconcileThread', { id: 1, force: true });
        expect(row(1).dataFetched).toBe(true);
        idRange(2, 40).forEach(id => touchWindow(id, NOW + id));
        await store.dispatch('setActiveChat', { data: row(41) });
        expect(row(1).dataFetched).toBeUndefined();

        older.resolve(pageOf(1, idRange(10, 29)));
        await first;

        expect(row(1).dataFetched).toBeUndefined();
        expect(row(1).messages.map(m => m.id)).toEqual([30]);
      });

      it('flag off: SET_CURRENT_CHAT_WINDOW does not trim', () => {
        const { state, row, select } = buildStore({
          instantSwitch: false,
          rows: [windowedRow(1, 1, 150), windowedRow(2, 10, 29)],
          selectedChatId: 1,
        });
        const { messages } = row(1);

        select(2);

        expect(state.selectedChatId).toBe(2);
        expect(row(1).messages).toBe(messages);
        expect(row(1).messages).toHaveLength(150);
        expect(row(1).allMessagesLoaded).toBe(true);
        expect(windowUseCount()).toBe(0);
      });
    });

    describe('trim on deselect', () => {
      it('deselect trims to the newest 100 and clears allMessagesLoaded only when it trimmed', () => {
        const { row, idsOfRow, select } = buildStore({
          rows: [windowedRow(1, 1, 150), windowedRow(2, 1, 80)],
          selectedChatId: 1,
        });

        select(2);
        expect(idsOfRow(1)).toEqual(idRange(51, 150));
        expect(row(1).allMessagesLoaded).toBe(false);

        const { messages } = row(2);
        select(1);
        expect(row(2).messages).toBe(messages);
        expect(row(2).allMessagesLoaded).toBe(true);
      });

      it('reselecting the open chat does not trim it', () => {
        const { row, select } = buildStore({
          rows: [windowedRow(1, 1, 150)],
          selectedChatId: 1,
        });

        select(1);

        expect(row(1).messages).toHaveLength(150);
        expect(row(1).allMessagesLoaded).toBe(true);
      });

      it('CLEAR_CURRENT_CHAT_WINDOW trims the chat it deselects', () => {
        const { store, state, row, idsOfRow } = buildStore({
          rows: [windowedRow(1, 1, 150)],
          selectedChatId: 1,
        });

        store.commit(types.CLEAR_CURRENT_CHAT_WINDOW);

        expect(state.selectedChatId).toBeNull();
        expect(idsOfRow(1)).toEqual(idRange(51, 150));
        expect(row(1).allMessagesLoaded).toBe(false);
      });

      it('flag off: CLEAR_CURRENT_CHAT_WINDOW does not trim', () => {
        const { store, state, row } = buildStore({
          instantSwitch: false,
          rows: [windowedRow(1, 1, 150)],
          selectedChatId: 1,
        });

        store.commit(types.CLEAR_CURRENT_CHAT_WINDOW);

        expect(state.selectedChatId).toBeNull();
        expect(row(1).messages).toHaveLength(150);
        expect(row(1).allMessagesLoaded).toBe(true);
      });

      it('EMPTY_ALL_CONVERSATION trims the chat it deselects and counts it as used', () => {
        const { store, state, row, idsOfRow } = buildStore({
          rows: [windowedRow(1, 1, 150), windowedRow(2, 10, 29)],
          selectedChatId: 1,
        });
        touchWindow(2, NOW - 1000);
        vi.setSystemTime(NOW + 1000);

        store.commit(types.EMPTY_ALL_CONVERSATION);

        expect(state.selectedChatId).toBeNull();
        expect(idsOfRow(1)).toEqual(idRange(51, 150));
        expect(row(1).allMessagesLoaded).toBe(false);
        expect(windowIdsToEvict(state.allConversations, null, 1)).toEqual([2]);
      });

      it('flag off: EMPTY_ALL_CONVERSATION does not trim', () => {
        const { store, state, row } = buildStore({
          instantSwitch: false,
          rows: [windowedRow(1, 1, 150)],
          selectedChatId: 1,
        });

        store.commit(types.EMPTY_ALL_CONVERSATION);

        expect(state.selectedChatId).toBeNull();
        expect(row(1).messages).toHaveLength(150);
        expect(row(1).allMessagesLoaded).toBe(true);
        expect(windowUseCount()).toBe(0);
      });
    });

    describe('attachments of rows without a window', () => {
      const attachmentsOf = (...ids) =>
        Object.fromEntries(ids.map(id => [id, [{ id, message_id: 12 }]]));
      const loadedOf = (...ids) =>
        Object.fromEntries(ids.map(id => [id, true]));

      it('flag on: DELETE_CONVERSATION forgets the attachments and the mark that they were loaded (retention.changed too)', () => {
        const { store, state } = buildStore({
          rows: [windowedRow(1, 10, 29), windowedRow(2, 10, 29)],
          attachments: attachmentsOf(1, 2),
          attachmentsLoaded: loadedOf(1, 2),
        });

        store.commit(types.DELETE_CONVERSATION, 2);

        expect(state.attachments).toEqual(attachmentsOf(1));
        expect(state.attachmentsLoaded).toEqual(loadedOf(1));
      });

      it('flag off: DELETE_CONVERSATION keeps the attachments (today)', () => {
        const { store, state } = buildStore({
          instantSwitch: false,
          rows: [windowedRow(2, 10, 29)],
          attachments: attachmentsOf(2),
          attachmentsLoaded: loadedOf(2),
        });

        store.commit(types.DELETE_CONVERSATION, 2);

        expect(state.attachments).toEqual(attachmentsOf(2));
        expect(state.attachmentsLoaded).toEqual(loadedOf(2));
      });

      it('a page-1 replace forgets the attachments of a row without a window, not of a window or the selected row', () => {
        const { state, replaceWith } = buildStore({
          rows: [listRow(1, 12), listRow(2, 12), windowedRow(3, 10, 29)],
          selectedChatId: 1,
          attachments: attachmentsOf(1, 2, 3),
          attachmentsLoaded: loadedOf(1, 2, 3),
        });

        replaceWith([listRow(1, 12), listRow(2, 12), listRow(3, 29)]);

        expect(state.attachments).toEqual(attachmentsOf(1, 3));
        expect(state.attachmentsLoaded).toEqual(loadedOf(1, 3));
      });

      it('a next-page merge forgets the attachments of a row without a window', () => {
        const { state, mergeWith } = buildStore({
          rows: [listRow(2, 12), windowedRow(3, 10, 29)],
          attachments: attachmentsOf(2, 3),
          attachmentsLoaded: loadedOf(2, 3),
        });

        mergeWith([listRow(2, 12), listRow(3, 29)]);

        expect(state.attachments).toEqual(attachmentsOf(3));
        expect(state.attachmentsLoaded).toEqual(loadedOf(3));
      });

      it('an event entering retention forgets the attachments of a row without a window', () => {
        const { store, state } = buildStore({
          rows: [listRow(2, 12), listRow(3, 12)],
          attachments: attachmentsOf(2, 3),
          attachmentsLoaded: loadedOf(2, 3),
        });

        store.commit(types.UPDATE_CONVERSATION, {
          ...listRow(2, 12),
          updated_at: 200,
          retention_active: true,
        });

        expect(state.attachments).toEqual(attachmentsOf(3));
        expect(state.attachmentsLoaded).toEqual(loadedOf(3));
      });

      it('an event with another workflow epoch than the last event forgets them; the first known epoch does not', () => {
        const { store, state } = buildStore({
          rows: [listRow(2, 12, { workflow_epoch: 1 }), listRow(3, 12)],
          attachments: attachmentsOf(2, 3),
          attachmentsLoaded: loadedOf(2, 3),
        });

        store.commit(types.UPDATE_CONVERSATION, {
          ...listRow(2, 12),
          updated_at: 200,
          workflow_epoch: 2,
        });
        store.commit(types.UPDATE_CONVERSATION, {
          ...listRow(3, 12),
          updated_at: 200,
          workflow_epoch: 2,
        });

        expect(state.attachments).toEqual(attachmentsOf(3));
        expect(state.attachmentsLoaded).toEqual(loadedOf(3));
      });

      it('a page requested before an event entering retention does not give the row a window', async () => {
        const older = deferred();
        MessageApi.getLatestMessages.mockReturnValueOnce(older.promise);
        const { store, row } = buildStore({ rows: [listRow(2, 12)] });

        const reconcile = store.dispatch('reconcileThread', { id: 2 });
        store.commit(types.UPDATE_CONVERSATION, {
          ...listRow(2, 12),
          updated_at: 200,
          retention_active: true,
        });
        older.resolve(pageOf(2, idRange(1, 12)));
        await reconcile;

        expect(row(2).dataFetched).toBeUndefined();
        expect(row(2).messages.map(m => m.id)).toEqual([12]);
      });

      it('an event entering retention on the open chat without a window reconciles it and reloads its attachments', async () => {
        const { store } = buildStore({
          rows: [listRow(2, 12)],
          selectedChatId: 2,
          attachments: attachmentsOf(2),
          attachmentsLoaded: loadedOf(2),
        });

        store.dispatch('updateConversation', {
          ...listRow(2, 12),
          updated_at: 200,
          retention_active: true,
        });
        await flushPromises();

        expect(MessageApi.getLatestMessages).toHaveBeenCalledWith(2, {
          fresh: true,
        });
        expect(ConversationApi.getAllAttachments).toHaveBeenCalledWith(2);
      });

      it('flag off: an event entering retention keeps the attachments of a row without a window', () => {
        const { store, state } = buildStore({
          instantSwitch: false,
          rows: [listRow(2, 12, { workflow_epoch: 1 })],
          attachments: attachmentsOf(2),
          attachmentsLoaded: loadedOf(2),
        });

        store.commit(types.UPDATE_CONVERSATION, {
          ...listRow(2, 12),
          updated_at: 200,
          workflow_epoch: 2,
          retention_active: true,
        });

        expect(state.attachments).toEqual(attachmentsOf(2));
        expect(state.attachmentsLoaded).toEqual(loadedOf(2));
      });
    });

    describe('stale windows ask for a fresh page', () => {
      const reconcilingContext = (store, dispatch = vi.fn()) => ({
        commit: store.commit,
        dispatch: (type, payload, options) => {
          dispatch(type, payload, options);
          return type === 'reconcileThread'
            ? store.dispatch(type, payload)
            : undefined;
        },
        state: store.state.conversations,
      });

      const pageOneOf = rows => [
        { page: 1 },
        { payload: rows, meta: {} },
        'all',
      ];

      it('a window marked stale by a list reload asks for a fresh page on its next open', async () => {
        MessageApi.getLatestMessages.mockResolvedValue(
          pageOf(2, idRange(22, 41))
        );
        const { store, row, idsOfRow, replaceWith } = buildStore({
          rows: [windowedRow(2, 10, 39)],
        });

        replaceWith([listRow(2, 41)]);
        await store.dispatch('setActiveChat', { data: row(2) });

        expect(MessageApi.getLatestMessages).toHaveBeenCalledWith(2, {
          fresh: true,
        });
        expect(row(2).windowStale).toBe(false);
        expect(idsOfRow(2)).toEqual(idRange(10, 41));
        expect(isFreshPageNeeded(2)).toBe(false);
      });

      it('a reload that marks the selected window stale reconciles it at once', async () => {
        const dispatched = vi.fn();
        MessageApi.getLatestMessages.mockResolvedValue(
          pageOf(2, idRange(22, 41))
        );
        const { store, row } = buildStore({
          rows: [windowedRow(2, 10, 39), windowedRow(3, 10, 39)],
          selectedChatId: 2,
        });

        buildConversationList(
          reconcilingContext(store, dispatched),
          ...pageOneOf([listRow(2, 41), listRow(3, 41)])
        );
        await flushPromises();

        expect(dispatched).toHaveBeenCalledWith(
          'reconcileThread',
          { id: 2 },
          undefined
        );
        expect(MessageApi.getLatestMessages.mock.calls).toEqual([
          [2, { fresh: true }],
        ]);
        expect(row(2).windowStale).toBe(false);
        expect(row(3).windowStale).toBe(true);
      });

      it('a reload that leaves the selected window up to date reconciles nothing', async () => {
        const dispatched = vi.fn();
        const { store } = buildStore({
          rows: [windowedRow(2, 10, 39)],
          selectedChatId: 2,
        });

        buildConversationList(
          reconcilingContext(store, dispatched),
          ...pageOneOf([listRow(2, 39)])
        );
        await flushPromises();

        expect(dispatched).not.toHaveBeenCalledWith(
          'reconcileThread',
          expect.anything(),
          undefined
        );
        expect(MessageApi.getLatestMessages).not.toHaveBeenCalled();
      });

      it('a reload retries the selected window that is still stale after its page failed', async () => {
        const dispatched = vi.fn();
        MessageApi.getLatestMessages
          .mockRejectedValueOnce({ response: { status: 500 } })
          .mockResolvedValue(pageOf(2, idRange(22, 41)));
        const { store, row, idsOfRow } = buildStore({
          rows: [windowedRow(2, 10, 39)],
          selectedChatId: 2,
        });

        buildConversationList(
          reconcilingContext(store, dispatched),
          ...pageOneOf([listRow(2, 41)])
        );
        await flushPromises();
        expect(row(2).windowStale).toBe(true);
        buildConversationList(
          reconcilingContext(store, dispatched),
          ...pageOneOf([listRow(2, 41)])
        );
        await flushPromises();

        expect(MessageApi.getLatestMessages.mock.calls).toEqual([
          [2, { fresh: true }],
          [2, { fresh: true }],
        ]);
        expect(row(2).windowStale).toBe(false);
        expect(idsOfRow(2)).toEqual(idRange(10, 41));
      });

      it('a reload while the fresh page is in flight does not outdate it', async () => {
        const request = deferred();
        MessageApi.getLatestMessages.mockReturnValueOnce(request.promise);
        const { store, row, idsOfRow, replaceWith } = buildStore({
          rows: [windowedRow(2, 10, 39), windowedRow(3, 10, 29)],
          selectedChatId: 3,
        });
        replaceWith([listRow(2, 41), listRow(3, 29)]);
        const open = store.dispatch('setActiveChat', { data: row(2) });

        buildConversationList(
          reconcilingContext(store),
          ...pageOneOf([listRow(2, 41), listRow(3, 29)])
        );
        request.resolve(pageOf(2, idRange(22, 41)));
        await open;

        expect(MessageApi.getLatestMessages).toHaveBeenCalledTimes(1);
        expect(row(2).windowStale).toBe(false);
        expect(idsOfRow(2)).toEqual(idRange(10, 41));
      });

      it('an evicted stale window still asks for a fresh page', async () => {
        const { store, row, select, replaceWith } = buildStore({
          rows: idRange(1, 41).map(id => windowedRow(id, 10, 29)),
        });
        idRange(1, 41).forEach(id => touchWindow(id, NOW + id));
        replaceWith(idRange(1, 41).map(id => listRow(id, id === 1 ? 31 : 29)));
        select(41);
        expect(row(1).dataFetched).toBeUndefined();

        await store.dispatch('reconcileThread', { id: 1 });

        expect(MessageApi.getLatestMessages).toHaveBeenCalledWith(1, {
          fresh: true,
        });
      });

      it('flag off: buildConversationList dispatches no reconcile', async () => {
        const dispatched = vi.fn();
        const { store } = buildStore({
          instantSwitch: false,
          rows: [windowedRow(2, 10, 39)],
          selectedChatId: 2,
        });

        buildConversationList(
          reconcilingContext(store, dispatched),
          ...pageOneOf([listRow(2, 41)])
        );
        await flushPromises();

        expect(dispatched).not.toHaveBeenCalledWith(
          'reconcileThread',
          expect.anything(),
          undefined
        );
        expect(MessageApi.getLatestMessages).not.toHaveBeenCalled();
      });
    });
  });
});
