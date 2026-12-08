import { reactive } from 'vue';
import { createStore } from 'vuex';
import { mount, flushPromises } from '@vue/test-utils';
import MessageList from '../MessageList.vue';
import Message from '../Message.vue';
import MessageListItem from '../MessageListItem.vue';
import MessageApi from 'dashboard/api/inbox/message.js';
import { useCamelCase } from 'dashboard/composables/useTransformKeys';

const { useCamelCase: camelCaseKeys } = await vi.importActual(
  'dashboard/composables/useTransformKeys'
);

const counters = vi.hoisted(() => ({ updates: {} }));

vi.mock('../Message.vue', async () => {
  const { h, onUpdated } = await import('vue');
  return {
    default: {
      name: 'Message',
      props: ['id', 'content', 'groupWithNext', 'inReplyTo'],
      emits: ['retry'],
      setup(props) {
        onUpdated(() => {
          counters.updates[props.id] = (counters.updates[props.id] ?? 0) + 1;
        });
        return () => h('li', { 'data-message-id': props.id });
      },
    },
  };
});

vi.mock('../LinkedConversationSeparator.vue', async () => {
  const { h } = await import('vue');
  return {
    default: {
      name: 'LinkedConversationSeparator',
      props: ['contactName'],
      setup: props => () => h('li', { 'data-separator': props.contactName }),
    },
  };
});

vi.mock('dashboard/api/inbox/message.js', () => ({
  default: { getPreviousMessages: vi.fn() },
}));

vi.mock('dashboard/composables/useTransformKeys', async importOriginal => ({
  ...(await importOriginal()),
  useCamelCase: vi.fn(),
}));

const T = 1764000000;

const buildMessage = (id, overrides = {}) => {
  const senderId = id % 2 ? 11 : 12;
  return {
    id,
    content: `message ${id}`,
    message_type: id % 2 ? 0 : 1,
    status: 'sent',
    private: false,
    created_at: T + id * 120,
    conversation_id: 7,
    inbox_id: 3,
    sender: {
      id: senderId,
      name: `Sender ${senderId}`,
      type: id % 2 ? 'contact' : 'user',
    },
    content_attributes: {},
    additional_attributes: {},
    ...overrides,
  };
};

const plainMessages = count =>
  Array.from({ length: count }, (_, index) => buildMessage(index + 1));

const thirtyMessages = () =>
  plainMessages(30).map(message =>
    message.id === 20
      ? { ...message, content_attributes: { in_reply_to: 5 } }
      : message
  );

const buildStore = ({ flag, chatMessages }) =>
  createStore({
    state: {
      instantSwitch: flag,
      chat: { id: 7, messages: chatMessages },
    },
    getters: {
      getSelectedChat: state => state.chat,
      isInstantSwitchEnabled: state => state.instantSwitch,
    },
  });

const mountList = ({
  flag = true,
  messages,
  chatMessages = [],
  uncompletedTaskMessageIds = new Set(),
  pendingTaskMessages = [],
}) => {
  const store = buildStore({ flag, chatMessages });
  const wrapper = mount(MessageList, {
    props: {
      currentUserId: 1,
      messages,
      uncompletedTaskMessageIds,
      pendingTaskMessages,
    },
    global: { plugins: [store] },
  });
  return { wrapper, store };
};

const messageStubs = wrapper => wrapper.findAllComponents(Message);

const messageStub = (wrapper, id) =>
  messageStubs(wrapper).find(stub => stub.props('id') === id);

const renderedIds = wrapper =>
  [...wrapper.element.children].map(
    li => li.dataset.messageId ?? `separator:${li.dataset.separator}`
  );

const renderedRows = wrapper =>
  messageStubs(wrapper).map(stub => [
    String(stub.props('id')),
    stub.props('groupWithNext'),
    stub.props('inReplyTo')?.id ?? null,
  ]);

const camelCaseCallsFor = ids =>
  useCamelCase.mock.calls.filter(([payload]) => ids.includes(payload?.id));

const rangeOf = (from, to) =>
  Array.from({ length: to - from + 1 }, (_, index) => from + index);

const linkedSeparator = {
  id: 'separator-1',
  message_type: 'separator',
  content: 'Linked Contact',
  isLinkedConversationSeparator: true,
  created_at: 0,
};

const outgoing = (id, createdAt, overrides = {}) =>
  buildMessage(id, {
    message_type: 1,
    created_at: createdAt,
    sender: { id: 12, name: 'Agent', type: 'user' },
    ...overrides,
  });

