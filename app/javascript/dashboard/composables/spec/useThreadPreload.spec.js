import { defineComponent, h, nextTick, ref } from 'vue';
import { createStore } from 'vuex';
import { mount } from '@vue/test-utils';
import { useIdleThreadPreload, useThreadPreload } from '../useThreadPreload';

/**
 * Builds a store with the instant switch flag and the selected chat getters,
 * whose dispatch is a spy.
 */
const buildStore = ({ enabled = true, selectedChatId = null } = {}) => {
  const store = createStore({
    state: { enabled, selectedChatId },
    getters: {
      isInstantSwitchEnabled: state => state.enabled,
      getSelectedChat: state =>
        state.selectedChatId ? { id: state.selectedChatId } : {},
    },
  });
  store.dispatch = vi.fn();
  return store;
};

const mounted = [];

/**
 * Mounts a component running `setup`. Wrappers still mounted when a test ends
 * are unmounted in afterEach, so listeners do not pile up across tests.
 */
const mountWith = (store, setup) => {
  const wrapper = mount(
    defineComponent({
      setup() {
        setup();
        return () => h('div');
      },
    }),
    { global: { plugins: [store] } }
  );
  mounted.push(wrapper);
  return wrapper;
};

/**
 * Mounts a card using useThreadPreload. `chatId` and `active` are refs, so a
 * test can recycle the card for another chat.
 */
const mountCard = (store, { id = 5, active = false } = {}) => {
  const chatId = ref(id);
  const isActive = ref(active);
  let handlers;
  const wrapper = mountWith(store, () => {
    handlers = useThreadPreload({
      chatId: () => chatId.value,
      isActive: () => isActive.value,
    });
  });
  return { wrapper, handlers, chatId, isActive };
};

/**
 * Mounts a list using useIdleThreadPreload. `rows` and `isConfirmed` are refs.
 */
const mountList = (store, { rows, confirmed = true } = {}) => {
  const rowsRef = ref(rows);
  const isConfirmed = ref(confirmed);
  const wrapper = mountWith(store, () =>
    useIdleThreadPreload({ rows: rowsRef, isConfirmed })
  );
  return { wrapper, rows: rowsRef, isConfirmed };
};

const pointer = (overrides = {}) => ({
  button: 0,
  pointerType: 'mouse',
  ctrlKey: false,
  metaKey: false,
  ...overrides,
});

const preloads = store =>
  store.dispatch.mock.calls.filter(([type]) => type === 'preloadThread');

const idleQueues = store =>
  store.dispatch.mock.calls
    .filter(([type]) => type === 'queueIdlePreload')
    .map(([, ids]) => ids);

const row = (id, overrides = {}) => ({
  id,
  unread_count: 1,
  waiting_since: 0,
  messages: [],
  ...overrides,
});

const setVisibility = value => {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(value);
  document.dispatchEvent(new Event('visibilitychange'));
};

