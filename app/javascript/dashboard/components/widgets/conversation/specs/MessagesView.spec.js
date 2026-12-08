import { reactive, nextTick } from 'vue';
import { createStore } from 'vuex';
import { shallowMount, flushPromises } from '@vue/test-utils';
import MessagesView from '../MessagesView.vue';
import MessageList from 'next/message/MessageList.vue';
import ChatwootExtraAPI from 'dashboard/api/chatwootExtra';
import tasksModule from 'dashboard/store/modules/tasks';
import types from 'dashboard/store/mutation-types';
import { mutations } from 'dashboard/store/modules/conversations';
import { nextReconcileSeq } from 'dashboard/store/modules/conversations/threadCache';

const ai = vi.hoisted(() => ({
  fetchIntegrationsIfRequired: null,
  fetchLabelSuggestions: null,
}));

vi.mock('dashboard/composables/useConfig', () => ({
  useConfig: () => ({ isEnterprise: true }),
}));

vi.mock('dashboard/composables/useKeyboardEvents', () => ({
  useKeyboardEvents: () => {},
}));

vi.mock('dashboard/composables/useAI', () => ({
  useAI: () => ({
    isAIIntegrationEnabled: false,
    isLabelSuggestionFeatureEnabled: true,
    fetchIntegrationsIfRequired: ai.fetchIntegrationsIfRequired,
    fetchLabelSuggestions: ai.fetchLabelSuggestions,
  }),
}));

vi.mock('dashboard/composables/useSourceChannelColors', () => ({
  useSourceChannelColors: () => ({
    getSourceBgColor: () => {},
    getInboxBackgroundStyle: () => ({}),
  }),
}));

vi.mock('dashboard/composables/useAISuggestions', async () => {
  const { ref } = await import('vue');
  return {
    findMessageAwaitingReply: () => null,
    isCustomerSpamming: () => false,
    isSuggestionFor: () => false,
    suggestionFiles: () => [],
    useAISuggestions: () => ({
      aiSuggestion: ref(null),
      isLoadingSuggestion: ref(false),
      suggestionError: ref(null),
      hasCheckedSuggestion: ref(false),
      isAISuggestionsEnabled: ref(false),
      isAISuggestionsForced: ref(false),
      isAISuggestionsActive: ref(false),
      isReplyLocked: ref(false),
      suggestionDeadline: ref(0),
      setAISuggestionsEnabled: () => {},
      waitForSuggestion: () => {},
      refreshSuggestionPolicy: async () => false,
      refreshSuggestionForMessage: () => {},
      clearSuggestion: () => {},
      rememberUsedSuggestion: () => {},
      reportUsedSuggestion: () => {},
      rejectSuggestion: () => {},
      getSuggestionRating: () => null,
      rateSuggestion: () => {},
      getSuggestionComment: () => null,
      commentOnSuggestion: async () => false,
      getSuggestionNeedingComment: () => null,
      acceptedSuggestionAttributes: () => ({}),
      reportSentMessage: () => {},
    }),
  };
});

vi.mock('dashboard/api/chatwootExtra', () => ({
  default: { getTasks: vi.fn() },
}));

const mountedWrappers = [];

const PAINT_APIS = [
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'requestIdleCallback',
  'cancelIdleCallback',
];

/**
 * Replaces rAF and rIC with queues that run only when `paint()` is called.
 */
const stubPaint = () => {
  let lastId = 0;
  const frames = new Map();
  const idles = new Map();
  const enqueue = queue => callback => {
    lastId += 1;
    queue.set(lastId, callback);
    return lastId;
  };
  const drain = queue => {
    const callbacks = [...queue.values()];
    queue.clear();
    callbacks.forEach(callback => callback());
  };
  window.requestAnimationFrame = vi.fn(enqueue(frames));
  window.cancelAnimationFrame = vi.fn(id => frames.delete(id));
  window.requestIdleCallback = vi.fn(enqueue(idles));
  window.cancelIdleCallback = vi.fn(id => idles.delete(id));
  return {
    paint: () => {
      drain(frames);
      drain(idles);
    },
  };
};

const deferred = () => {
  let resolve;
  const promise = new Promise(res => {
    resolve = res;
  });
  return { promise, resolve };
};

const chatFor = (id, messages = []) => ({
  id,
  inbox_id: 1,
  status: 'open',
  can_reply: true,
  dataFetched: true,
  unread_count: 0,
  agent_last_seen_at: 0,
  labels: [],
  messages,
});

const messageFor = (id, conversationId) => ({
  id,
  conversation_id: conversationId,
  content: `message ${id}`,
  message_type: 0,
  created_at: 1764842400,
  content_attributes: {},
  attachments: [],
});

/**
 * Mounts MessagesView with a stubbed MessageList, spy actions and the real tasks module.
 * `tasks` is the tasks store's `uncompletedByConversation`. `state.allMessagesLoaded`
 * backs the `getAllMessagesLoaded` getter, `state.linkedMessages` the linked messages
 * of every conversation and `state.instantSwitch` the flag.
 */