const incoming = (id, createdAt, overrides = {}) =>
  buildMessage(id, {
    message_type: 0,
    created_at: createdAt,
    sender: { id: 11, name: 'Contact', type: 'contact' },
    ...overrides,
  });

const pendingTask = () => ({
  id: 'pending-task-t2',
  content: 'Call back',
  private: true,
  message_type: 1,
  content_attributes: { task_id: 't2' },
  created_at: T + 200,
  sender: { name: 'Agent', type: 'User' },
  status: 'sent',
  content_type: 'text',
  conversation_id: 7,
  attachments: [],
});

const websocketShaped = (id, createdAt, senderId) => {
  const { sender, ...message } = incoming(id, createdAt);
  return { ...message, sender_id: senderId, sender_type: 'Contact' };
};

const orderingInput = () => ({
  messages: [
    linkedSeparator,
    incoming(101, T - 600, {
      conversation_id: 70,
      sender: { id: 21, name: 'Old contact', type: 'contact' },
    }),
    incoming(1, T),
    incoming(2, T + 10),
    outgoing(3, T + 20, { content_attributes: { in_reply_to: 1 } }),
    outgoing(4, T + 30),
    outgoing(5, T + 35, {
      private: true,
      additional_attributes: { original_message_id: 3 },
    }),
    outgoing(6, T + 40, { content_attributes: { task_id: 't1' } }),
    outgoing(7, T + 45, { content_attributes: { taskId: 't3' } }),
    outgoing(8, T + 50, { message_type: 3 }),
    outgoing(9, T + 52, { message_type: 3 }),
    outgoing(10, T + 54),
    outgoing(11, T + 56, { status: 'failed' }),
    incoming(12, T + 58, { content_attributes: { in_reply_to: 40 } }),
    websocketShaped(13, T + 58, 31),
    websocketShaped(14, T + 58, 32),
    websocketShaped(15, T + 58, 32),
    {
      id: 'echo-uuid',
      echo_id: 'echo-uuid',
      content: 'a reply',
      status: 'progress',
      private: false,
      message_type: 1,
      created_at: T + 59,
      conversation_id: 7,
      conversationId: 7,
      sender: { id: 12, name: 'Agent', type: 'user' },
      contentAttributes: { in_reply_to: 3 },
    },
  ],
  chatMessages: [outgoing(40, T - 1200)],
  uncompletedTaskMessageIds: new Set([6, 7, 10]),
  pendingTaskMessages: [pendingTask()],
});

const TODAYS_ORDER = [
  'separator:Linked Contact',
  '101',
  '1',
  '2',
  '5',
  '3',
  '4',
  '8',
  '9',
  '10',
  '11',
  '12',
  '13',
  '14',
  '15',
  'echo-uuid',
  '6',
  '7',
  'pending-task-t2',
];

const TODAYS_ROWS = [
  ['101', false, null],
  ['1', true, null],
  ['2', false, null],
  ['5', true, null],
  ['3', true, 1],
  ['4', false, null],
  ['8', false, null],
  ['9', false, null],
  ['10', false, null],
  ['11', false, null],
  ['12', false, 40],
  ['13', false, null],
  ['14', true, null],
  ['15', false, null],
  ['echo-uuid', true, 3],
  ['6', true, null],
  ['7', false, null],
  ['pending-task-t2', false, null],
];

