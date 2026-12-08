import { reactive, nextTick } from 'vue';
import { createStore } from 'vuex';
import { shallowMount } from '@vue/test-utils';
import ConversationBox from '../ConversationBox.vue';

vi.mock('dashboard/composables/useSourceChannelColors', () => ({
  useSourceChannelColors: () => ({
    getSourceBgColor: vi.fn(),
    getInboxBackgroundStyle: vi.fn(() => ({})),
  }),
}));

const buildHarness = ({ instantSwitch }) => {
  const state = reactive({ selectedChat: { id: 1, inbox_id: 1 } });
  const actions = {
    fetch: vi.fn(),
    fetchCached: vi.fn(),
    dashboardAppsGet: vi.fn(),
    labelsGet: vi.fn(),
  };
  const store = createStore({
    getters: {
      getSelectedChat: () => state.selectedChat,
      isInstantSwitchEnabled: () => instantSwitch,
    },
    modules: {
      inboxAssignableAgents: {
        namespaced: true,
        actions: { fetch: actions.fetch, fetchCached: actions.fetchCached },
      },
      dashboardApps: {
        namespaced: true,
        getters: { getRecords: () => [] },
        actions: { get: actions.dashboardAppsGet },
      },
      conversationLabels: {
        namespaced: true,
        actions: { get: actions.labelsGet },
      },
    },
  });
  const wrapper = shallowMount(ConversationBox, {
    global: { plugins: [store] },
  });
  return { state, actions, wrapper };
};

const payloadsOf = mock => mock.mock.calls.map(([, payload]) => payload);

describe('ConversationBox', () => {
  it('flag off: a switch to another inbox dispatches inboxAssignableAgents/fetch with [inboxId]', async () => {
    const { state, actions } = buildHarness({ instantSwitch: false });
    expect(payloadsOf(actions.fetch)).toEqual([[1]]);

    state.selectedChat = { id: 2, inbox_id: 2 };
    await nextTick();

    expect(payloadsOf(actions.fetch)).toEqual([[1], [2]]);
    expect(actions.fetchCached).not.toHaveBeenCalled();
  });

  it('flag on: a switch to another inbox dispatches inboxAssignableAgents/fetchCached with [inboxId] and not fetch', async () => {
    const { state, actions } = buildHarness({ instantSwitch: true });
    expect(payloadsOf(actions.fetchCached)).toEqual([[1]]);

    state.selectedChat = { id: 2, inbox_id: 2 };
    await nextTick();

    expect(payloadsOf(actions.fetchCached)).toEqual([[1], [2]]);
    expect(actions.fetch).not.toHaveBeenCalled();
  });

  it('flag on: switching or mounting does not dispatch conversationLabels/get', async () => {
    const { state, actions } = buildHarness({ instantSwitch: true });

    state.selectedChat = { id: 2, inbox_id: 1 };
    await nextTick();

    expect(actions.labelsGet).not.toHaveBeenCalled();
  });

  it('flag off: it does', async () => {
    const { state, actions } = buildHarness({ instantSwitch: false });
    expect(payloadsOf(actions.labelsGet)).toEqual([1]);

    state.selectedChat = { id: 2, inbox_id: 1 };
    await nextTick();

    expect(payloadsOf(actions.labelsGet)).toEqual([1, 2]);
  });
});