const mountMessagesView = ({
  instantSwitch = false,
  chat = chatFor(1),
  tasks = {},
  route = { query: {} },
  linkedMessages = [],
} = {}) => {
  const state = reactive({
    chat,
    allMessagesLoaded: true,
    linkedMessages,
    instantSwitch,
  });
  const actions = {
    fetchAllAttachments: vi.fn(),
    fetchAllAttachmentsIfMissing: vi.fn(),
    fetchPreviousMessages: vi.fn(async () => true),
    markMessagesRead: vi.fn(),
    fetchLinkedSourceChannels: vi.fn(),
    fetchLinkedConversationMessages: vi.fn(async () => []),
    clearLinkedMessages: vi.fn(),
  };
  ai.fetchIntegrationsIfRequired = vi.fn(async () => {});
  ai.fetchLabelSuggestions = vi.fn(async () => []);
  ChatwootExtraAPI.getTasks.mockResolvedValue([]);

  const store = createStore({
    getters: {
      getSelectedChat: () => state.chat,
      getCurrentUserID: () => 1,
      getAllMessagesLoaded: () => state.allMessagesLoaded,
      getCurrentAccountId: () => 1,
      getChatListFilters: () => ({}),
      getAppliedConversationFiltersV2: () => [],
      isInstantSwitchEnabled: () => state.instantSwitch,
      'inboxes/getInbox': () => () => ({ id: 1, channel_type: 'Channel::Api' }),
      'inboxes/getInstagramInboxByInstagramId': () => () => null,
      'conversationTypingStatus/getUserList': () => () => [],
      'linkedSourceChannels/getLinkedChannels': () => () => [],
      'linkedSourceChannels/getLinkedMessages': () => () =>
        state.linkedMessages,
    },
    actions: {
      fetchAllAttachments: actions.fetchAllAttachments,
      fetchAllAttachmentsIfMissing: actions.fetchAllAttachmentsIfMissing,
      fetchPreviousMessages: actions.fetchPreviousMessages,
      markMessagesRead: actions.markMessagesRead,
    },
    modules: {
      linkedSourceChannels: {
        namespaced: true,
        actions: {
          fetchLinkedSourceChannels: actions.fetchLinkedSourceChannels,
          fetchLinkedConversationMessages:
            actions.fetchLinkedConversationMessages,
          clearLinkedMessages: actions.clearLinkedMessages,
        },
      },
      tasks: {
        ...tasksModule,
        state: () => ({
          uncompletedByConversation: tasks,
          fetchSeq: 0,
          uiFlags: { isFetching: false },
        }),
      },
    },
  });

  const wrapper = shallowMount(MessagesView, {
    global: { plugins: [store], mocks: { $route: route } },
  });
  mountedWrappers.push(wrapper);

  const scroll = { height: 0, top: 0 };
  const panelElement = wrapper.find('.conversation-panel').element;
  Object.defineProperty(panelElement, 'scrollHeight', {
    configurable: true,
    get: () => scroll.height,
  });
  Object.defineProperty(panelElement, 'scrollTop', {
    configurable: true,
    get: () => scroll.top,
    set: value => {
      scroll.top = value;
    },
  });

  return {
    wrapper,
    store,
    state,
    actions,
    scroll,
    messageList: () => wrapper.findComponent(MessageList),
    switchTo: async nextChat => {
      state.chat = nextChat;
      await nextTick();
    },
  };
};

const payloadsOf = action => action.mock.calls.map(([, payload]) => payload);

const TASK_ON_LOADED_MESSAGE = {
  taskId: 't1',
  messageId: 205,
  operatorName: 'Ann',
  text: 'call back',
  createdAt: '2026-12-04T10:00:00Z',
};
const TASK_WITHOUT_MESSAGE = {
  taskId: 't2',
  messageId: null,
  operatorName: 'Ann',
  text: 'refund',
  createdAt: '2026-12-04T10:05:00Z',
};
const TASKS = { 2: [TASK_ON_LOADED_MESSAGE, TASK_WITHOUT_MESSAGE] };
const API_TASKS = [
  {
    id: 't1',
    messageId: 205,
    operatorName: 'Ann',
    message: 'call back',
    createdAt: '2026-12-04T10:00:00Z',
    completed: false,
  },
  {
    id: 't2',
    messageId: null,
    operatorName: 'Ann',
    message: 'refund',
    createdAt: '2026-12-04T10:05:00Z',
    completed: false,
  },
];
const chatWithTaskMessage = () => chatFor(2, [messageFor(205, 2)]);