describe('MessageList', () => {
  beforeEach(() => {
    counters.updates = {};
    useCamelCase.mockImplementation(camelCaseKeys);
    MessageApi.getPreviousMessages.mockResolvedValue({
      data: { payload: [] },
    });
  });

  describe('C1: one message changes, one Message re-renders', () => {
    it('flag on: replacing message 15 re-renders only its Message', async () => {
      const messages = thirtyMessages();
      const { wrapper } = mountList({ messages });

      await wrapper.setProps({
        messages: messages.map(message =>
          message.id === 15 ? { ...message, content: 'edited' } : message
        ),
      });

      expect(counters.updates).toEqual({ 15: 1 });
      expect(messageStub(wrapper, 15).props('content')).toBe('edited');
    });

    it('flag on: a status change made in place on a store message re-renders only its Message', async () => {
      const messages = reactive(thirtyMessages());
      const { wrapper } = mountList({ messages });

      messages[14].status = 'read';
      await flushPromises();

      expect(counters.updates).toEqual({ 15: 1 });
      expect(messageStub(wrapper, 15).attributes('status')).toBe('read');
    });

    it('flag on: appending a message from another sender updates no existing Message', async () => {
      const messages = thirtyMessages();
      const { wrapper } = mountList({
        messages,
        pendingTaskMessages: [pendingTask()],
      });

      await wrapper.setProps({ messages: [...messages, buildMessage(31)] });

      expect(counters.updates).toEqual({});
      expect(renderedIds(wrapper)).toEqual([
        ...rangeOf(1, 31).map(String),
        'pending-task-t2',
      ]);
    });

    it('flag on: appending a message that groups with the last one re-renders only the last one', async () => {
      const messages = thirtyMessages();
      const { wrapper } = mountList({ messages });

      await wrapper.setProps({
        messages: [
          ...messages,
          buildMessage(32, { created_at: messages[29].created_at + 5 }),
        ],
      });

      expect(counters.updates).toEqual({ 30: 1 });
      expect(messageStub(wrapper, 30).props('groupWithNext')).toBe(true);
    });

    it('flag on: prepending older messages re-renders no existing Message', async () => {
      const messages = plainMessages(30);
      const { wrapper } = mountList({ messages: messages.slice(10) });
      useCamelCase.mockClear();

      await wrapper.setProps({ messages });

      expect(counters.updates).toEqual({});
      expect(camelCaseCallsFor(rangeOf(11, 30))).toEqual([]);
      expect(camelCaseCallsFor(rangeOf(1, 10))).toHaveLength(10);
      expect(renderedIds(wrapper)).toEqual(rangeOf(1, 30).map(String));
    });

    it('flag on: messages added by a render-cap chunk keep the reply quoted from the store and re-render no existing Message', async () => {
      const raw = thirtyMessages();
      raw[24] = buildMessage(25, { content_attributes: { in_reply_to: 3 } });
      const { wrapper, store } = mountList({ messages: [], chatMessages: raw });
      const windowMessages = store.getters.getSelectedChat.messages;

      await wrapper.setProps({ messages: windowMessages.slice(10) });
      counters.updates = {};
      useCamelCase.mockClear();
      const quoted = messageStub(wrapper, 25).props('inReplyTo');

      await wrapper.setProps({ messages: windowMessages.slice(0) });
      await flushPromises();

      expect(quoted).toEqual(camelCaseKeys(raw[2]));
      expect(MessageApi.getPreviousMessages).not.toHaveBeenCalled();
      expect(messageStub(wrapper, 25).props('inReplyTo')).toBe(quoted);
      expect(counters.updates).toEqual({});
      expect(camelCaseCallsFor(rangeOf(11, 30))).toEqual([]);
    });

    it('flag on: inReplyTo passed to an unchanged row keeps its identity across re-renders', async () => {
      const messages = thirtyMessages();
      const { wrapper } = mountList({ messages });
      const quoted = messageStub(wrapper, 20).props('inReplyTo');

      await wrapper.setProps({
        messages: messages.map(message =>
          message.id === 15 ? { ...message, content: 'edited' } : message
        ),
      });

      expect(quoted).toEqual(camelCaseKeys(messages[4]));
      expect(messageStub(wrapper, 20).props('inReplyTo')).toBe(quoted);
      expect(counters.updates).toEqual({ 15: 1 });
    });

    it('flag on: replacing a quoted message re-renders it and the replies that quote it', async () => {
      const messages = thirtyMessages();
      const { wrapper } = mountList({ messages });

      await wrapper.setProps({
        messages: messages.map(message =>
          message.id === 5 ? { ...message, content: 'edited' } : message
        ),
      });

      expect(counters.updates).toEqual({ 5: 1, 20: 1 });
      expect(messageStub(wrapper, 20).props('inReplyTo').content).toBe(
        'edited'
      );
    });

    it('flag on: renders each Message through its own MessageListItem', () => {
      const { wrapper } = mountList({ messages: thirtyMessages() });

      expect(wrapper.findAllComponents(MessageListItem)).toHaveLength(30);
      expect(messageStubs(wrapper)).toHaveLength(30);
    });

    it('flag off: renders each Message straight from the list, with no MessageListItem', () => {
      const { wrapper } = mountList({
        flag: false,
        messages: thirtyMessages(),
      });

      expect(wrapper.findAllComponents(MessageListItem)).toHaveLength(0);
      expect(messageStubs(wrapper)).toHaveLength(30);
    });

    it('flag off: replacing one message re-renders more than one Message', async () => {
      const messages = thirtyMessages();
      const { wrapper } = mountList({ flag: false, messages });

      await wrapper.setProps({
        messages: messages.map(message =>
          message.id === 15 ? { ...message, content: 'edited' } : message
        ),
      });

      expect(Object.keys(counters.updates).length).toBeGreaterThan(1);
      expect(messageStub(wrapper, 15).props('content')).toBe('edited');
    });

    it('flag off: a new uncompleted-task id set with no task message re-renders only the reply rows', async () => {
      const { wrapper } = mountList({
        flag: false,
        messages: thirtyMessages(),
      });

      await wrapper.setProps({ uncompletedTaskMessageIds: new Set([999]) });

      expect(counters.updates).toEqual({ 20: 1 });
    });

    it('flag on: a new uncompleted-task id set with no task message re-renders no Message', async () => {
      const { wrapper } = mountList({ messages: thirtyMessages() });

      await wrapper.setProps({ uncompletedTaskMessageIds: new Set([999]) });

      expect(counters.updates).toEqual({});
    });
  });

  describe('ordering, grouping and replies', () => {
    it.each([
      ['off', false],
      ['on', true],
    ])(
      'flag %s: messages without a time group by sender and type as today',
      (_, flag) => {
        const { wrapper } = mountList({
          flag,
          messages: [outgoing(1, null), outgoing(2, null), incoming(3, null)],
        });

        expect(renderedRows(wrapper)).toEqual([
          ['1', true, null],
          ['2', false, null],
          ['3', false, null],
        ]);
      }
    );

    it('flag off: notes render before their original, uncompleted tasks pin to the bottom, and grouping and replies are resolved', () => {
      const { wrapper } = mountList({ flag: false, ...orderingInput() });

      expect(renderedIds(wrapper)).toEqual(TODAYS_ORDER);
      expect(renderedRows(wrapper)).toEqual(TODAYS_ROWS);
      expect(MessageApi.getPreviousMessages).not.toHaveBeenCalled();
    });

    it('flag on: rendered order, notes before their original, and uncompleted-task pinning equal flag off for the same input', () => {
      const flagOff = mountList({ flag: false, ...orderingInput() }).wrapper;
      const flagOn = mountList({ flag: true, ...orderingInput() }).wrapper;

      expect(renderedIds(flagOn)).toEqual(renderedIds(flagOff));
      expect(renderedRows(flagOn)).toEqual(renderedRows(flagOff));
      expect(renderedRows(flagOn)).toEqual(TODAYS_ROWS);
      expect(messageStubs(flagOn).map(stub => stub.attributes())).toEqual(
        messageStubs(flagOff).map(stub => stub.attributes())
      );
      expect(messageStubs(flagOn).map(stub => stub.vm.$attrs)).toEqual(
        messageStubs(flagOff).map(stub => stub.vm.$attrs)
      );
      expect(messageStubs(flagOn).map(stub => stub.props('inReplyTo'))).toEqual(
        messageStubs(flagOff).map(stub => stub.props('inReplyTo'))
      );
    });

    it.each([
      ['off', false],
      ['on', true],
    ])(
      'flag %s: a quoted message loaded nowhere is fetched once and rendered from the fetch',
      async (_, flag) => {
        MessageApi.getPreviousMessages.mockResolvedValue({
          data: { payload: [buildMessage(400), buildMessage(401)] },
        });
        const { wrapper } = mountList({
          flag,
          messages: [
            buildMessage(500, { content_attributes: { in_reply_to: 401 } }),
          ],
        });

        expect(messageStub(wrapper, 500).props('inReplyTo')).toBeNull();
        await flushPromises();

        expect(MessageApi.getPreviousMessages).toHaveBeenCalledTimes(1);
        expect(MessageApi.getPreviousMessages).toHaveBeenCalledWith({
          conversationId: 7,
          before: 501,
          after: 301,
        });
        expect(messageStub(wrapper, 500).props('inReplyTo')).toEqual(
          camelCaseKeys(buildMessage(401))
        );
      }
    );

    it.each([
      ['off', false],
      ['on', true],
    ])('flag %s: retry emits the camelCase message', async (_, flag) => {
      const messages = thirtyMessages();
      const { wrapper } = mountList({ flag, messages });

      messageStub(wrapper, 20).vm.$emit('retry');

      expect(wrapper.emitted('retry')).toEqual([
        [camelCaseKeys(messages[19], { deep: true })],
      ]);
    });
  });
});
