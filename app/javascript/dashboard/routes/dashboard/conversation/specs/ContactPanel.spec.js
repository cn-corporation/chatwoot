import { reactive, nextTick } from 'vue';
import { createStore } from 'vuex';
import { shallowMount } from '@vue/test-utils';
import ContactPanel from '../ContactPanel.vue';
import { contactDetailsMemo, FIVE_MINUTES_MS } from 'dashboard/helper/ttlMemo';

vi.mock('dashboard/composables/useUISettings', () => ({
  useUISettings: () => ({
    updateUISettings: vi.fn(),
    isContactSidebarItemOpen: vi.fn(() => true),
    conversationSidebarItemsOrder: { value: [] },
    toggleSidebarUIState: vi.fn(),
  }),
}));

const stubPaint = () => {
  const frames = [];
  const idles = [];
  window.requestAnimationFrame = vi.fn(cb => frames.push(cb));
  window.cancelAnimationFrame = vi.fn(id => {
    frames[id - 1] = null;
  });
  window.requestIdleCallback = vi.fn(cb => idles.push(cb));
  window.cancelIdleCallback = vi.fn(id => {
    idles[id - 1] = null;
  });
  return {
    paint: () => {
      const pendingFrames = frames.splice(0);
      pendingFrames.forEach(cb => cb?.());
      const pendingIdles = idles.splice(0);
      pendingIdles.forEach(cb => cb?.());
    },
  };
};

const chatFor = contactId => ({
  id: contactId,
  meta: { channel: 'Channel::Api', sender: { id: contactId } },
});

const fullRecord = id => ({ id, created_at: 1700000000 });

const buildHarness = ({
  instantSwitch,
  seed = {},
  showStoresRecord = true,
}) => {
  const state = reactive({ selectedChat: chatFor(1) });
  const records = reactive({ ...seed });
  const show = vi.fn((_, { id }) => {
    if (showStoresRecord) records[id] = { ...records[id], ...fullRecord(id) };
  });
  const store = createStore({
    getters: {
      getSelectedChat: () => state.selectedChat,
      isInstantSwitchEnabled: () => instantSwitch,
      'integrations/getIntegration': () => () => ({ enabled: false }),
      'contacts/getContact': () => id => records[id] || {},
    },
    modules: {
      contacts: { namespaced: true, actions: { show } },
      attributes: { namespaced: true, actions: { get: vi.fn() } },
      integrations: { namespaced: true, actions: { get: vi.fn() } },
    },
  });
  const wrapper = shallowMount(ContactPanel, {
    props: { conversationId: 1, inboxId: 1 },
    global: { plugins: [store] },
  });
  const shownIds = () => show.mock.calls.map(([, payload]) => payload.id);
  return { state, records, wrapper, shownIds };
};

describe('ContactPanel', () => {
  let screen;

  beforeEach(() => {
    screen = stubPaint();
    contactDetailsMemo.clear();
  });

  afterEach(() => {
    delete window.requestAnimationFrame;
    delete window.cancelAnimationFrame;
    delete window.requestIdleCallback;
    delete window.cancelIdleCallback;
    vi.useRealTimers();
  });

  it('flag off: a new contact dispatches contacts/show synchronously', async () => {
    const { state, shownIds } = buildHarness({ instantSwitch: false });
    expect(shownIds()).toEqual([1]);

    state.selectedChat = chatFor(2);
    await nextTick();

    expect(shownIds()).toEqual([1, 2]);
    expect(window.requestAnimationFrame).not.toHaveBeenCalled();
  });

  it('flag on: contacts/show waits for paint and runs once', async () => {
    const { shownIds } = buildHarness({ instantSwitch: true });
    expect(shownIds()).toEqual([]);

    screen.paint();
    await nextTick();
    expect(shownIds()).toEqual([1]);

    screen.paint();
    expect(shownIds()).toEqual([1]);
  });

  it('flag on: the same contact within 5 min is not fetched again', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-04T10:00:00Z'));
    const { state, shownIds } = buildHarness({ instantSwitch: true });
    screen.paint();
    await nextTick();
    expect(shownIds()).toEqual([1]);

    state.selectedChat = chatFor(2);
    await nextTick();
    screen.paint();
    state.selectedChat = chatFor(1);
    await nextTick();
    screen.paint();
    expect(shownIds()).toEqual([1, 2]);

    vi.advanceTimersByTime(FIVE_MINUTES_MS);
    state.selectedChat = chatFor(2);
    await nextTick();
    state.selectedChat = chatFor(1);
    await nextTick();
    screen.paint();
    expect(shownIds()).toEqual([1, 2, 1]);
  });

  it('flag on: A → B → A before paint fetches only A', async () => {
    const { state, shownIds } = buildHarness({ instantSwitch: true });
    state.selectedChat = chatFor(2);
    await nextTick();
    state.selectedChat = chatFor(1);
    await nextTick();

    screen.paint();
    await nextTick();

    expect(shownIds()).toEqual([1]);
  });

  const switchAndBack = async state => {
    state.selectedChat = chatFor(2);
    await nextTick();
    screen.paint();
    await nextTick();
    state.selectedChat = chatFor(1);
    await nextTick();
    screen.paint();
    await nextTick();
  };

  it('flag on: a contacts/show that stored nothing does not mark the contact fresh', async () => {
    const { state, shownIds } = buildHarness({
      instantSwitch: true,
      seed: { 1: { id: 1 } },
      showStoresRecord: false,
    });
    screen.paint();
    await nextTick();
    await switchAndBack(state);
    expect(shownIds()).toEqual([1, 2, 1]);
  });

  it('flag on: a contacts/show that left a list-seeded full record untouched does not mark the contact fresh', async () => {
    const { state, shownIds } = buildHarness({
      instantSwitch: true,
      seed: { 1: fullRecord(1) },
      showStoresRecord: false,
    });
    screen.paint();
    await nextTick();
    await switchAndBack(state);
    expect(shownIds()).toEqual([1, 2, 1]);
  });

  it('flag on: a record degraded to partial after marking is fetched again', async () => {
    const { state, records, shownIds } = buildHarness({ instantSwitch: true });
    screen.paint();
    await nextTick();
    expect(shownIds()).toEqual([1]);

    records[1] = { id: 1 };
    await switchAndBack(state);
    expect(shownIds()).toEqual([1, 2, 1]);
  });

  it('flag on: unmounting with a pending paint callback never dispatches contacts/show', async () => {
    const { wrapper, shownIds } = buildHarness({ instantSwitch: true });
    wrapper.unmount();
    screen.paint();
    await nextTick();
    expect(shownIds()).toEqual([]);
  });
});
