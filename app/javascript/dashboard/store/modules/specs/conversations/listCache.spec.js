import { createStore } from 'vuex';
import ConversationApi from '../../../../api/inbox/conversation';
import conversations, {
  mutations,
  MAX_CACHED_CONVERSATIONS,
} from '../../conversations';
import conversationPage from '../../conversationPage';
import {
  canMatchConversationListLocally,
  getConversationListKey,
  getConversationListScope,
} from '../../conversations/helpers';
import { buildConversationList } from '../../conversations/helpers/actionHelpers';
import types from '../../../mutation-types';

vi.mock('../../../../api/inbox/conversation', () => ({
  default: { get: vi.fn(), filter: vi.fn() },
}));

const ME = 7;

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const listResponse = payload => ({ data: { data: { payload, meta: {} } } });

const conv = (id, overrides = {}) => ({
  id,
  status: 'open',
  inbox_id: 1,
  last_activity_at: id,
  labels: [],
  messages: [],
  meta: { sender: { id: id + 1000 }, assignee: null, team: null },
  ...overrides,
});

const OPEN = { assigneeType: 'unassigned', status: 'open' };
const ARCHIVE = { assigneeType: 'resolved', status: 'resolved' };
const WAITING = {
  assigneeType: 'stand_by',
  status: 'stand_by',
  conversationType: 'pending',
};
const PARTICIPATING = {
  assigneeType: 'unassigned',
  status: 'open',
  conversationType: 'participating',
};

const buildStore = () =>
  createStore({
    modules: {
      conversations: {
        ...conversations,
        state: () => ({
          allConversations: [],
          cachedConversationIds: new Set(),
          attachments: {},
          listLoadingStatus: false,
          chatSortFilter: 'last_activity_at_desc',
          selectedChatId: null,
          appliedFilters: [],
          conversationFilters: {},
          sidebarCountsData: [],
          syncConversationsMessages: {},
          operatorNotifications: new Map(),
          conversationTopics: new Map(),
          cachedUnreadCounts: {
            total: 0,
            byInbox: {},
            byLabel: {},
            byTeam: {},
          },
        }),
      },
      conversationPage: {
        ...conversationPage,
        state: () => ({
          currentPage: {},
          hasEndReached: {},
          loadError: {},
          generation: 0,
          refreshedAt: {},
          openListRows: 'hidden',
        }),
      },
      conversationStats: {
        namespaced: true,
        actions: { set: () => {}, get: () => {} },
      },
      conversationLabels: {
        namespaced: true,
        actions: {
          setBulkConversationLabels: () => {},
          setConversationLabel: () => {},
        },
      },
      contacts: {
        namespaced: true,
        mutations: { [types.SET_CONTACTS]: () => {} },
        actions: { setContact: () => {} },
      },
      customViews: {
        namespaced: true,
        state: () => ({ activeFolder: null }),
        getters: { getActiveConversationFolder: s => s.activeFolder },
        mutations: {
          setActive: (s, folder) => {
            s.activeFolder = folder;
          },
        },
      },
    },
    getters: {
      getCurrentUser: () => ({
        id: ME,
        role: 'administrator',
        accounts: [{ id: 1, role: 'administrator' }],
      }),
      getCurrentAccountId: () => 1,
    },
  });

/**
 * Mirrors what ChatList does on a tab switch: reset the paging state, start a
 * visit to the new list (shown from the cache when `fromCache`), point the
 * chat list filters at it and request its first page.
 */
const switchTo = (store, filters, { fromCache = false } = {}) => {
  store.dispatch('conversationPage/reset');
  store.dispatch('conversationPage/openList', { fromCache });
  store.dispatch('updateChatListFilters', { ...filters, page: 1 });
  return store.dispatch('fetchAllConversations');
};

/**
 * Mirrors a reload of the list on screen (sort change, refreshed teams or
 * folders): the paging state resets, the visit goes on.
 */
const reloadList = store => {
  store.dispatch('conversationPage/reset');
  store.dispatch('updateChatListFilters', { page: 1 });
  return store.dispatch('fetchAllConversations');
};

