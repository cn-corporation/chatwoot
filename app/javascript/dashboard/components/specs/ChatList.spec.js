import { createStore } from 'vuex';
import { shallowMount, flushPromises } from '@vue/test-utils';
import ConversationApi from 'dashboard/api/inbox/conversation';
import conversations from 'dashboard/store/modules/conversations';
import conversationPage from 'dashboard/store/modules/conversationPage';
import types from 'dashboard/store/mutation-types';
import ChatList from '../ChatList.vue';
import ChatListHeader from '../ChatListHeader.vue';
import ChatTypeTabs from '../widgets/ChatTypeTabs.vue';
import IntersectionObserver from '../IntersectionObserver.vue';
import Spinner from 'dashboard/components-next/spinner/Spinner.vue';

vi.mock('dashboard/api/inbox/conversation', () => ({
  default: { get: vi.fn(), filter: vi.fn() },
}));

vi.mock('vue-router', () => ({
  useRoute: () => ({ params: {}, name: 'home' }),
  useRouter: () => ({ push: () => {} }),
}));

vi.mock('dashboard/composables/useUISettings', () => ({
  useUISettings: () => ({
    uiSettings: {
      value: {
        conversations_filter_by: {
          status: 'open',
          order_by: 'last_activity_at_desc',
        },
      },
    },
  }),
}));

vi.mock('dashboard/composables/chatlist/useChatListKeyboardEvents', () => ({
  useChatListKeyboardEvents: () => {},
}));

vi.mock('shared/composables/useFilter', () => ({
  useFilter: () => ({
    initializeStatusAndAssigneeFilterToModal: () => null,
    initializeInboxTeamAndLabelFilterToModal: () => [],
  }),
}));

vi.mock('dashboard/composables/chatlist/useBulkActions', async () => {
  const { ref } = await import('vue');
  return {
    MAX_BULK_MESSAGE_SELECTIONS: 20,
    useBulkActions: () => ({
      selectedConversations: ref([]),
      selectedInboxes: ref([]),
      isBulkMessageMode: ref(false),
      canSelectMore: ref(true),
      selectConversation: () => {},
      deSelectConversation: () => {},
      selectAllConversations: () => {},
      resetBulkActions: () => {},
      isConversationSelected: () => false,
      toggleBulkMessageMode: () => {},
      onAssignAgent: () => {},
      onAssignLabels: () => {},
      onAssignTeamsForBulk: () => {},
      onUpdateConversations: () => {},
    }),
  };
});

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

const DynamicScrollerStub = {
  name: 'DynamicScroller',
  props: { items: { type: Array, default: () => [] } },
  methods: {
    scrollToItem() {},
  },
  template: `<div class="scroller">
    <div v-for="(item, index) in items" :key="item.id" class="row">
      <slot :item="item" :index="index" :active="true" />
    </div>
    <slot name="after" />
  </div>`,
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
          listLoadingStatus: true,
          chatStatusFilter: 'open',
          chatSortFilter: 'last_activity_at_desc',
          currentInbox: null,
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
        getters: { getStats: () => ({}) },
        actions: { get: () => {}, set: () => {} },
      },
      conversationLabels: {
        namespaced: true,
        actions: { setBulkConversationLabels: () => {} },
      },
      contacts: {
        namespaced: true,
        mutations: { [types.SET_CONTACTS]: () => {} },
      },
      customViews: {
        namespaced: true,
        getters: {
          getConversationCustomViews: () => [],
          getActiveConversationFolder: () => null,
        },
        actions: { setActiveConversationFolder: () => {} },
      },
      agents: { namespaced: true, getters: { getAgents: () => [] } },
      teams: {
        namespaced: true,
        getters: {
          getTeams: () => [],
          getMyTeams: () => [],
          getTeam: () => () => ({}),
        },
      },
      inboxes: {
        namespaced: true,
        getters: { getInboxes: () => [], getInbox: () => () => ({}) },
      },
      campaigns: { namespaced: true, getters: { getAllCampaigns: () => [] } },
      labels: { namespaced: true, getters: { getLabels: () => [] } },
      attributes: {
        namespaced: true,
        getters: { getAttributesByModel: () => () => [] },
      },
      tasks: { namespaced: true, actions: { fetchPending: () => {} } },
    },
    getters: {
      getCurrentUser: () => ({
        id: ME,
        name: 'Agent',
        role: 'administrator',
        accounts: [
          { id: 1, role: 'administrator', permissions: ['administrator'] },
        ],
      }),
      getCurrentAccountId: () => 1,
    },
  });

