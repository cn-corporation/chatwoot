import { createStore } from 'vuex';
import { shallowMount } from '@vue/test-utils';
import InboxView from '../InboxView.vue';

vi.mock('vue-router', async importOriginal => ({
  ...(await importOriginal()),
  useRoute: () => ({ params: { id: '2', inboxId: '1' } }),
  useRouter: () => ({ push: () => {} }),
}));

vi.mock('dashboard/composables/useUISettings', async () => {
  const { ref: vueRef } = await import('vue');
  return { useUISettings: () => ({ uiSettings: vueRef({}) }) };
});

/**
 * Mounts the notification inbox view on conversation 2 and returns the spy
 * actions. `conversation` is what `getConversationById` finds.
 */
const mountInboxView = ({ instantSwitch, conversation }) => {
  const actions = {
    getConversation: vi.fn(),
    reconcileThread: vi.fn(),
    setActiveChat: vi.fn(),
  };
  const store = createStore({
    getters: {
      'notifications/getFilteredNotifications': () => () => [],
      'notifications/getUIFlags': () => ({ isFetching: false }),
      'notifications/getMeta': () => ({ count: 0 }),
      getSelectedChat: () => ({}),
      getConversationById: () => () => conversation,
      isInstantSwitchEnabled: () => instantSwitch,
    },
    actions: {
      clearSelectedState: () => {},
      getConversation: actions.getConversation,
      reconcileThread: actions.reconcileThread,
      setActiveChat: actions.setActiveChat,
      'agents/get': () => {},
    },
  });
  shallowMount(InboxView, {
    global: { plugins: [store] },
  });
  return actions;
};

describe('InboxView', () => {
  it('flag on: a missing row dispatches getConversation and reconcileThread({ id: 2 }) in the same tick', () => {
    const actions = mountInboxView({
      instantSwitch: true,
      conversation: undefined,
    });

    expect(actions.getConversation).toHaveBeenCalledWith(expect.anything(), 2);
    expect(actions.reconcileThread).toHaveBeenCalledWith(expect.anything(), {
      id: 2,
    });
  });

  it('flag off: a missing row dispatches only getConversation', () => {
    const actions = mountInboxView({
      instantSwitch: false,
      conversation: undefined,
    });

    expect(actions.getConversation).toHaveBeenCalledWith(expect.anything(), 2);
    expect(actions.reconcileThread).not.toHaveBeenCalled();
  });

  it('flag on: a stored row is opened without getConversation or a separate reconcile', () => {
    const actions = mountInboxView({
      instantSwitch: true,
      conversation: { id: 2, messages: [] },
    });

    expect(actions.getConversation).not.toHaveBeenCalled();
    expect(actions.reconcileThread).not.toHaveBeenCalled();
    expect(actions.setActiveChat).toHaveBeenCalledWith(expect.anything(), {
      data: { id: 2, messages: [] },
    });
  });
});