const ids = list => list.map(c => c.id);
const openRows = store => ids(store.getters.getUnAssignedChats(OPEN));
const archiveRows = store => ids(store.getters.getResolvedChats(ARCHIVE));
const waitingRows = store => ids(store.getters.getAllStatusChats(WAITING));

describe('conversation list cache (stale-while-revalidate)', () => {
  let store;

  beforeEach(() => {
    ConversationApi.get.mockReset();
    ConversationApi.filter.mockReset();
    store = buildStore();
  });

  describe('tab switch', () => {
    beforeEach(async () => {
      ConversationApi.get.mockResolvedValueOnce(
        listResponse([conv(1), conv(2)])
      );
      await switchTo(store, OPEN);
      ConversationApi.get.mockResolvedValueOnce(
        listResponse([
          conv(11, { status: 'resolved' }),
          conv(12, { status: 'resolved' }),
        ])
      );
      await switchTo(store, ARCHIVE);
    });

    it('keeps the rows of the previously visited tab', () => {
      expect(archiveRows(store)).toEqual([12, 11]);
      expect(openRows(store)).toEqual([2, 1]);
    });

    it('renders the cached rows at once, then replaces them with the fresh first page', async () => {
      const request = deferred();
      ConversationApi.get.mockReturnValueOnce(request.promise);
      const refresh = switchTo(store, OPEN);

      expect(openRows(store)).toEqual([2, 1]);
      expect(store.getters.getChatListLoadingStatus).toBe(true);

      request.resolve(
        listResponse([conv(2, { last_activity_at: 50 }), conv(3)])
      );
      await refresh;

      expect(openRows(store)).toEqual([2, 3]);
      expect(store.getters.getChatListLoadingStatus).toBe(false);
      expect(
        store.getters['conversationPage/getCurrentPageFilter']('unassigned')
      ).toBe(1);
    });

    it('drops a cached row that left the tab even when the fresh page is empty', async () => {
      ConversationApi.get.mockResolvedValueOnce(listResponse([]));
      await switchTo(store, OPEN);
      expect(openRows(store)).toEqual([]);
      expect(archiveRows(store)).toEqual([12, 11]);
      expect(
        store.getters['conversationPage/getHasEndReached']('unassigned')
      ).toBe(true);
    });

    it('never shows rows of one tab in another tab', async () => {
      ConversationApi.get.mockResolvedValueOnce(
        listResponse([conv(5, { status: 'stand_by' })])
      );
      await switchTo(store, WAITING);
      ConversationApi.get.mockResolvedValueOnce(listResponse([conv(4)]));
      await switchTo(store, OPEN);

      expect(openRows(store)).toEqual([4]);
      expect(archiveRows(store)).toEqual([12, 11]);
      expect(waitingRows(store)).toEqual([5]);
    });

    it('keeps applying real-time updates to cached rows of other tabs', async () => {
      ConversationApi.get.mockResolvedValueOnce(listResponse([conv(1)]));
      await switchTo(store, OPEN);

      store.dispatch('updateConversation', conv(11, { status: 'open' }));
      store.dispatch('addConversation', conv(20));

      expect(openRows(store)).toEqual([20, 11, 1]);
      expect(archiveRows(store)).toEqual([12]);
    });
  });

  describe('responses that arrive after a switch', () => {
    it('discards the old tab response and keeps loading until the new one lands', async () => {
      const archive = deferred();
      const open = deferred();
      ConversationApi.get
        .mockReturnValueOnce(archive.promise)
        .mockReturnValueOnce(open.promise);

      const archiveFetch = switchTo(store, ARCHIVE);
      const openFetch = switchTo(store, OPEN);

      archive.resolve(listResponse([conv(11, { status: 'resolved' })]));
      await archiveFetch;
      expect(archiveRows(store)).toEqual([]);
      expect(store.getters.getChatListLoadingStatus).toBe(true);
      expect(
        store.getters['conversationPage/getCurrentPageFilter']('resolved')
      ).toBe(0);

      open.resolve(listResponse([conv(1)]));
      await openFetch;
      expect(openRows(store)).toEqual([1]);
      expect(store.getters.getChatListLoadingStatus).toBe(false);
    });

    it('does not let a late response of the old tab overwrite the new tab', async () => {
      const archive = deferred();
      ConversationApi.get
        .mockReturnValueOnce(archive.promise)
        .mockResolvedValueOnce(listResponse([conv(1)]));

      const archiveFetch = switchTo(store, ARCHIVE);
      await switchTo(store, OPEN);
      archive.resolve(listResponse([conv(11, { status: 'resolved' })]));
      await archiveFetch;

      expect(openRows(store)).toEqual([1]);
      expect(archiveRows(store)).toEqual([]);
      expect(store.getters.getChatListLoadingStatus).toBe(false);
    });

    it('does not record a load error for a tab the user already left', async () => {
      const archive = deferred();
      ConversationApi.get
        .mockReturnValueOnce(archive.promise)
        .mockResolvedValueOnce(listResponse([conv(1)]));

      const archiveFetch = switchTo(store, ARCHIVE);
      await switchTo(store, OPEN);
      archive.reject(new Error('500'));
      await archiveFetch;

      expect(store.getters['conversationPage/hasLoadError']('resolved')).toBe(
        false
      );
      expect(store.getters.getChatListLoadingStatus).toBe(false);
    });
  });

  describe('first page failures', () => {
    const FILTER_QUERY = { payload: [{ attribute_key: 'status' }] };
    const fetchFiltered = (params = {}) =>
      store.dispatch('fetchFilteredConversations', {
        queryData: FILTER_QUERY,
        page: 1,
        ...params,
      });
    const failNextRequest = () =>
      ConversationApi.get.mockRejectedValueOnce(new Error('500'));

    beforeEach(async () => {
      ConversationApi.get.mockResolvedValueOnce(
        listResponse([conv(1), conv(2)])
      );
      await switchTo(store, OPEN);
      ConversationApi.get.mockResolvedValueOnce(
        listResponse([
          conv(11, { status: 'resolved' }),
          conv(12, { status: 'resolved' }),
        ])
      );
      await switchTo(store, ARCHIVE);
    });

    it('drops the cached rows of a list opened from the cache', async () => {
      failNextRequest();
      await switchTo(store, OPEN, { fromCache: true });

      expect(openRows(store)).toEqual([]);
      expect(archiveRows(store)).toEqual([12, 11]);
      expect(store.getters['conversationPage/hasLoadError']('unassigned')).toBe(
        true
      );
    });

    it('keeps the selected conversation and rows received in real time', async () => {
      store.commit(types.SET_CURRENT_CHAT_WINDOW, { id: 2 });
      store.dispatch('addConversation', conv(5));
      failNextRequest();
      await switchTo(store, OPEN, { fromCache: true });

      expect(openRows(store)).toEqual([5, 2]);
    });

    it('leaves the store alone when the list opened without its cached rows', async () => {
      failNextRequest();
      await switchTo(store, OPEN);

      expect(openRows(store)).toEqual([2, 1]);
    });

    it('keeps the rows of a list confirmed during this visit when its reload fails', async () => {
      store.commit(types.CHANGE_CONVERSATION_STATUS, {
        conversationId: 1,
        status: 'resolved',
      });
      failNextRequest();
      await reloadList(store);

      expect(archiveRows(store)).toEqual([12, 11, 1]);
      expect(store.getters['conversationPage/hasLoadError']('resolved')).toBe(
        true
      );
    });

    it('keeps the rows of a list opened from the cache once one of its pages loaded', async () => {
      ConversationApi.get.mockResolvedValueOnce(
        listResponse([conv(1), conv(2)])
      );
      await switchTo(store, OPEN, { fromCache: true });
      failNextRequest();
      await reloadList(store);

      expect(openRows(store)).toEqual([2, 1]);
      expect(archiveRows(store)).toEqual([12, 11]);
    });

    it('leaves the stored rows alone when a later page fails', async () => {
      store.dispatch('updateChatListFilters', { page: 2 });
      failNextRequest();
      await store.dispatch('fetchAllConversations');

      expect(archiveRows(store)).toEqual([12, 11]);
      expect(openRows(store)).toEqual([2, 1]);
    });

    it('ignores the failure of a list the user already left', async () => {
      const archive = deferred();
      ConversationApi.get
        .mockReturnValueOnce(archive.promise)
        .mockResolvedValueOnce(listResponse([conv(1), conv(2)]));
      const archiveFetch = switchTo(store, ARCHIVE, { fromCache: true });
      await switchTo(store, OPEN, { fromCache: true });
      archive.reject(new Error('500'));
      await archiveFetch;

      expect(archiveRows(store)).toEqual([12, 11]);
    });

    it('drops only cached rows when a filtered list opened from the cache fails', async () => {
      store.commit(types.SET_CURRENT_CHAT_WINDOW, { id: 1 });
      store.dispatch('conversationPage/reset');
      store.dispatch('conversationPage/openList', { fromCache: true });
      ConversationApi.filter.mockRejectedValueOnce(new Error('500'));
      await fetchFiltered();

      expect(ids(store.state.conversations.allConversations)).toEqual([
        11, 12, 1,
      ]);
    });

    it('keeps the rows of a filtered list when its reconnect refetch fails', async () => {
      store.dispatch('conversationPage/reset');
      store.dispatch('conversationPage/openList', { fromCache: true });
      ConversationApi.filter.mockResolvedValueOnce({
        data: { payload: [conv(30), conv(31)], meta: {} },
      });
      await fetchFiltered();
      ConversationApi.filter.mockRejectedValueOnce(new Error('500'));
      await fetchFiltered({ retry: true });

      expect(ids(store.state.conversations.allConversations)).toEqual([30, 31]);
      expect(
        store.getters['conversationPage/hasLoadError']('appliedFilters')
      ).toBe(true);
    });
  });

  describe('list refresh time', () => {
    const NOW = new Date('2026-12-03T10:00:00Z').getTime();
    const openKey = getConversationListKey(OPEN);
    const isFresh = key =>
      store.getters['conversationPage/isListRecentlyRefreshed'](key);

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(NOW);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('is recorded when a first page loads and counts as recent for 120 s', async () => {
      ConversationApi.get.mockResolvedValueOnce(listResponse([conv(1)]));
      await switchTo(store, OPEN);

      expect(isFresh(openKey)).toBe(true);
      vi.setSystemTime(NOW + 119 * 1000);
      expect(isFresh(openKey)).toBe(true);
      vi.setSystemTime(NOW + 120 * 1000);
      expect(isFresh(openKey)).toBe(false);
      expect(isFresh(getConversationListKey(ARCHIVE))).toBe(false);
    });

    it('is not moved by later pages, failed first pages or the reconnect delta sync', async () => {
      ConversationApi.get.mockResolvedValueOnce(listResponse([conv(1)]));
      await switchTo(store, OPEN);
      vi.setSystemTime(NOW + 120 * 1000);

      store.dispatch('updateChatListFilters', { page: 2 });
      ConversationApi.get.mockResolvedValueOnce(listResponse([conv(2)]));
      await store.dispatch('fetchAllConversations');
      store.dispatch('updateChatListFilters', {
        page: null,
        updatedWithin: 30,
      });
      ConversationApi.get.mockResolvedValueOnce(listResponse([]));
      await store.dispatch('fetchAllConversations', { retry: true });
      ConversationApi.get.mockRejectedValueOnce(new Error('500'));
      await switchTo(store, OPEN);

      expect(isFresh(openKey)).toBe(false);
    });

    it('is recorded for filtered lists under their filter query', async () => {
      const queryData = { payload: [{ attribute_key: 'status' }] };
      ConversationApi.filter.mockResolvedValueOnce({
        data: { payload: [conv(30)], meta: {} },
      });
      await store.dispatch('fetchFilteredConversations', {
        queryData,
        page: 1,
      });

      expect(isFresh(getConversationListKey({ queryData }))).toBe(true);
      expect(isFresh(getConversationListKey({ queryData: {} }))).toBe(false);
    });

    it('identifies a list by the filters deciding its rows, not by page or sort', () => {
      expect(getConversationListKey({ ...OPEN, page: 1, sortBy: 'a' })).toBe(
        getConversationListKey({ ...OPEN, page: 4, sortBy: 'b' })
      );
      expect(getConversationListKey({ ...OPEN, inboxId: 2 })).not.toBe(openKey);
      expect(getConversationListKey({ ...OPEN, labels: ['vip'] })).not.toBe(
        openKey
      );
      expect(getConversationListKey(WAITING)).not.toBe(
        getConversationListKey({ ...WAITING, conversationType: undefined })
      );
    });
  });

  describe('sidebar counts', () => {
    const INBOX_1 = { ...OPEN, inboxId: 1 };
    const INBOX_2 = { ...OPEN, inboxId: 2 };
    const countsEntry = (id, overrides = {}) => ({
      id,
      status: 'open',
      inbox_id: 1,
      unread_count: 1,
      labels: [],
      ...overrides,
    });
    const sidebar = () =>
      Object.fromEntries(
        store.state.conversations.sidebarCountsData.map(entry => [
          entry.id,
          entry.status,
        ])
      );
    const totalUnread = () => store.getters.getTotalUnreadCount;

    beforeEach(async () => {
      ConversationApi.get.mockResolvedValueOnce(
        listResponse([conv(21, { inbox_id: 2, unread_count: 5 })])
      );
      await switchTo(store, INBOX_2);
      ConversationApi.get.mockResolvedValueOnce(
        listResponse([conv(1, { unread_count: 3 })])
      );
      await switchTo(store, INBOX_1);
      store.commit(types.UPDATE_CONVERSATIONS_FOR_COUNTS, [
        countsEntry(1, { unread_count: 3 }),
        countsEntry(21, { inbox_id: 2, unread_count: 5 }),
      ]);
      expect(totalUnread()).toBe(8);
    });

    it('keeps an entry the API dropped while its row is on screen', () => {
      store.commit(types.UPDATE_CONVERSATIONS_FOR_COUNTS, [countsEntry(99)]);

      expect(sidebar()).toEqual({ 99: 'open', 1: 'open' });
      expect(totalUnread()).toBe(4);
    });

    it('drops an entry whose row is only cached for another list', () => {
      store.commit(types.UPDATE_CONVERSATIONS_FOR_COUNTS, [countsEntry(99)]);

      expect(sidebar()[21]).toBeUndefined();
    });

    it('keeps an entry whose cached row came again in real time', () => {
      store.dispatch(
        'updateConversation',
        conv(21, { inbox_id: 2, unread_count: 6 })
      );
      store.commit(types.UPDATE_CONVERSATIONS_FOR_COUNTS, [countsEntry(99)]);

      expect(sidebar()).toEqual({ 99: 'open', 1: 'open', 21: 'open' });
      expect(totalUnread()).toBe(10);
    });

    it('prefers the live row over the API entry, but not a cached row', () => {
      store.commit(types.UPDATE_CONVERSATIONS_FOR_COUNTS, [
        countsEntry(1, { status: 'stand_by' }),
        countsEntry(21, { inbox_id: 2, status: 'stand_by' }),
      ]);

      expect(sidebar()).toEqual({ 1: 'open', 21: 'stand_by' });
    });

    it('drops cached rows from the sidebar once their list is replaced', async () => {
      ConversationApi.get.mockResolvedValueOnce(listResponse([]));
      await switchTo(store, INBOX_2);
      store.commit(types.UPDATE_CONVERSATIONS_FOR_COUNTS, [countsEntry(99)]);

      expect(sidebar()).toEqual({ 99: 'open' });
    });
  });

  describe('sidebar count fallback', () => {
    beforeEach(async () => {
      ConversationApi.get.mockResolvedValueOnce(
        listResponse([conv(21, { inbox_id: 2, unread_count: 5 })])
      );
      await switchTo(store, { ...OPEN, inboxId: 2 });
      ConversationApi.get.mockResolvedValueOnce(
        listResponse([conv(1, { unread_count: 3 })])
      );
      await switchTo(store, { ...OPEN, inboxId: 1 });
    });

    it('counts the stored rows without the rows cached for other lists while sidebar counts are empty', () => {
      expect(store.state.conversations.sidebarCountsData).toEqual([]);
      expect(store.getters.getTotalUnreadCount).toBe(3);
      expect(store.getters.getSidebarAllCount).toBe(1);
      expect(ids(store.getters.getConversationsForInboxTabs())).toEqual([1]);
    });

    it('counts a cached row again once it came in real time', () => {
      store.dispatch(
        'updateConversation',
        conv(21, { inbox_id: 2, unread_count: 6 })
      );

      expect(store.getters.getSidebarAllCount).toBe(2);
      expect(ids(store.getters.getConversationsForInboxTabs())).toEqual([
        1, 21,
      ]);
    });
  });

  describe('lists that cannot be matched on the client', () => {
    it('replace the whole store, so cached rows of other tabs never leak in', async () => {
      ConversationApi.get.mockResolvedValueOnce(listResponse([conv(1)]));
      await switchTo(store, OPEN);
      ConversationApi.get.mockResolvedValueOnce(
        listResponse([conv(11, { status: 'resolved' })])
      );
      await switchTo(store, ARCHIVE);

      ConversationApi.get.mockResolvedValueOnce(listResponse([]));
      await switchTo(store, PARTICIPATING);

      expect(store.state.conversations.allConversations).toEqual([]);
    });

    it('filtered lists replace the whole store as before', async () => {
      ConversationApi.get.mockResolvedValueOnce(listResponse([conv(1)]));
      await switchTo(store, OPEN);
      store.dispatch('conversationPage/reset');
      ConversationApi.filter.mockResolvedValueOnce({
        data: { payload: [conv(30, { status: 'snoozed' })], meta: {} },
      });
      await store.dispatch('fetchFilteredConversations', {
        queryData: {},
        page: 1,
      });

      expect(ids(store.state.conversations.allConversations)).toEqual([30]);
    });
  });

  describe('reconnect', () => {
    beforeEach(async () => {
      ConversationApi.get.mockResolvedValueOnce(
        listResponse([conv(11, { status: 'resolved' })])
      );
      await switchTo(store, ARCHIVE);
      ConversationApi.get.mockResolvedValueOnce(listResponse([conv(1)]));
      await switchTo(store, OPEN);
    });

    it('prunes the rows cached for other lists, they may have missed updates', () => {
      store.dispatch('pruneConversationsToCurrentList');
      expect(ids(store.state.conversations.allConversations)).toEqual([1]);
    });

    it('keeps the store untouched while a folder is open', () => {
      store.commit('customViews/setActive', { id: 3 });
      store.dispatch('pruneConversationsToCurrentList');
      expect(ids(store.state.conversations.allConversations)).toEqual([1, 11]);
    });

    it('merges the delta sync without touching the paging state', async () => {
      store.dispatch('updateChatListFilters', {
        page: null,
        updatedWithin: 30,
      });
      ConversationApi.get.mockResolvedValueOnce(listResponse([]));
      await store.dispatch('fetchAllConversations', { retry: true });

      expect(
        store.getters['conversationPage/getCurrentPageFilter']('unassigned')
      ).toBe(1);
      expect(
        store.getters['conversationPage/getHasEndReached']('unassigned')
      ).toBeFalsy();
      expect(openRows(store)).toEqual([1]);
    });
  });
});

