import { shallowMount, flushPromises } from '@vue/test-utils';
import { createStore } from 'vuex';
import { ref } from 'vue';
import ConversationView from '../ConversationView.vue';

const { updateUISettings, uiSettingsState } = vi.hoisted(() => ({
  updateUISettings: vi.fn(),
  uiSettingsState: { value: {} },
}));

vi.mock('dashboard/composables/useUISettings', () => ({
  useUISettings: () => ({
    uiSettings: ref(uiSettingsState.value),
    updateUISettings,
  }),
}));

vi.mock('dashboard/composables/useAccount', () => ({
  useAccount: () => ({ accountId: ref(1) }),
}));

vi.mock('@vueuse/core', async importOriginal => ({
  ...(await importOriginal()),
  useWindowSize: () => ({ width: ref(1400) }),
}));

const stubs = {
  ChatList: true,
  ConversationBox: true,
  ConversationSidebar: true,
  Splitpanes: { template: '<div><slot /></div>' },
  Pane: { template: '<div><slot /></div>' },
  CmdBarConversationSnooze: true,
};

/**
 * Mounts the view without waiting, so dispatches made while mounting can be
 * checked in the same tick.
 */
const mountViewNow = (
  settings,
  {
    instantSwitch = false,
    conversations = [{ id: 2, messages: [] }],
    conversationId = 2,
  } = {}
) => {
  uiSettingsState.value = settings;
  const actions = { getConversation: vi.fn(), reconcileThread: vi.fn() };
  const store = createStore({
    state: { route: { params: {} } },
    getters: {
      getAllConversations: () => conversations,
      getSelectedChat: () => ({ id: 1 }),
      isInstantSwitchEnabled: () => instantSwitch,
    },
    actions: {
      setActiveChat: () => Promise.resolve(),
      setActiveInbox: () => {},
      clearSelectedState: () => {},
      markConversationAsReadForOperator: () => {},
      getConversation: actions.getConversation,
      reconcileThread: actions.reconcileThread,
      'agents/get': () => {},
      'portals/index': () => {},
    },
  });
  const wrapper = shallowMount(ConversationView, {
    props: { conversationId },
    global: { plugins: [store], stubs, mocks: { $route: { query: {} } } },
  });
  return { wrapper, actions };
};

const mountView = async settings => {
  const { wrapper } = mountViewNow(settings);
  await flushPromises();
  return wrapper;
};

const CLOSED_PANELS = {
  is_contact_sidebar_open: true,
  is_copilot_panel_open: false,
};

describe('ConversationView', () => {
  it('does not save ui settings when the sidebar is already open and copilot closed', async () => {
    await mountView({
      is_contact_sidebar_open: true,
      is_copilot_panel_open: false,
    });
    expect(updateUISettings).not.toHaveBeenCalled();
  });

  it('opens the contact sidebar when it is closed', async () => {
    await mountView({ is_contact_sidebar_open: false });
    expect(updateUISettings).toHaveBeenCalledWith({
      is_contact_sidebar_open: true,
      is_copilot_panel_open: false,
    });
  });

  it('closes copilot when it is open', async () => {
    await mountView({
      is_contact_sidebar_open: true,
      is_copilot_panel_open: true,
    });
    expect(updateUISettings).toHaveBeenCalledWith({
      is_contact_sidebar_open: true,
      is_copilot_panel_open: false,
    });
  });

  it('flag on: a missing row dispatches getConversation and reconcileThread({ id: 2 }) in the same tick', () => {
    const { actions } = mountViewNow(CLOSED_PANELS, {
      instantSwitch: true,
      conversations: [],
      conversationId: '2',
    });

    expect(actions.getConversation).toHaveBeenCalledWith(
      expect.anything(),
      '2'
    );
    expect(actions.reconcileThread).toHaveBeenCalledWith(expect.anything(), {
      id: 2,
    });
  });

  it('flag off: only getConversation', () => {
    const { actions } = mountViewNow(CLOSED_PANELS, {
      instantSwitch: false,
      conversations: [],
      conversationId: '2',
    });

    expect(actions.getConversation).toHaveBeenCalledWith(
      expect.anything(),
      '2'
    );
    expect(actions.reconcileThread).not.toHaveBeenCalled();
  });

  it('flag on: a stored row dispatches neither', () => {
    const { actions } = mountViewNow(CLOSED_PANELS, { instantSwitch: true });

    expect(actions.getConversation).not.toHaveBeenCalled();
    expect(actions.reconcileThread).not.toHaveBeenCalled();
  });
});