const mountChatList = (store, props = {}) =>
  shallowMount(ChatList, {
    props,
    global: {
      plugins: [store],
      stubs: {
        DynamicScroller: DynamicScrollerStub,
        DynamicScrollerItem: { template: '<div><slot /></div>' },
        ConversationItem: {
          props: ['source'],
          template: '<span class="conversation">{{ source.id }}</span>',
        },
      },
    },
  });

const shownIds = wrapper =>
  wrapper.findAll('.conversation').map(row => Number(row.text()));

const requests = () =>
  ConversationApi.get.mock.calls.map(([params]) => ({
    assigneeType: params.assigneeType,
    page: params.page,
    conversationType: params.conversationType,
  }));

const switchTab = (wrapper, tab) =>
  wrapper.findComponent(ChatTypeTabs).vm.$emit('chatTabChange', tab);

describe('ChatList paging and tab switching', () => {
  let store;
  let wrapper;

  beforeEach(() => {
    ConversationApi.get.mockReset();
    store = buildStore();
  });

  afterEach(() => {
    wrapper?.unmount();
  });

  it('shows a previously visited tab at once and then its fresh first page', async () => {
    ConversationApi.get
      .mockResolvedValueOnce(listResponse([conv(1), conv(2)]))
      .mockResolvedValueOnce(
        listResponse([
          conv(11, { status: 'resolved' }),
          conv(12, { status: 'resolved' }),
        ])
      );
    wrapper = mountChatList(store);
    await flushPromises();
    expect(shownIds(wrapper)).toEqual([2, 1]);

    switchTab(wrapper, 'resolved');
    await flushPromises();
    expect(shownIds(wrapper)).toEqual([12, 11]);

    const refresh = deferred();
    ConversationApi.get.mockReturnValueOnce(refresh.promise);
    switchTab(wrapper, 'unassigned');
    await wrapper.vm.$nextTick();
    expect(shownIds(wrapper)).toEqual([2, 1]);

    refresh.resolve(listResponse([conv(2, { last_activity_at: 40 }), conv(3)]));
    await flushPromises();
    expect(shownIds(wrapper)).toEqual([2, 3]);
    expect(requests()).toEqual([
      { assigneeType: 'unassigned', page: 1, conversationType: undefined },
      { assigneeType: 'resolved', page: 1, conversationType: undefined },
      { assigneeType: 'unassigned', page: 1, conversationType: undefined },
    ]);
  });

  it('switches tabs while a page is still loading and ignores the late response', async () => {
    ConversationApi.get.mockResolvedValueOnce(listResponse([conv(1)]));
    wrapper = mountChatList(store);
    await flushPromises();

    const archive = deferred();
    const open = deferred();
    ConversationApi.get
      .mockReturnValueOnce(archive.promise)
      .mockReturnValueOnce(open.promise);
    switchTab(wrapper, 'resolved');
    switchTab(wrapper, 'unassigned');
    await wrapper.vm.$nextTick();
    expect(requests().map(r => r.assigneeType)).toEqual([
      'unassigned',
      'resolved',
      'unassigned',
    ]);
    expect(shownIds(wrapper)).toEqual([1]);

    open.resolve(listResponse([conv(1), conv(4)]));
    await flushPromises();
    archive.resolve(listResponse([conv(11, { status: 'resolved' })]));
    await flushPromises();

    expect(shownIds(wrapper)).toEqual([4, 1]);
    expect(store.getters.getChatListLoadingStatus).toBe(false);
  });

  it('observes the scroll container with a one-viewport bottom margin', async () => {
    ConversationApi.get.mockResolvedValueOnce(listResponse([conv(1)]));
    wrapper = mountChatList(store);
    await flushPromises();

    const observer = wrapper.findComponent(IntersectionObserver);
    expect(observer.props('options')).toEqual({
      root: wrapper.find('.scroller').element,
      rootMargin: '0px 0px 100% 0px',
    });
  });

  it('requests one next page at a time however often the observer fires', async () => {
    ConversationApi.get.mockResolvedValueOnce(listResponse([conv(1)]));
    wrapper = mountChatList(store);
    await flushPromises();

    const nextPage = deferred();
    ConversationApi.get.mockReturnValueOnce(nextPage.promise);
    const observer = wrapper.findComponent(IntersectionObserver);
    observer.vm.$emit('observed');
    observer.vm.$emit('observed');
    observer.vm.$emit('observed');
    expect(requests().map(r => r.page)).toEqual([1, 2]);

    nextPage.resolve(listResponse([]));
    await flushPromises();
    expect(wrapper.findComponent(IntersectionObserver).exists()).toBe(false);
  });

  it('pages forward on the Mine view instead of reloading the first page', async () => {
    const mine = { meta: { sender: {}, assignee: { id: ME } } };
    ConversationApi.get
      .mockResolvedValueOnce(listResponse([conv(1, mine)]))
      .mockResolvedValueOnce(listResponse([conv(2, mine)]))
      .mockResolvedValueOnce(listResponse([]));
    wrapper = mountChatList(store, { conversationType: 'mine' });
    await flushPromises();

    wrapper.findComponent(IntersectionObserver).vm.$emit('observed');
    await flushPromises();
    wrapper.findComponent(IntersectionObserver).vm.$emit('observed');
    await flushPromises();

    expect(requests()).toEqual([
      { assigneeType: 'me', page: 1, conversationType: 'mine' },
      { assigneeType: 'me', page: 2, conversationType: 'mine' },
      { assigneeType: 'me', page: 3, conversationType: 'mine' },
    ]);
    expect(shownIds(wrapper)).toEqual([2, 1]);
    expect(wrapper.findComponent(IntersectionObserver).exists()).toBe(false);
  });

  it('shows no rows of other lists on the participating view before its first page', async () => {
    ConversationApi.get.mockResolvedValueOnce(listResponse([conv(1)]));
    wrapper = mountChatList(store);
    await flushPromises();

    const participating = deferred();
    ConversationApi.get.mockReturnValueOnce(participating.promise);
    await wrapper.setProps({ conversationType: 'participating' });
    expect(shownIds(wrapper)).toEqual([]);

    participating.resolve(listResponse([conv(5)]));
    await flushPromises();
    expect(shownIds(wrapper)).toEqual([5]);
  });
});