describe('#SET_ALL_CONVERSATION first page replace', () => {
  const baseState = allConversations => ({
    allConversations,
    cachedConversationIds: new Set(),
    selectedChatId: null,
    sidebarCountsData: [],
  });
  const isOpen = c => c.status === 'open';

  it('keeps the selected conversation and its loaded messages', () => {
    const selected = conv(1, {
      messages: [{ id: 9 }],
      dataFetched: true,
      allMessagesLoaded: true,
    });
    const state = { ...baseState([selected, conv(2)]), selectedChatId: 1 };
    mutations[types.SET_ALL_CONVERSATION](state, {
      conversations: [conv(1, { messages: [] }), conv(3)],
      replace: true,
      replaceScope: isOpen,
    });
    const [first] = state.allConversations;
    expect(ids(state.allConversations)).toEqual([1, 3]);
    expect(first.messages).toEqual([{ id: 9 }]);
    expect(first.dataFetched).toBe(true);
  });

  it('keeps the selected conversation when it is not on the fresh page', () => {
    const state = { ...baseState([conv(1), conv(2)]), selectedChatId: 1 };
    mutations[types.SET_ALL_CONVERSATION](state, {
      conversations: [conv(3)],
      replace: true,
    });
    expect(ids(state.allConversations)).toEqual([3, 1]);
  });

  it('stops caching other lists once they hold too many rows', () => {
    const cached = Array.from(
      { length: MAX_CACHED_CONVERSATIONS + 1 },
      (_, i) => conv(100 + i, { status: 'resolved' })
    );
    const state = baseState(cached);
    mutations[types.SET_ALL_CONVERSATION](state, {
      conversations: [conv(1)],
      replace: true,
      replaceScope: isOpen,
    });
    expect(ids(state.allConversations)).toEqual([1]);
  });

  it('merges later pages without dropping cached rows', () => {
    const state = baseState([conv(1), conv(11, { status: 'resolved' })]);
    mutations[types.SET_ALL_CONVERSATION](state, {
      conversations: [conv(2)],
      replace: false,
    });
    expect(ids(state.allConversations)).toEqual([1, 11, 2]);
  });
});