describe('useThreadPreload', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    mounted
      .splice(0)
      .filter(wrapper => !wrapper.vm.$.isUnmounted)
      .forEach(wrapper => wrapper.unmount());
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('pointerdown with the primary button preloads at once with reason press', () => {
    const store = buildStore();
    const { handlers } = mountCard(store);

    handlers.onPointerDown(pointer());

    expect(store.dispatch).toHaveBeenCalledTimes(1);
    expect(store.dispatch).toHaveBeenCalledWith('preloadThread', {
      id: 5,
      reason: 'press',
    });
  });

  it('pointerdown with ctrlKey or metaKey, button 2, or on the active chat does nothing', () => {
    const store = buildStore();
    const { handlers, isActive } = mountCard(store);

    handlers.onPointerDown(pointer({ ctrlKey: true }));
    handlers.onPointerDown(pointer({ metaKey: true }));
    handlers.onPointerDown(pointer({ button: 2 }));
    handlers.onPointerDown(pointer({ button: 1 }));
    isActive.value = true;
    handlers.onPointerDown(pointer());

    expect(store.dispatch).not.toHaveBeenCalled();
  });

  it('P17: a touch or pen pointerdown preloads with reason hover, within the budget', () => {
    const store = buildStore();
    const { handlers } = mountCard(store);

    handlers.onPointerDown(pointer({ pointerType: 'touch' }));
    handlers.onPointerDown(pointer({ pointerType: 'pen' }));

    expect(preloads(store)).toEqual([
      ['preloadThread', { id: 5, reason: 'hover' }],
      ['preloadThread', { id: 5, reason: 'hover' }],
    ]);
  });

  it('pointerdown preloads the chat the card shows now', () => {
    const store = buildStore();
    const { handlers, chatId } = mountCard(store);

    chatId.value = 9;
    handlers.onPointerDown(pointer());

    expect(store.dispatch).toHaveBeenCalledWith('preloadThread', {
      id: 9,
      reason: 'press',
    });
  });

  it('a 150 ms dwell preloads with reason hover', () => {
    const store = buildStore();
    const { handlers } = mountCard(store);

    handlers.onPointerEnter(pointer());
    vi.advanceTimersByTime(149);

    expect(store.dispatch).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);

    expect(store.dispatch).toHaveBeenCalledTimes(1);
    expect(store.dispatch).toHaveBeenCalledWith('preloadThread', {
      id: 5,
      reason: 'hover',
    });
  });

  it('leaving at 149 ms does not', () => {
    const store = buildStore();
    const { handlers } = mountCard(store);

    handlers.onPointerEnter(pointer());
    vi.advanceTimersByTime(149);
    handlers.onPointerLeave();
    vi.advanceTimersByTime(1000);

    expect(store.dispatch).not.toHaveBeenCalled();
  });

  it('a sweep over 30 rows with 100 ms dwells dispatches nothing', () => {
    const store = buildStore();
    const cards = Array.from({ length: 30 }, (_, index) =>
      mountCard(store, { id: index + 1 })
    );

    cards.forEach(({ handlers }) => {
      handlers.onPointerEnter(pointer());
      vi.advanceTimersByTime(100);
      handlers.onPointerLeave();
    });
    vi.advanceTimersByTime(1000);

    expect(store.dispatch).not.toHaveBeenCalled();
  });

  it('a touch pointerenter starts no timer', () => {
    const store = buildStore();
    const { handlers } = mountCard(store);

    handlers.onPointerEnter(pointer({ pointerType: 'touch' }));

    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(1000);
    expect(store.dispatch).not.toHaveBeenCalled();
  });

  it('the dwell preloads the chat the pointer entered, even if the card shows another chat when it ends', () => {
    const store = buildStore();
    const { handlers, chatId } = mountCard(store);

    handlers.onPointerEnter(pointer());
    chatId.value = 9;
    vi.advanceTimersByTime(150);

    expect(store.dispatch).toHaveBeenCalledWith('preloadThread', {
      id: 5,
      reason: 'hover',
    });
  });

  it('entering again restarts the dwell', () => {
    const store = buildStore();
    const { handlers } = mountCard(store);

    handlers.onPointerEnter(pointer());
    vi.advanceTimersByTime(100);
    handlers.onPointerEnter(pointer());
    vi.advanceTimersByTime(149);

    expect(store.dispatch).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);

    expect(store.dispatch).toHaveBeenCalledTimes(1);
  });

  it('unmount clears the dwell timer', () => {
    const store = buildStore();
    const { handlers, wrapper } = mountCard(store);

    handlers.onPointerEnter(pointer());
    wrapper.unmount();
    vi.advanceTimersByTime(1000);

    expect(store.dispatch).not.toHaveBeenCalled();
  });

  describe('I1: presses on controls inside the card', () => {
    /**
     * Creates an element with an optional class and the given children.
     */
    const element = (tag, className, children = []) => {
      const node = document.createElement(tag);
      if (className) node.className = className;
      children.forEach(child => node.appendChild(child));
      return node;
    };

    /**
     * Builds a card root holding a selection checkbox in a label, a button
     * with an icon, a bare input, and plain text.
     */
    const buildCardDom = () =>
      element('div', 'card', [
        element('label', 'select', [element('input')]),
        element('button', 'show-labels', [element('span', 'icon')]),
        element('input', 'bare'),
        element('span', 'body'),
      ]);

    const pressOn = (root, selector, overrides = {}) =>
      pointer({
        target: root.querySelector(selector),
        currentTarget: root,
        ...overrides,
      });

    it('flag on: a press on the selection checkbox or its label preloads nothing', () => {
      const store = buildStore();
      const { handlers } = mountCard(store);
      const root = buildCardDom();

      handlers.onPointerDown(pressOn(root, 'label'));
      handlers.onPointerDown(pressOn(root, 'input'));
      handlers.onPointerDown(pressOn(root, 'input', { pointerType: 'touch' }));

      expect(store.dispatch).not.toHaveBeenCalled();
    });

    it('flag on: a press on a button or an input inside the card, or on a button icon, preloads nothing', () => {
      const store = buildStore();
      const { handlers } = mountCard(store);
      const root = buildCardDom();

      handlers.onPointerDown(pressOn(root, 'button'));
      handlers.onPointerDown(pressOn(root, '.icon'));
      handlers.onPointerDown(pressOn(root, 'input.bare'));

      expect(store.dispatch).not.toHaveBeenCalled();
    });

    it('flag on: a press on the card body still preloads with reason press', () => {
      const store = buildStore();
      const { handlers } = mountCard(store);
      const root = buildCardDom();

      handlers.onPointerDown(pressOn(root, '.body'));
      handlers.onPointerDown(pointer({ target: root, currentTarget: root }));

      expect(preloads(store)).toEqual([
        ['preloadThread', { id: 5, reason: 'press' }],
        ['preloadThread', { id: 5, reason: 'press' }],
      ]);
    });

    it('a label or button around the card does not count as a control inside it', () => {
      const store = buildStore();
      const { handlers } = mountCard(store);
      const outer = document.createElement('label');
      const root = buildCardDom();
      outer.appendChild(root);

      handlers.onPointerDown(pressOn(root, '.body'));

      expect(preloads(store)).toEqual([
        ['preloadThread', { id: 5, reason: 'press' }],
      ]);
    });
  });

  describe('useIdleThreadPreload', () => {
    it('queues the first 6 unread rows without a fresh window once confirmed', () => {
      const store = buildStore();
      mountList(store, {
        rows: [
          row(1, { unread_count: 0 }),
          row(2, { dataFetched: true }),
          row(3),
          row(4, { unread_count: 0, waiting_since: 1765100000 }),
          row(5, { dataFetched: true, windowStale: true }),
          row(6),
          row(7),
          row(8, { unread_count: 0 }),
        ],
      });

      expect(idleQueues(store)).toEqual([[3, 4, 5, 6, 7]]);
    });

    it('queues at most 6, and a landed preload pulls in no seventh row', async () => {
      const store = buildStore();
      const { rows } = mountList(store, {
        rows: [1, 2, 3, 4, 5, 6, 7, 8].map(id => row(id)),
      });

      rows.value = rows.value.map(r =>
        r.id === 1 ? { ...r, dataFetched: true } : r
      );
      await nextTick();

      expect(idleQueues(store)).toEqual([
        [1, 2, 3, 4, 5, 6],
        [2, 3, 4, 5, 6],
      ]);
    });

    it('leaves the selected chat out', () => {
      const store = buildStore({ selectedChatId: 3 });
      mountList(store, { rows: [row(1), row(2), row(3), row(4)] });

      expect(idleQueues(store)).toEqual([[1, 2, 4]]);
    });

    it('it re-queues when a top row gets an incoming message', async () => {
      const store = buildStore();
      const { rows } = mountList(store, {
        rows: [row(1, { unread_count: 0 }), row(2), row(3)],
      });

      rows.value = [row(1, { unread_count: 1 }), row(2), row(3)];
      await nextTick();

      expect(idleQueues(store)).toEqual([
        [2, 3],
        [1, 2, 3],
      ]);
    });

    it('does not queue the same candidates again when other rows change', async () => {
      const store = buildStore();
      const { rows } = mountList(store, {
        rows: [row(1), row(2), row(3, { unread_count: 0 })],
      });

      rows.value = [row(1), row(2), row(3, { unread_count: 0, labels: ['x'] })];
      await nextTick();

      expect(idleQueues(store)).toEqual([[1, 2]]);
    });

    it('queues nothing when no row needs a preload', () => {
      const store = buildStore();
      mountList(store, {
        rows: [row(1, { dataFetched: true }), row(2, { unread_count: 0 })],
      });

      expect(store.dispatch).not.toHaveBeenCalled();
    });

    it('nothing before the list is confirmed', async () => {
      const store = buildStore();
      const { isConfirmed } = mountList(store, {
        rows: [row(1), row(2)],
        confirmed: false,
      });

      expect(store.dispatch).not.toHaveBeenCalled();

      isConfirmed.value = true;
      await nextTick();

      expect(idleQueues(store)).toEqual([[1, 2]]);
    });

    it('P17: re-queues the current candidates when the document becomes visible again', () => {
      const store = buildStore();
      mountList(store, { rows: [row(1), row(2)] });

      setVisibility('hidden');

      expect(idleQueues(store)).toEqual([[1, 2]]);

      setVisibility('visible');

      expect(idleQueues(store)).toEqual([
        [1, 2],
        [1, 2],
      ]);
    });

    it('a visible document with no candidates queues nothing', () => {
      const store = buildStore();
      mountList(store, { rows: [row(1, { unread_count: 0 })] });

      setVisibility('visible');

      expect(store.dispatch).not.toHaveBeenCalled();
    });

    it('stops listening for visibility on unmount', () => {
      const store = buildStore();
      const { wrapper } = mountList(store, { rows: [row(1)] });

      wrapper.unmount();
      setVisibility('visible');

      expect(idleQueues(store)).toEqual([[1]]);
    });
  });

  it('flag off: neither pointerdown, hover nor idle dispatches', async () => {
    const store = buildStore({ enabled: false });
    const { handlers } = mountCard(store);
    const { rows } = mountList(store, { rows: [row(1), row(2)] });

    handlers.onPointerDown(pointer());
    handlers.onPointerDown(pointer({ pointerType: 'touch' }));
    handlers.onPointerEnter(pointer());
    vi.advanceTimersByTime(1000);
    handlers.onPointerLeave();
    rows.value = [row(3), row(1), row(2)];
    await nextTick();
    setVisibility('visible');

    expect(vi.getTimerCount()).toBe(0);
    expect(store.dispatch).not.toHaveBeenCalled();
  });
});
