import { defineComponent, h, nextTick } from 'vue';
import { createStore } from 'vuex';
import { mount } from '@vue/test-utils';
import { describe, it, expect, vi } from 'vitest';
import accounts from 'dashboard/store/modules/accounts';
import conversations from 'dashboard/store/modules/conversations';
import { useInstantSwitchFlag } from '../useInstantSwitchFlag';

vi.mock('vue-router', () => ({
  useRoute: () => ({ params: { accountId: '1' } }),
}));

const buildStore = features => {
  const store = createStore({
    modules: {
      accounts: {
        ...accounts,
        state: () => ({
          ...accounts.state,
          records: [{ id: 1, features }],
        }),
      },
      conversations: {
        ...conversations,
        state: () => ({ ...conversations.state, instantSwitch: false }),
      },
    },
  });
  return store;
};

const mountWith = store =>
  mount(
    defineComponent({
      setup() {
        useInstantSwitchFlag();
        return () => h('div');
      },
    }),
    { global: { plugins: [store] } }
  );

describe('useInstantSwitchFlag', () => {
  it('mirrors an enabled feature into conversations state before the next tick', () => {
    const store = buildStore({ instant_switch: true });
    mountWith(store);
    expect(store.state.conversations.instantSwitch).toBe(true);
    expect(store.getters.isInstantSwitchEnabled).toBe(true);
  });

  it('follows a feature change', () => {
    const store = buildStore({ instant_switch: true });
    mountWith(store);
    store.state.accounts.records[0].features = {};
    expect(store.state.conversations.instantSwitch).toBe(false);
    store.state.accounts.records[0].features = { instant_switch: true };
    expect(store.state.conversations.instantSwitch).toBe(true);
  });

  it('is false when the account lacks the feature', async () => {
    const store = buildStore({});
    mountWith(store);
    await nextTick();
    expect(store.state.conversations.instantSwitch).toBe(false);
    expect(store.getters.isInstantSwitchEnabled).toBe(false);
  });
});