describe('#getConversationListScope', () => {
  it('matches the rows the list getters show for each tab', () => {
    const mine = conv(1, { meta: { assignee: { id: ME } } });
    const standBy = conv(2, {
      status: 'stand_by',
      meta: { assignee: { id: ME } },
    });
    const unassigned = conv(3);
    const resolved = conv(4, { status: 'resolved' });
    const all = [mine, standBy, unassigned, resolved];
    const match = filters =>
      ids(all.filter(getConversationListScope(filters, ME)));

    expect(match(OPEN)).toEqual([3]);
    expect(match(ARCHIVE)).toEqual([4]);
    expect(match(WAITING)).toEqual([2]);
    expect(
      match({ assigneeType: 'me', status: 'open', conversationType: 'mine' })
    ).toEqual([1, 2]);
  });

  it('respects inbox, team and label filters', () => {
    const scope = getConversationListScope(
      { ...OPEN, inboxId: '2', teamId: '5', labels: ['vip'] },
      ME
    );
    expect(
      scope(
        conv(1, { inbox_id: 2, labels: ['vip'], meta: { team: { id: 5 } } })
      )
    ).toBe(true);
    expect(scope(conv(2, { labels: ['vip'], meta: { team: { id: 5 } } }))).toBe(
      false
    );
  });

  it('gives up on lists the client cannot match', () => {
    expect(getConversationListScope(PARTICIPATING, ME)).toBeUndefined();
    expect(
      getConversationListScope({ ...OPEN, conversationType: 'mention' }, ME)
    ).toBeUndefined();
    expect(canMatchConversationListLocally('unattended')).toBe(true);
    expect(canMatchConversationListLocally(undefined)).toBe(true);
    expect(canMatchConversationListLocally('participating')).toBe(false);
  });
});

describe('#buildConversationList paging', () => {
  it('does not move the page or end markers for a request without a page', () => {
    const context = { commit: vi.fn(), dispatch: vi.fn() };
    buildConversationList(
      context,
      { page: null },
      { payload: [], meta: {} },
      'unassigned'
    );
    const dispatched = context.dispatch.mock.calls.map(([name]) => name);
    expect(dispatched).toContain('conversationPage/clearLoadError');
    expect(dispatched).not.toContain('conversationPage/setCurrentPage');
    expect(dispatched).not.toContain('conversationPage/setEndReached');
  });
});