describe('ChatList cached rows of a revisited list', () => {
  const NOW = new Date('2026-12-03T10:00:00Z').getTime();
  let store;
  let wrapper;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    ConversationApi.get.mockReset();
    store = buildStore();
  });

  afterEach(() => {
    wrapper?.unmount();
    vi.useRealTimers();
  });

  const visitOpenThenArchive = async () => {
    ConversationApi.get
      .mockResolvedValueOnce(listResponse([conv(1), conv(2)]))
      .mockResolvedValueOnce(listResponse([conv(11, { status: 'resolved' })]));
    wrapper = mountChatList(store);
    await flushPromises();
    switchTab(wrapper, 'resolved');
    await flushPromises();
    expect(shownIds(wrapper)).toEqual([11]);
  };

  const reopenOpenTab = async () => {
    const refresh = deferred();
    ConversationApi.get.mockReturnValueOnce(refresh.promise);
    switchTab(wrapper, 'unassigned');
    await wrapper.vm.$nextTick();
    return refresh;
  };

  it('shows them while the list was refreshed less than 120 s ago', async () => {
    await visitOpenThenArchive();
    vi.setSystemTime(NOW + 119 * 1000);

    const refresh = await reopenOpenTab();
    expect(shownIds(wrapper)).toEqual([2, 1]);

    refresh.resolve(listResponse([conv(2), conv(3)]));
    await flushPromises();
    expect(shownIds(wrapper)).toEqual([3, 2]);
  });

  it('hides them after 120 s until the first page arrives', async () => {
    await visitOpenThenArchive();
    vi.setSystemTime(NOW + 120 * 1000);

    const refresh = await reopenOpenTab();
    expect(shownIds(wrapper)).toEqual([]);
    expect(wrapper.findComponent(Spinner).exists()).toBe(true);

    refresh.resolve(listResponse([conv(2), conv(3)]));
    await flushPromises();
    expect(shownIds(wrapper)).toEqual([3, 2]);
  });

  it('keeps the rows of the list on screen when it reloads, however old they are', async () => {
    ConversationApi.get.mockResolvedValueOnce(listResponse([conv(1), conv(2)]));
    wrapper = mountChatList(store);
    await flushPromises();
    vi.setSystemTime(NOW + 10 * 60 * 1000);

    ConversationApi.get.mockReturnValueOnce(deferred().promise);
    wrapper
      .findComponent(ChatListHeader)
      .vm.$emit('basicFilterChange', 'created_at_desc', 'sort');
    await wrapper.vm.$nextTick();

    expect(ConversationApi.get).toHaveBeenLastCalledWith(
      expect.objectContaining({ page: 1, sortBy: 'created_at_desc' })
    );
    expect(shownIds(wrapper)).toEqual([2, 1]);
  });

  it('keeps the rows confirmed in this visit next to the retry state when a reload fails', async () => {
    ConversationApi.get.mockResolvedValueOnce(listResponse([conv(1), conv(2)]));
    wrapper = mountChatList(store);
    await flushPromises();

    const reload = deferred();
    ConversationApi.get.mockReturnValueOnce(reload.promise);
    wrapper
      .findComponent(ChatListHeader)
      .vm.$emit('basicFilterChange', 'created_at_desc', 'sort');
    reload.reject(new Error('500'));
    await flushPromises();

    expect(shownIds(wrapper)).toEqual([2, 1]);
    expect(wrapper.text()).toContain('Could not load more conversations');
  });

  it('shows only the selected chat and the retry state when the first page of a revisited list fails', async () => {
    await visitOpenThenArchive();
    store.commit(types.SET_CURRENT_CHAT_WINDOW, { id: 2 });

    const refresh = await reopenOpenTab();
    expect(shownIds(wrapper)).toEqual([2, 1]);

    refresh.reject(new Error('500'));
    await flushPromises();
    expect(shownIds(wrapper)).toEqual([2]);
    expect(wrapper.text()).toContain('Could not load more conversations');
  });
});

