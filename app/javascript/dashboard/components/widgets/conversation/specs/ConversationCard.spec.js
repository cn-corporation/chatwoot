import { createStore } from 'vuex';
import { shallowMount } from '@vue/test-utils';
import ConversationCard from '../ConversationCard.vue';

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: () => {} }),
}));

vi.mock('dashboard/composables/useSourceChannelColors', () => ({
  useSourceChannelColors: () => ({ getSourceBgColor: () => {} }),
}));

vi.mock('dashboard/composables/useUISettings', () => ({
  useUISettings: () => ({ uiSettings: { value: {} } }),
}));

/**
 * Builds a store with the getters the card reads; dispatch is a spy.
 */
const buildStore = ({ enabled = true, selectedChatId = 1 } = {}) => {
  const store = createStore({
    state: { enabled, selectedChatId },
    getters: {
      isInstantSwitchEnabled: state => state.enabled,
      getSelectedChat: state => ({ id: state.selectedChatId }),
      getSelectedInbox: () => null,
      getCurrentAccountId: () => 1,
      getOperatorUnreadCount: () => () => 0,
      'inboxes/getInboxes': () => [],
      'inboxes/getInbox': () => () => ({}),
      'contacts/getContact': () => () => ({ name: 'Ann' }),
      'tasks/getPendingTask': () => () => null,
      'conversationTypingStatus/getUserList': () => () => [],
    },
  });
  store.dispatch = vi.fn();
  return store;
};

/**
 * Mounts the card shallowly. The Avatar stub renders the overlay slot, where
 * the card puts its selection checkbox, and the CardLabels stub renders a
 * button like its show-labels button.
 */
const mountCard = (store, { chat = {}, ...props } = {}) =>
  shallowMount(ConversationCard, {
    props: {
      chat: {
        id: 7,
        status: 'open',
        inbox_id: 1,
        messages: [],
        meta: { sender: { id: 3 } },
        ...chat,
      },
      ...props,
    },
    global: {
      plugins: [store],
      stubs: {
        'fluent-icon': true,
        Avatar: { template: '<div><slot name="overlay" :size="32" /></div>' },
        CardLabels: {
          template: '<div><button class="show-labels">more</button></div>',
        },
      },
    },
  });

const preloads = store =>
  store.dispatch.mock.calls.filter(([type]) => type === 'preloadThread');

describe('ConversationCard preload (spec B3)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('flag on: a primary press on the card preloads its chat', async () => {
    const store = buildStore();
    const wrapper = mountCard(store);

    await wrapper.trigger('pointerdown', { button: 0, pointerType: 'mouse' });

    expect(preloads(store)).toEqual([
      ['preloadThread', { id: 7, reason: 'press' }],
    ]);
  });

  it('flag on: resting on the card for 150 ms preloads it, leaving earlier does not', async () => {
    const store = buildStore();
    const wrapper = mountCard(store);

    await wrapper.trigger('pointerenter', { pointerType: 'mouse' });
    vi.advanceTimersByTime(149);
    await wrapper.trigger('pointerleave', { pointerType: 'mouse' });
    vi.advanceTimersByTime(1000);

    expect(preloads(store)).toEqual([]);

    await wrapper.trigger('pointerenter', { pointerType: 'mouse' });
    vi.advanceTimersByTime(150);

    expect(preloads(store)).toEqual([
      ['preloadThread', { id: 7, reason: 'hover' }],
    ]);
  });

  it('flag on: pressing the selection checkbox or its label preloads nothing', async () => {
    const store = buildStore();
    const wrapper = mountCard(store, { selected: true });

    await wrapper
      .find('label')
      .trigger('pointerdown', { button: 0, pointerType: 'mouse' });
    await wrapper
      .find('input[type="checkbox"]')
      .trigger('pointerdown', { button: 0, pointerType: 'mouse' });

    expect(preloads(store)).toEqual([]);
  });

  it('flag on: pressing a button inside the card preloads nothing', async () => {
    const store = buildStore();
    const wrapper = mountCard(store, { chat: { labels: ['vip'] } });

    await wrapper
      .find('button.show-labels')
      .trigger('pointerdown', { button: 0, pointerType: 'mouse' });

    expect(preloads(store)).toEqual([]);
  });

  it('flag on: a press on the card of the open chat preloads nothing', async () => {
    const store = buildStore({ selectedChatId: 7 });
    const wrapper = mountCard(store);

    await wrapper.trigger('pointerdown', { button: 0, pointerType: 'mouse' });

    expect(preloads(store)).toEqual([]);
  });

  it('flag off: pressing and resting on the card preload nothing', async () => {
    const store = buildStore({ enabled: false });
    const wrapper = mountCard(store);

    await wrapper.trigger('pointerdown', { button: 0, pointerType: 'mouse' });
    await wrapper.trigger('pointerenter', { pointerType: 'mouse' });
    vi.advanceTimersByTime(1000);

    expect(store.dispatch).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