describe('MessagesView', () => {
  let screen;
  let originalPaintApis;

  beforeEach(() => {
    originalPaintApis = PAINT_APIS.map(name => [name, window[name]]);
    screen = stubPaint();
  });

  afterEach(() => {
    mountedWrappers
      .splice(0)
      .filter(wrapper => wrapper.exists())
      .forEach(wrapper => wrapper.unmount());
    originalPaintApis.forEach(([name, original]) => {
      window[name] = original;
    });
  });

  describe('B4: switch burst', () => {
    it('flag off: a switch dispatches fetchAllAttachments, linkedSourceChannels/fetchLinkedSourceChannels and calls getTasks synchronously', async () => {
      const { actions, switchTo } = mountMessagesView({ instantSwitch: false });

      await switchTo(chatFor(2));

      expect(payloadsOf(actions.fetchAllAttachments)).toEqual([1, 2]);
      expect(payloadsOf(actions.fetchLinkedSourceChannels)).toEqual([
        { conversationId: 1, cached: false },
        { conversationId: 2, cached: false },
      ]);
      expect(ChatwootExtraAPI.getTasks.mock.calls).toEqual([[1], [2]]);
      expect(ai.fetchIntegrationsIfRequired).toHaveBeenCalledTimes(2);
      expect(actions.fetchAllAttachmentsIfMissing).not.toHaveBeenCalled();
      expect(window.requestAnimationFrame).not.toHaveBeenCalled();
    });

    it('flag on: a switch starts none of R3, R4, R9 or R17 before paint', async () => {
      const { actions, switchTo } = mountMessagesView({ instantSwitch: true });

      await switchTo(chatFor(2));
      await flushPromises();

      expect(actions.fetchAllAttachments).not.toHaveBeenCalled();
      expect(actions.fetchAllAttachmentsIfMissing).not.toHaveBeenCalled();
      expect(actions.fetchLinkedSourceChannels).not.toHaveBeenCalled();
      expect(ChatwootExtraAPI.getTasks).not.toHaveBeenCalled();
      expect(ai.fetchIntegrationsIfRequired).not.toHaveBeenCalled();
      expect(ai.fetchLabelSuggestions).not.toHaveBeenCalled();
    });

    it('flag on: after paint it dispatches fetchAllAttachmentsIfMissing(2) and linkedSourceChannels/fetchLinkedSourceChannels({ conversationId: 2, cached: true }), and calls getTasks(2) once', async () => {
      const { actions, switchTo } = mountMessagesView({ instantSwitch: true });
      await switchTo(chatFor(2));

      screen.paint();
      await flushPromises();
      screen.paint();
      await flushPromises();

      expect(payloadsOf(actions.fetchAllAttachmentsIfMissing)).toEqual([2]);
      expect(payloadsOf(actions.fetchLinkedSourceChannels)).toEqual([
        { conversationId: 2, cached: true },
      ]);
      expect(ChatwootExtraAPI.getTasks.mock.calls).toEqual([[2]]);
      expect(ai.fetchLabelSuggestions.mock.calls).toEqual([
        [{ conversationId: 2 }],
      ]);
      expect(actions.fetchAllAttachments).not.toHaveBeenCalled();
    });

    it('flag on: A → B → C before paint runs the deferred work for C only', async () => {
      const { actions, switchTo } = mountMessagesView({ instantSwitch: true });
      await switchTo(chatFor(2));
      await switchTo(chatFor(3));
      expect(window.cancelAnimationFrame).toHaveBeenCalledTimes(2);

      screen.paint();
      await flushPromises();

      expect(payloadsOf(actions.fetchAllAttachmentsIfMissing)).toEqual([3]);
      expect(payloadsOf(actions.fetchLinkedSourceChannels)).toEqual([
        { conversationId: 3, cached: true },
      ]);
      expect(ChatwootExtraAPI.getTasks.mock.calls).toEqual([[3]]);
      expect(ai.fetchLabelSuggestions.mock.calls).toEqual([
        [{ conversationId: 3 }],
      ]);
    });

    it('flag on: mounting defers the same work until after paint', async () => {
      const { actions } = mountMessagesView({
        instantSwitch: true,
        chat: chatFor(2),
      });
      await flushPromises();
      expect(actions.fetchAllAttachmentsIfMissing).not.toHaveBeenCalled();
      expect(ChatwootExtraAPI.getTasks).not.toHaveBeenCalled();

      screen.paint();
      await flushPromises();

      expect(payloadsOf(actions.fetchAllAttachmentsIfMissing)).toEqual([2]);
      expect(payloadsOf(actions.fetchLinkedSourceChannels)).toEqual([
        { conversationId: 2, cached: true },
      ]);
      expect(ChatwootExtraAPI.getTasks.mock.calls).toEqual([[2]]);
      expect(ai.fetchLabelSuggestions.mock.calls).toEqual([
        [{ conversationId: 2 }],
      ]);
    });

    it('flag on: deferred work skips a chat that is no longer selected', async () => {
      const { actions, state } = mountMessagesView({ instantSwitch: true });

      state.chat = chatFor(2);
      screen.paint();
      await flushPromises();

      expect(actions.fetchAllAttachmentsIfMissing).not.toHaveBeenCalled();
      expect(ChatwootExtraAPI.getTasks).not.toHaveBeenCalled();
    });

    it('flag on: unmounting before paint runs no deferred work', async () => {
      const { actions, switchTo, wrapper } = mountMessagesView({
        instantSwitch: true,
      });
      await switchTo(chatFor(2));

      wrapper.unmount();
      screen.paint();
      await flushPromises();

      expect(actions.fetchAllAttachmentsIfMissing).not.toHaveBeenCalled();
      expect(actions.fetchLinkedSourceChannels).not.toHaveBeenCalled();
      expect(ChatwootExtraAPI.getTasks).not.toHaveBeenCalled();
      expect(ai.fetchLabelSuggestions).not.toHaveBeenCalled();
    });

    it("flag on: a switch hides the previous chat's label suggestions before paint", async () => {
      const { wrapper, switchTo } = mountMessagesView({ instantSwitch: true });
      ai.fetchLabelSuggestions.mockResolvedValue(['billing']);
      screen.paint();
      await flushPromises();
      expect(wrapper.vm.labelSuggestions).toEqual(['billing']);

      await switchTo(chatFor(2));

      expect(wrapper.vm.labelSuggestions).toEqual([]);
      expect(ai.fetchLabelSuggestions).toHaveBeenCalledTimes(1);
    });
  });

  describe('B5: task pinning in the first frame', () => {
    it('flag on: the first render pins a task matched only by messageId', async () => {
      const { messageList, switchTo } = mountMessagesView({
        instantSwitch: true,
        tasks: TASKS,
      });

      await switchTo(chatWithTaskMessage());

      expect(messageList().props('uncompletedTaskMessageIds').has(205)).toBe(
        true
      );
      expect(ChatwootExtraAPI.getTasks).not.toHaveBeenCalled();
    });

    it('flag on: the first render shows a pending bubble for a task whose message is not loaded', async () => {
      const { messageList, switchTo } = mountMessagesView({
        instantSwitch: true,
        tasks: TASKS,
      });

      await switchTo(chatWithTaskMessage());

      expect(
        messageList()
          .props('pendingTaskMessages')
          .find(message => message.id === 'pending-task-t2')
      ).toMatchObject({
        content: 'refund',
        private: true,
        sender: { name: 'Ann', type: 'User' },
      });
      expect(ChatwootExtraAPI.getTasks).not.toHaveBeenCalled();
    });

    it('flag on: a messageId-only task whose message is loaded adds no pending bubble', async () => {
      const { messageList, switchTo } = mountMessagesView({
        instantSwitch: true,
        tasks: TASKS,
      });

      await switchTo(chatWithTaskMessage());
      expect(
        messageList()
          .props('pendingTaskMessages')
          .map(message => message.id)
      ).toEqual(['pending-task-t2']);

      ChatwootExtraAPI.getTasks.mockResolvedValue(API_TASKS);
      screen.paint();
      await flushPromises();
      expect(
        messageList()
          .props('pendingTaskMessages')
          .map(message => message.id)
      ).toEqual(['pending-task-t2']);
    });

    it('flag on: mounting on a chat pins its store tasks before paint', async () => {
      const { messageList } = mountMessagesView({
        instantSwitch: true,
        chat: chatWithTaskMessage(),
        tasks: TASKS,
      });
      await nextTick();

      expect(messageList().props('uncompletedTaskMessageIds').has(205)).toBe(
        true
      );
      expect(ChatwootExtraAPI.getTasks).not.toHaveBeenCalled();
    });

    it('flag off: the messageId-only task is pinned only after getTasks resolves', async () => {
      const tasksRequest = deferred();
      const { messageList, switchTo } = mountMessagesView({
        instantSwitch: false,
        tasks: TASKS,
      });
      ChatwootExtraAPI.getTasks.mockReturnValue(tasksRequest.promise);

      await switchTo(chatWithTaskMessage());
      expect(messageList().props('uncompletedTaskMessageIds').has(205)).toBe(
        false
      );
      expect(messageList().props('pendingTaskMessages')).toEqual([]);

      tasksRequest.resolve(API_TASKS);
      await flushPromises();

      expect(messageList().props('uncompletedTaskMessageIds').has(205)).toBe(
        true
      );
      expect(
        messageList()
          .props('pendingTaskMessages')
          .map(message => message.id)
      ).toEqual([205, 'pending-task-t2']);
    });

    it('flag on: a getTasks response for a chat that is no longer selected is dropped', async () => {
      const tasksRequest = deferred();
      const { messageList, switchTo } = mountMessagesView({
        instantSwitch: true,
        tasks: TASKS,
      });
      await switchTo(chatWithTaskMessage());
      ChatwootExtraAPI.getTasks.mockReturnValue(tasksRequest.promise);
      screen.paint();
      await flushPromises();

      await switchTo(chatFor(3));
      tasksRequest.resolve(API_TASKS);
      await flushPromises();

      expect(messageList().props('pendingTaskMessages')).toEqual([]);
      expect(messageList().props('uncompletedTaskMessageIds').size).toBe(0);
    });

    it('flag off: a late getTasks response replaces the tasks of the newly selected chat', async () => {
      const tasksRequest = deferred();
      const { messageList, switchTo } = mountMessagesView({
        instantSwitch: false,
        tasks: TASKS,
      });
      ChatwootExtraAPI.getTasks.mockReturnValueOnce(tasksRequest.promise);
      await switchTo(chatWithTaskMessage());

      await switchTo(chatFor(3));
      await flushPromises();
      tasksRequest.resolve(API_TASKS);
      await flushPromises();

      expect(
        messageList()
          .props('pendingTaskMessages')
          .map(message => message.id)
      ).toEqual([205, 'pending-task-t2']);
    });
  });

  describe('B2: reconcile keeps the view in place', () => {
    const chatWithMessage = () => chatFor(2, [messageFor(1, 2)]);

    it('flag on: a reconcile while pinned scrolls to the bottom', async () => {
      const { state, scroll } = mountMessagesView({
        instantSwitch: true,
        chat: chatWithMessage(),
      });
      await flushPromises();
      scroll.height = 800;
      scroll.top = 0;

      state.chat.windowReconciledAt = 1000;
      await flushPromises();

      expect(scroll.top).toBe(800);
    });

    it('flag on: a reconcile while scrolled up leaves scrollTop', async () => {
      const { wrapper, state, scroll } = mountMessagesView({
        instantSwitch: true,
        chat: chatWithMessage(),
      });
      await flushPromises();
      scroll.height = 800;
      scroll.top = 100;
      wrapper.vm.hasUserScrolled = true;

      state.chat.windowReconciledAt = 1000;
      await flushPromises();

      expect(scroll.top).toBe(100);
    });

    it('flag on: a reconcile does not scroll away from a deep-linked message', async () => {
      const { state, scroll } = mountMessagesView({
        instantSwitch: true,
        chat: chatWithMessage(),
        route: { query: { messageId: '1' } },
      });
      await flushPromises();
      scroll.height = 800;
      scroll.top = 100;

      state.chat.windowReconciledAt = 1000;
      await flushPromises();

      expect(scroll.top).toBe(100);
    });

    it('flag off: a reconcile timestamp does not scroll', async () => {
      const { state, scroll } = mountMessagesView({
        instantSwitch: false,
        chat: chatWithMessage(),
      });
      await flushPromises();
      scroll.height = 800;
      scroll.top = 100;

      state.chat.windowReconciledAt = 1000;
      await flushPromises();

      expect(scroll.top).toBe(100);
    });

    it('first-unread-id is unchanged after a reconcile appends newer messages', async () => {
      const sentAt = (id, createdAt) => ({
        ...messageFor(id, 2),
        created_at: createdAt,
      });
      const thread = [
        sentAt(1, 100),
        sentAt(2, 101),
        sentAt(3, 200),
        sentAt(4, 201),
      ];
      const { state, messageList } = mountMessagesView({
        instantSwitch: true,
        chat: {
          ...chatFor(2, thread),
          agent_last_seen_at: 150,
          windowEpoch: 1,
        },
      });
      await nextTick();
      expect(messageList().props('firstUnreadId')).toBe(3);

      mutations[types.RECONCILE_THREAD](
        {
          allConversations: [state.chat],
          selectedChatId: 2,
          instantSwitch: true,
          attachments: {},
          attachmentsLoaded: {},
        },
        {
          id: 2,
          page: [...thread, sentAt(5, 300), sentAt(6, 301)],
          epoch: 1,
          reconciledAt: 1000,
          seq: nextReconcileSeq(),
          requestedAt: 0,
        }
      );
      await nextTick();

      expect(state.chat.messages.map(m => m.id)).toEqual([1, 2, 3, 4, 5, 6]);
      expect(state.chat.agent_last_seen_at).toBe(150);
      expect(messageList().props('firstUnreadId')).toBe(3);
    });
  });

  describe('R17: label suggestions of the selected chat only', () => {
    it('flag on: a label-suggestion response for a chat that is no longer selected is dropped', async () => {
      const suggestions = deferred();
      const { wrapper, switchTo } = mountMessagesView({ instantSwitch: true });
      ai.fetchLabelSuggestions.mockReturnValueOnce(suggestions.promise);
      screen.paint();
      await flushPromises();
      expect(ai.fetchLabelSuggestions).toHaveBeenCalledWith({
        conversationId: 1,
      });

      await switchTo(chatFor(2));
      suggestions.resolve(['billing']);
      await flushPromises();

      expect(wrapper.vm.labelSuggestions).toEqual([]);
    });

    it('flag on: a label-suggestion response for the selected chat is shown', async () => {
      const { wrapper } = mountMessagesView({ instantSwitch: true });
      ai.fetchLabelSuggestions.mockResolvedValueOnce(['billing']);

      screen.paint();
      await flushPromises();

      expect(wrapper.vm.labelSuggestions).toEqual(['billing']);
    });

    it('flag off: a late label-suggestion response replaces the suggestions of the newly selected chat', async () => {
      const suggestions = deferred();
      const { wrapper, switchTo } = mountMessagesView({ instantSwitch: false });
      ai.fetchLabelSuggestions.mockReturnValueOnce(suggestions.promise);
      await flushPromises();
      expect(ai.fetchLabelSuggestions).toHaveBeenCalledWith({
        conversationId: 1,
      });

      await switchTo(chatFor(2));
      await flushPromises();
      suggestions.resolve(['billing']);
      await flushPromises();

      expect(wrapper.vm.labelSuggestions).toEqual(['billing']);
    });
  });

  describe('older messages of a window', () => {
    const OLDER_MESSAGE_LOADS = [
      ['a scroll to the top', wrapper => wrapper.vm.fetchPreviousMessages(0)],
      [
        'the linked-loading check',
        wrapper => wrapper.vm.triggerCurrentConversationLoad(),
      ],
    ];

    const resend = id => ({ ...messageFor(id, 2), status: 'progress' });

    /**
     * Mounts chat 2 with `messages` and more history to load, runs `load` and
     * returns the payloads of fetchPreviousMessages. Like the store, the action
     * leaves no more history to load once it has run.
     */
    const loadOlderMessages = async ({ instantSwitch, messages }, load) => {
      const { wrapper, state, actions } = mountMessagesView({
        instantSwitch,
        chat: chatFor(2, messages),
      });
      state.allMessagesLoaded = false;
      actions.fetchPreviousMessages.mockImplementation(async () => {
        state.allMessagesLoaded = true;
        return true;
      });
      await load(wrapper);
      await flushPromises();
      return payloadsOf(actions.fetchPreviousMessages);
    };

    it.each(OLDER_MESSAGE_LOADS)(
      'flag on: older messages are requested before the oldest confirmed id when a resend is first (%s)',
      async (_, load) => {
        const payloads = await loadOlderMessages(
          {
            instantSwitch: true,
            messages: [resend(5), messageFor(10, 2), messageFor(11, 2)],
          },
          load
        );

        expect(payloads).toEqual([{ conversationId: 2, before: 10 }]);
      }
    );

    it.each(OLDER_MESSAGE_LOADS)(
      'flag on: older messages are requested before the oldest confirmed id when the first message is not the lowest id (%s)',
      async (_, load) => {
        const payloads = await loadOlderMessages(
          {
            instantSwitch: true,
            messages: [messageFor(11, 2), messageFor(10, 2), messageFor(12, 2)],
          },
          load
        );

        expect(payloads).toEqual([{ conversationId: 2, before: 10 }]);
      }
    );

    it.each(OLDER_MESSAGE_LOADS)(
      'flag on: no older-messages request when the window has no confirmed message (%s)',
      async (_, load) => {
        const payloads = await loadOlderMessages(
          {
            instantSwitch: true,
            messages: [resend('5d1b5a5e-4c1f-4a4e-9a51-0c4b2f9b6f10')],
          },
          load
        );

        expect(payloads).toEqual([]);
      }
    );

    it.each(OLDER_MESSAGE_LOADS)(
      'flag off: before is messages[0].id (today) (%s)',
      async (_, load) => {
        const payloads = await loadOlderMessages(
          {
            instantSwitch: false,
            messages: [resend(5), messageFor(10, 2), messageFor(11, 2)],
          },
          load
        );

        expect(payloads).toEqual([{ conversationId: 2, before: 5 }]);
      }
    );
  });

  describe('C2: render cap', () => {
    const range = (from, to) =>
      Array.from({ length: to - from + 1 }, (_, index) => from + index);

    /**
     * `count` messages of chat `chatId` from id `firstId` on, each created
     * at 1000 + id.
     */
    const threadOf = (count, { chatId = 2, firstId = 1 } = {}) =>
      range(firstId, firstId + count - 1).map(id => ({
        ...messageFor(id, chatId),
        created_at: 1000 + id,
      }));

    /**
     * Chat `id` with `count` messages, all read unless `agent_last_seen_at`
     * is overridden.
     */
    const longChat = (count = 100, { id = 2, firstId = 1, ...attrs } = {}) => ({
      ...chatFor(id, threadOf(count, { chatId: id, firstId })),
      agent_last_seen_at: 100000,
      ...attrs,
    });

    const linkedSeparator = {
      id: 'separator-1',
      message_type: 'separator',
      content: 'Linked contact',
      isLinkedConversationSeparator: true,
      created_at: 0,
    };
    const linkedMessage = { ...messageFor(9001, 7), created_at: 99999 };

    const renderedIds = messageList =>
      messageList()
        .props('messages')
        .map(message => message.id);

    const scrollPanel = (wrapper, scroll) => {
      scroll.top = 0;
      wrapper
        .find('.conversation-panel')
        .element.dispatchEvent(new Event('scroll'));
    };

    /**
     * Mounts a chat whose older history is not loaded yet; like the store,
     * a previous-page request leaves nothing more to load.
     */
    const mountWithOlderHistory = options => {
      const view = mountMessagesView({ instantSwitch: true, ...options });
      view.state.allMessagesLoaded = false;
      view.actions.fetchPreviousMessages.mockImplementation(async () => {
        view.state.allMessagesLoaded = true;
        return true;
      });
      return view;
    };

    afterEach(() => {
      vi.useRealTimers();
    });

    it('flag on: a 100-message window renders the newest 40 in the first frame', async () => {
      const { messageList, switchTo } = mountMessagesView({
        instantSwitch: true,
      });

      await switchTo(longChat());

      expect(messageList().props('messages')).toHaveLength(40);
      expect(renderedIds(messageList)).toEqual(range(61, 100));
    });

    it('flag on: mounting on a 100-message window renders the newest 40 in its first render', () => {
      const { messageList } = mountMessagesView({
        instantSwitch: true,
        chat: longChat(),
      });

      expect(renderedIds(messageList)).toEqual(range(61, 100));
    });

    it('renders from the first unread message when more than 40 are unread', async () => {
      const { messageList, switchTo } = mountMessagesView({
        instantSwitch: true,
      });

      await switchTo(longChat(100, { agent_last_seen_at: 1030 }));

      expect(messageList().props('firstUnreadId')).toBe(31);
      expect(messageList().props('messages')).toHaveLength(70);
      expect(renderedIds(messageList)).toEqual(range(31, 100));
    });

    it('renders an older chunk of 40 in idle time and keeps the scroll offset', async () => {
      const { wrapper, messageList, switchTo, scroll } = mountMessagesView({
        instantSwitch: true,
      });
      await switchTo(longChat());
      await flushPromises();
      Object.defineProperty(scroll, 'height', {
        get: () => (messageList().props('messages').length > 40 ? 1800 : 1000),
      });
      scroll.top = 950;
      wrapper.vm.hasUserScrolled = true;

      screen.paint();
      await flushPromises();

      expect(renderedIds(messageList)).toEqual(range(21, 100));
      expect(scroll.top).toBe(1750);

      screen.paint();
      await flushPromises();

      expect(renderedIds(messageList)).toEqual(range(1, 100));
      expect(scroll.top).toBe(1750);
    });

    it('older-page and linked loading wait until everything is rendered', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { wrapper, actions, messageList } = mountWithOlderHistory({
        chat: longChat(),
      });
      await flushPromises();
      vi.advanceTimersByTime(1000);
      await wrapper.vm.fetchPreviousMessages(0);
      await flushPromises();

      expect(actions.fetchPreviousMessages).not.toHaveBeenCalled();

      screen.paint();
      await flushPromises();
      vi.advanceTimersByTime(1000);
      await flushPromises();

      expect(renderedIds(messageList)).toEqual(range(21, 100));
      expect(actions.fetchPreviousMessages).not.toHaveBeenCalled();

      screen.paint();
      await flushPromises();
      vi.advanceTimersByTime(1000);
      await flushPromises();

      expect(renderedIds(messageList)).toEqual(range(1, 100));
      expect(payloadsOf(actions.fetchPreviousMessages)).toEqual([
        { conversationId: 2, before: 1 },
      ]);

      const framesRequested = window.requestAnimationFrame.mock.calls.length;
      screen.paint();
      await flushPromises();

      expect(window.requestAnimationFrame).toHaveBeenCalledTimes(
        framesRequested
      );
    });

    it('scrolling to the top with unrendered messages renders the next chunk and sends no fetchPreviousMessages until all loaded messages are rendered', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { wrapper, actions, messageList, scroll } = mountWithOlderHistory({
        chat: longChat(120),
      });
      await flushPromises();
      vi.advanceTimersByTime(1000);
      expect(renderedIds(messageList)).toEqual(range(81, 120));

      scrollPanel(wrapper, scroll);
      await flushPromises();

      expect(renderedIds(messageList)).toEqual(range(41, 120));
      expect(actions.fetchPreviousMessages).not.toHaveBeenCalled();

      scrollPanel(wrapper, scroll);

      expect(actions.fetchPreviousMessages).not.toHaveBeenCalled();

      await flushPromises();

      expect(renderedIds(messageList)).toEqual(range(1, 120));
      expect(payloadsOf(actions.fetchPreviousMessages)).toEqual([
        { conversationId: 2, before: 1 },
      ]);

      const framesRequested = window.requestAnimationFrame.mock.calls.length;
      screen.paint();
      await flushPromises();
      vi.advanceTimersByTime(1000);
      await flushPromises();

      expect(renderedIds(messageList)).toEqual(range(1, 120));
      expect(actions.fetchPreviousMessages).toHaveBeenCalledTimes(1);
      expect(window.requestAnimationFrame).toHaveBeenCalledTimes(
        framesRequested
      );
    });

    it('a scroll away from the top renders no chunk', async () => {
      const { wrapper, messageList, scroll } = mountMessagesView({
        instantSwitch: true,
        chat: longChat(),
      });
      await flushPromises();

      scroll.top = 600;
      wrapper
        .find('.conversation-panel')
        .element.dispatchEvent(new Event('scroll'));
      await flushPromises();

      expect(renderedIds(messageList)).toEqual(range(61, 100));
    });

    it('a pending message renders while older messages wait', () => {
      const chat = longChat();
      const pendingId = '5d1b5a5e-4c1f-4a4e-9a51-0c4b2f9b6f10';
      chat.messages.push({ ...messageFor(pendingId, 2), status: 'progress' });

      const { messageList } = mountMessagesView({ instantSwitch: true, chat });

      expect(renderedIds(messageList)).toEqual([...range(61, 100), pendingId]);
    });

    it('a chunk rendered by a scroll replaces the pending idle chunk', async () => {
      const { wrapper, messageList, scroll } = mountMessagesView({
        instantSwitch: true,
        chat: longChat(200),
      });
      await flushPromises();

      scrollPanel(wrapper, scroll);
      await flushPromises();
      expect(renderedIds(messageList)).toEqual(range(121, 200));

      screen.paint();
      await flushPromises();

      expect(renderedIds(messageList)).toEqual(range(81, 200));
    });

    it('a messageId deep link renders everything', async () => {
      const { messageList, switchTo } = mountMessagesView({
        instantSwitch: true,
        route: { query: { messageId: '20' } },
      });

      await switchTo(longChat());

      expect(renderedIds(messageList)).toEqual(range(1, 100));
    });

    it('a window replaced by reconcile while capped renders all of its messages', async () => {
      const { state, messageList, switchTo } = mountMessagesView({
        instantSwitch: true,
      });
      await switchTo(longChat(100, { windowEpoch: 1 }));
      expect(renderedIds(messageList)).toEqual(range(61, 100));

      mutations[types.RECONCILE_THREAD](
        {
          allConversations: [state.chat],
          selectedChatId: 2,
          instantSwitch: true,
          attachments: {},
          attachmentsLoaded: {},
        },
        {
          id: 2,
          page: threadOf(20, { firstId: 111 }),
          epoch: 2,
          reconciledAt: 1000,
          seq: nextReconcileSeq(),
          requestedAt: 0,
        }
      );
      await nextTick();

      expect(state.chat.messages.map(m => m.id)).toEqual(range(111, 130));
      expect(renderedIds(messageList)).toEqual(range(111, 130));

      screen.paint();
      await flushPromises();

      expect(renderedIds(messageList)).toEqual(range(111, 130));
    });

    it('flag on: the cap counts window messages only, never linked messages', async () => {
      const { messageList } = mountMessagesView({
        instantSwitch: true,
        chat: longChat(100, { agent_last_seen_at: 1030 }),
        linkedMessages: [linkedSeparator, linkedMessage],
      });

      expect(renderedIds(messageList)).toEqual(range(31, 100));

      screen.paint();
      await flushPromises();

      expect(renderedIds(messageList)).toEqual([
        'separator-1',
        9001,
        ...range(1, 100),
      ]);
    });

    it('flag on: a task pinned to the bottom renders in the first frame when its message is older than the newest 40', () => {
      const chat = longChat();
      chat.messages[4] = {
        ...chat.messages[4],
        content_attributes: { task_id: 't1' },
      };
      const { messageList } = mountMessagesView({
        instantSwitch: true,
        chat,
        tasks: { 2: [{ ...TASK_ON_LOADED_MESSAGE, messageId: 5 }] },
      });

      expect(renderedIds(messageList)).toEqual([5, ...range(61, 100)]);
      expect(messageList().props('uncompletedTaskMessageIds').has(5)).toBe(
        true
      );
    });

    it("flag on: a switch before paint drops the previous chat's pending chunk", async () => {
      const { messageList, switchTo } = mountMessagesView({
        instantSwitch: true,
      });
      await switchTo(longChat());

      await switchTo(longChat(100, { id: 3, firstId: 201 }));
      expect(renderedIds(messageList)).toEqual(range(261, 300));

      screen.paint();
      await flushPromises();

      expect(renderedIds(messageList)).toEqual(range(221, 300));
    });

    it('flag on: unmounting cancels the pending chunk', async () => {
      const { wrapper, switchTo } = mountMessagesView({ instantSwitch: true });
      await switchTo(longChat());

      wrapper.unmount();

      expect(() => screen.paint()).not.toThrow();
    });

    it('flag off: renders every loaded message', async () => {
      const { wrapper, messageList, switchTo } = mountMessagesView({
        instantSwitch: false,
        chat: longChat(100, { id: 3, firstId: 201 }),
      });
      expect(renderedIds(messageList)).toEqual(range(201, 300));

      await switchTo(longChat());

      expect(messageList().props('messages')).toHaveLength(100);
      expect(messageList().props('messages')).toBe(wrapper.vm.getMessages);
      expect(window.requestAnimationFrame).not.toHaveBeenCalled();
    });

    it('flag off: linked messages and the bot-system filter reach MessageList as before', () => {
      const chat = chatFor(2, threadOf(5));
      chat.messages[1] = {
        ...chat.messages[1],
        content_attributes: { bot_system_message: true },
      };
      chat.messages[3] = {
        ...chat.messages[3],
        content_attributes: {
          bot_system_message: true,
          bot_break_message: true,
        },
      };
      const { wrapper, messageList } = mountMessagesView({
        instantSwitch: false,
        chat,
        linkedMessages: [linkedSeparator, linkedMessage],
      });

      expect(renderedIds(messageList)).toEqual([
        'separator-1',
        9001,
        1,
        3,
        4,
        5,
      ]);
      expect(messageList().props('messages')).toBe(wrapper.vm.getMessages);
    });

    it('flag off: turning the flag off while older messages wait renders every message at once', async () => {
      const { wrapper, state, messageList } = mountMessagesView({
        instantSwitch: true,
        chat: longChat(),
      });
      expect(renderedIds(messageList)).toEqual(range(61, 100));

      state.instantSwitch = false;
      await nextTick();

      expect(messageList().props('messages')).toBe(wrapper.vm.getMessages);
      expect(renderedIds(messageList)).toEqual(range(1, 100));
    });

    it('flag off: a scroll to the top of a long window requests older messages at once', async () => {
      const { wrapper, actions, scroll } = mountWithOlderHistory({
        instantSwitch: false,
        chat: longChat(),
      });
      await flushPromises();

      scrollPanel(wrapper, scroll);
      await flushPromises();

      expect(payloadsOf(actions.fetchPreviousMessages)).toEqual([
        { conversationId: 2, before: 1 },
      ]);
    });

    it('flag off: the linked-loading check requests older messages before any paint', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { actions } = mountWithOlderHistory({
        instantSwitch: false,
        chat: longChat(),
      });
      await flushPromises();

      vi.advanceTimersByTime(1000);
      await flushPromises();

      expect(payloadsOf(actions.fetchPreviousMessages)).toEqual([
        { conversationId: 2, before: 1 },
      ]);
    });
  });

  describe('B1: an older page that fails, as with a 409 while retention is active', () => {
    const FLAGS = [
      ['flag on', true],
      ['flag off', false],
    ];

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    const settle = async () => {
      vi.advanceTimersByTime(1000);
      await flushPromises();
    };

    const advance = async ms => {
      vi.advanceTimersByTime(ms);
      await flushPromises();
    };

    /**
     * Expects no new older-page request 100 ms before `delay` has passed,
     * and exactly one once it has.
     */
    const expectRequestAfter = async (actions, delay) => {
      const calls = actions.fetchPreviousMessages.mock.calls.length;
      await advance(delay - 100);
      expect(actions.fetchPreviousMessages).toHaveBeenCalledTimes(calls);
      await advance(100);
      expect(actions.fetchPreviousMessages).toHaveBeenCalledTimes(calls + 1);
    };

    /**
     * Mounts chat 2 with one message, more history to load and no scrollbar.
     * Like the store after a 409, every older-page request resolves false and
     * changes nothing. From the sixth request on it never settles, so a
     * request loop stops there instead of hanging the test.
     */
    const mountWithFailingOlderPages = instantSwitch => {
      const view = mountMessagesView({
        instantSwitch,
        chat: chatFor(2, [messageFor(12, 2)]),
      });
      view.state.allMessagesLoaded = false;
      view.actions.fetchPreviousMessages.mockImplementation(async () =>
        view.actions.fetchPreviousMessages.mock.calls.length > 5
          ? new Promise(() => {})
          : false
      );
      return view;
    };

    it.each(FLAGS)(
      '%s: a failed older page is not requested again at once, and the spinner goes away',
      async (_, instantSwitch) => {
        const { wrapper, actions } = mountWithFailingOlderPages(instantSwitch);
        await settle();

        expect(payloadsOf(actions.fetchPreviousMessages)).toEqual([
          { conversationId: 2, before: 12 },
        ]);

        wrapper.vm.checkAndTriggerLinkedLoading();
        await settle();

        expect(actions.fetchPreviousMessages).toHaveBeenCalledTimes(1);
        expect(wrapper.vm.isLoadingPrevious).toBe(false);
        expect(wrapper.vm.shouldShowSpinner).toBe(false);
      }
    );

    it.each(FLAGS)(
      '%s: a scroll to the top retries a failed older page, once',
      async (_, instantSwitch) => {
        const { wrapper, actions } = mountWithFailingOlderPages(instantSwitch);
        await settle();

        await wrapper.vm.fetchPreviousMessages(0);
        await settle();

        expect(payloadsOf(actions.fetchPreviousMessages)).toEqual([
          { conversationId: 2, before: 12 },
          { conversationId: 2, before: 12 },
        ]);
        expect(wrapper.vm.shouldShowSpinner).toBe(false);
      }
    );

    it.each(FLAGS)(
      '%s: once a scroll loads the failed page, older pages load on their own again',
      async (_, instantSwitch) => {
        const { wrapper, state, actions } =
          mountWithFailingOlderPages(instantSwitch);
        await settle();
        actions.fetchPreviousMessages
          .mockImplementationOnce(async () => {
            state.chat.messages.unshift(messageFor(11, 2));
            return true;
          })
          .mockImplementationOnce(async () => {
            state.allMessagesLoaded = true;
            return true;
          });

        await wrapper.vm.fetchPreviousMessages(0);
        await settle();

        expect(payloadsOf(actions.fetchPreviousMessages)).toEqual([
          { conversationId: 2, before: 12 },
          { conversationId: 2, before: 12 },
          { conversationId: 2, before: 11 },
        ]);
      }
    );

    it.each(FLAGS)(
      '%s: reopening the conversation retries a failed older page',
      async (_, instantSwitch) => {
        const { actions, switchTo } = mountWithFailingOlderPages(instantSwitch);
        await settle();

        await switchTo(chatFor(3));
        await settle();
        await switchTo(chatFor(2, [messageFor(12, 2)]));
        await settle();

        expect(payloadsOf(actions.fetchPreviousMessages)).toEqual([
          { conversationId: 2, before: 12 },
          { conversationId: 2, before: 12 },
        ]);
      }
    );

    it.each(FLAGS)(
      '%s: a failed older page of a conversation left meanwhile does not stop those of the selected one (pin)',
      async (_, instantSwitch) => {
        const request = deferred();
        const { state, actions, switchTo } = mountMessagesView({
          instantSwitch,
          chat: chatFor(2, [messageFor(12, 2)]),
        });
        state.allMessagesLoaded = false;
        actions.fetchPreviousMessages
          .mockReturnValueOnce(request.promise)
          .mockImplementationOnce(async () => {
            state.allMessagesLoaded = true;
            return true;
          });
        await settle();

        await switchTo(chatFor(3, [messageFor(30, 3)]));
        await settle();
        request.resolve(false);
        await flushPromises();

        expect(payloadsOf(actions.fetchPreviousMessages)).toEqual([
          { conversationId: 2, before: 12 },
          { conversationId: 3, before: 30 },
        ]);
      }
    );

    it.each(FLAGS)(
      '%s: a failed older page of a conversation left meanwhile does not lengthen the retry delay of the selected one',
      async (_, instantSwitch) => {
        const request = deferred();
        const { state, actions, switchTo } = mountMessagesView({
          instantSwitch,
          chat: chatFor(2, [messageFor(12, 2)]),
        });
        state.allMessagesLoaded = false;
        actions.fetchPreviousMessages.mockImplementation(async () => false);
        actions.fetchPreviousMessages.mockReturnValueOnce(request.promise);
        await settle();

        await switchTo(chatFor(3, [messageFor(30, 3)]));
        await settle();
        request.resolve(false);
        await flushPromises();

        expect(payloadsOf(actions.fetchPreviousMessages)).toEqual([
          { conversationId: 2, before: 12 },
          { conversationId: 3, before: 30 },
        ]);
        await expectRequestAfter(actions, 5000);
      }
    );

    it.each(FLAGS)(
      '%s: a failed older page is retried once 5 s later, and each further failure doubles the delay up to 60 s',
      async (_, instantSwitch) => {
        const { wrapper, actions } = mountWithFailingOlderPages(instantSwitch);
        actions.fetchPreviousMessages.mockImplementation(async () => false);
        await settle();
        expect(actions.fetchPreviousMessages).toHaveBeenCalledTimes(1);

        await expectRequestAfter(actions, 5000);
        await expectRequestAfter(actions, 10000);
        await expectRequestAfter(actions, 20000);
        await expectRequestAfter(actions, 40000);
        await expectRequestAfter(actions, 60000);
        await expectRequestAfter(actions, 60000);

        expect(payloadsOf(actions.fetchPreviousMessages)).toEqual(
          Array(7).fill({ conversationId: 2, before: 12 })
        );
        expect(wrapper.vm.shouldShowSpinner).toBe(false);
      }
    );

    it.each(FLAGS)(
      '%s: a switch cancels the pending retry and resets its delay',
      async (_, instantSwitch) => {
        const { actions, switchTo } = mountWithFailingOlderPages(instantSwitch);
        actions.fetchPreviousMessages.mockImplementation(async () => false);
        await settle();
        await expectRequestAfter(actions, 5000);

        await switchTo(chatFor(3));
        await settle();

        expect(vi.getTimerCount()).toBe(0);
        await advance(60000);
        expect(actions.fetchPreviousMessages).toHaveBeenCalledTimes(2);

        await switchTo(chatFor(2, [messageFor(12, 2)]));
        await settle();

        expect(actions.fetchPreviousMessages).toHaveBeenCalledTimes(3);
        await expectRequestAfter(actions, 5000);
      }
    );

    it.each(FLAGS)(
      '%s: unmounting cancels the pending retry',
      async (_, instantSwitch) => {
        const { wrapper, actions } = mountWithFailingOlderPages(instantSwitch);
        await settle();
        expect(vi.getTimerCount()).toBe(1);

        wrapper.unmount();

        expect(vi.getTimerCount()).toBe(0);
        await advance(60000);
        expect(actions.fetchPreviousMessages).toHaveBeenCalledTimes(1);
      }
    );

    it.each(FLAGS)(
      '%s: a loaded older page resets the retry delay',
      async (_, instantSwitch) => {
        const { wrapper, state, actions } =
          mountWithFailingOlderPages(instantSwitch);
        actions.fetchPreviousMessages.mockImplementation(async () => false);
        await settle();
        await expectRequestAfter(actions, 5000);
        actions.fetchPreviousMessages.mockImplementationOnce(async () => {
          state.chat.messages.unshift(messageFor(11, 2));
          return true;
        });

        await wrapper.vm.fetchPreviousMessages(0);
        await flushPromises();

        expect(payloadsOf(actions.fetchPreviousMessages).slice(2)).toEqual([
          { conversationId: 2, before: 12 },
          { conversationId: 2, before: 11 },
        ]);
        await expectRequestAfter(actions, 5000);
      }
    );

    it.each(FLAGS)(
      '%s: a loaded older page still loads the next one on its own (pin)',
      async (_, instantSwitch) => {
        const { state, actions } = mountMessagesView({
          instantSwitch,
          chat: chatFor(2, [messageFor(12, 2)]),
        });
        state.allMessagesLoaded = false;
        actions.fetchPreviousMessages
          .mockImplementationOnce(async () => {
            state.chat.messages.unshift(messageFor(11, 2));
            return true;
          })
          .mockImplementationOnce(async () => {
            state.allMessagesLoaded = true;
            return true;
          });
        await settle();

        expect(payloadsOf(actions.fetchPreviousMessages)).toEqual([
          { conversationId: 2, before: 12 },
          { conversationId: 2, before: 11 },
        ]);
      }
    );
  });
});