describe('ChatList idle preload of the top rows (spec B3)', () => {
  let store;
  let wrapper;
  let queued;

  /**
   * Builds the store with instant switch on or off, and the attachment
   * markers its list carry-over reads, and records the queueIdlePreload
   * dispatches instead of running them.
   */
  const buildPreloadStore = instantSwitch => {
    const built = buildStore();
    built.state.conversations.attachmentsLoaded = {};
    built.commit(types.SET_INSTANT_SWITCH, instantSwitch);
    const { dispatch } = built;
    built.dispatch = (type, payload) => {
      if (type === 'queueIdlePreload') {
        queued.push(payload);
        return Promise.resolve();
      }
      return dispatch(type, payload);
    };
    return built;
  };

  beforeEach(() => {
    ConversationApi.get.mockReset();
    queued = [];
  });

  afterEach(() => {
    wrapper?.unmount();
  });

  it('flag on: a confirmed first page queues its top unread rows', async () => {
    store = buildPreloadStore(true);
    const page = deferred();
    ConversationApi.get.mockReturnValueOnce(page.promise);
    wrapper = mountChatList(store);
    await flushPromises();

    expect(queued).toEqual([]);

    page.resolve(
      listResponse([
        conv(1, { unread_count: 2 }),
        conv(2, { unread_count: 0 }),
        conv(3, { unread_count: 1 }),
      ])
    );
    await flushPromises();

    expect(shownIds(wrapper)).toEqual([3, 2, 1]);
    expect(queued).toEqual([[3, 1]]);
  });

  it('flag on: rows shown from the cache are not queued before a page confirms them', async () => {
    store = buildPreloadStore(true);
    ConversationApi.get
      .mockResolvedValueOnce(
        listResponse([
          conv(1, { unread_count: 1 }),
          conv(2, { unread_count: 1 }),
        ])
      )
      .mockResolvedValueOnce(listResponse([conv(11, { status: 'resolved' })]));
    wrapper = mountChatList(store);
    await flushPromises();
    switchTab(wrapper, 'resolved');
    await flushPromises();

    expect(queued).toEqual([[2, 1]]);

    const refresh = deferred();
    ConversationApi.get.mockReturnValueOnce(refresh.promise);
    switchTab(wrapper, 'unassigned');
    await flushPromises();

    expect(shownIds(wrapper)).toEqual([2, 1]);
    expect(queued).toEqual([[2, 1]]);

    refresh.resolve(
      listResponse([conv(2, { unread_count: 1 }), conv(3, { unread_count: 1 })])
    );
    await flushPromises();

    expect(queued).toEqual([
      [2, 1],
      [3, 2],
    ]);
  });

  it('flag off: a confirmed first page queues nothing', async () => {
    store = buildPreloadStore(false);
    ConversationApi.get.mockResolvedValueOnce(
      listResponse([conv(1, { unread_count: 2 }), conv(3, { unread_count: 1 })])
    );
    wrapper = mountChatList(store);
    await flushPromises();

    expect(shownIds(wrapper)).toEqual([3, 1]);
    expect(queued).toEqual([]);
  });
});
