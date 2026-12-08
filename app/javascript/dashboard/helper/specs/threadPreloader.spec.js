import { flushPromises } from '@vue/test-utils';
import { createThreadPreloader } from '../threadPreloader';

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

/**
 * Builds a preloader with an injected clock, idle scheduler and visibility.
 * Each run returns a deferred that the test settles.
 */
const setup = (options = {}) => {
  let time = 0;
  let visible = true;
  const idleCallbacks = [];
  const runs = new Map();
  const run = vi.fn(id => {
    const request = deferred();
    runs.set(id, request);
    return request.promise;
  });
  const preloader = createThreadPreloader({
    run,
    now: () => time,
    requestIdle: callback => idleCallbacks.push(callback),
    isVisible: () => visible,
    ...options,
  });
  const runIdle = () => idleCallbacks.splice(0).forEach(callback => callback());
  const settle = async id => {
    runs.get(id).resolve();
    await flushPromises();
  };
  const ranIds = () => run.mock.calls.map(([id]) => id);
  return {
    preloader,
    run,
    runIdle,
    settle,
    ranIds,
    runs,
    pendingIdle: () => idleCallbacks.length,
    setTime: at => {
      time = at;
    },
    setVisible: value => {
      visible = value;
    },
  };
};

describe('createThreadPreloader', () => {
  it('never runs more than 2 at once', async () => {
    const { preloader, ranIds, settle } = setup();

    expect(preloader.request(1)).toBe(true);
    expect(preloader.request(2)).toBe(true);
    expect(preloader.request(3)).toBe(false);
    expect(ranIds()).toEqual([1, 2]);

    await settle(1);

    expect(preloader.request(3)).toBe(true);
    expect(preloader.request(4)).toBe(false);
    expect(ranIds()).toEqual([1, 2, 3]);
  });

  it('starts at most 20 per rolling minute', async () => {
    const { preloader, ranIds, settle, setTime } = setup();

    const started = [];
    for (let id = 1; id <= 25; id += 1) {
      if (preloader.request(id)) {
        started.push(id);
        // eslint-disable-next-line no-await-in-loop
        await settle(id);
      }
    }

    expect(started).toHaveLength(20);
    expect(ranIds()).toHaveLength(20);

    setTime(59999);
    expect(preloader.request(26)).toBe(false);

    setTime(60000);
    expect(preloader.request(27)).toBe(true);
    expect(ranIds()).toHaveLength(21);
  });

  it('a request in a hidden document starts nothing', () => {
    const { preloader, ranIds, setVisible } = setup();

    setVisible(false);
    expect(preloader.request(1)).toBe(false);

    setVisible(true);
    expect(preloader.request(2)).toBe(true);
    expect(ranIds()).toEqual([2]);
  });

  it('never queues a refused request', async () => {
    const { preloader, ranIds, settle, pendingIdle } = setup();

    preloader.request(1);
    preloader.request(2);
    preloader.request(3);
    await settle(1);
    await settle(2);

    expect(ranIds()).toEqual([1, 2]);
    expect(pendingIdle()).toBe(0);
  });

  it('the idle queue drains in idle ticks and resumes after a slot frees', async () => {
    const { preloader, ranIds, settle, runIdle, pendingIdle } = setup();

    preloader.queueIdle([1, 2, 3, 4]);

    expect(ranIds()).toEqual([]);
    expect(pendingIdle()).toBe(1);

    runIdle();

    expect(ranIds()).toEqual([1, 2]);
    expect(pendingIdle()).toBe(0);

    await settle(1);

    expect(ranIds()).toEqual([1, 2]);
    expect(pendingIdle()).toBe(1);

    runIdle();

    expect(ranIds()).toEqual([1, 2, 3]);

    await settle(2);
    runIdle();

    expect(ranIds()).toEqual([1, 2, 3, 4]);

    await settle(3);
    await settle(4);

    expect(pendingIdle()).toBe(0);
  });

  it('queueIdle replaces the idle queue, drops duplicates and schedules one tick', () => {
    const { preloader, ranIds, runIdle, pendingIdle } = setup();

    preloader.queueIdle([1, 2, 3]);
    preloader.queueIdle([5, 5, 6]);

    expect(pendingIdle()).toBe(1);

    runIdle();

    expect(ranIds()).toEqual([5, 6]);
  });

  it('the idle queue is dropped when the document is hidden', async () => {
    const { preloader, ranIds, runIdle, setVisible, pendingIdle } = setup();

    preloader.queueIdle([1, 2]);
    setVisible(false);
    runIdle();

    expect(ranIds()).toEqual([]);

    setVisible(true);
    runIdle();
    await flushPromises();

    expect(ranIds()).toEqual([]);
    expect(pendingIdle()).toBe(0);
  });

  it('the idle queue waiting for a slot is dropped when the document is hidden', async () => {
    const { preloader, ranIds, runIdle, settle, setVisible, pendingIdle } =
      setup();

    preloader.request(10);
    preloader.request(11);
    preloader.queueIdle([1, 2]);
    runIdle();

    expect(ranIds()).toEqual([10, 11]);

    setVisible(false);
    await settle(10);
    runIdle();
    setVisible(true);
    await settle(11);
    runIdle();

    expect(ranIds()).toEqual([10, 11]);
    expect(pendingIdle()).toBe(0);
  });

  it('the idle queue is dropped when the budget is spent', async () => {
    const { preloader, ranIds, runIdle, settle, setTime, pendingIdle } =
      setup();

    for (let id = 1; id <= 19; id += 1) {
      preloader.request(id);
      // eslint-disable-next-line no-await-in-loop
      await settle(id);
    }
    preloader.queueIdle([30, 31, 32]);
    runIdle();

    expect(ranIds()).toHaveLength(20);
    expect(ranIds().at(-1)).toBe(30);

    await settle(30);
    setTime(60000);
    runIdle();

    expect(ranIds()).toHaveLength(20);
    expect(pendingIdle()).toBe(0);
  });

  it('a rejected run frees its slot without an unhandled rejection', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    const { preloader, ranIds, runs } = setup();

    preloader.request(1);
    preloader.request(2);
    runs.get(1).reject(new Error('Network Error'));
    await flushPromises();
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
    process.off('unhandledRejection', unhandled);

    expect(preloader.request(3)).toBe(true);
    expect(ranIds()).toEqual([1, 2, 3]);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('a run that throws frees its slot', async () => {
    const run = vi.fn(id => {
      if (id === 1) throw new Error('boom');
      return new Promise(() => {});
    });
    const { preloader } = setup({ run });

    expect(preloader.request(1)).toBe(true);
    await flushPromises();

    expect(preloader.request(2)).toBe(true);
    expect(preloader.request(3)).toBe(true);
    expect(preloader.request(4)).toBe(false);
  });

  describe('P17: ids that need no run', () => {
    it('a skipped id counts against neither concurrency nor the budget', async () => {
      const { preloader, ranIds, settle } = setup({
        shouldRun: id => id % 2 === 0,
        maxPerMinute: 2,
      });

      expect(preloader.request(1)).toBe(false);
      expect(preloader.request(2)).toBe(true);
      expect(preloader.request(3)).toBe(false);
      expect(preloader.request(4)).toBe(true);
      await settle(2);
      await settle(4);

      expect(preloader.request(6)).toBe(false);
      expect(ranIds()).toEqual([2, 4]);
    });

    it('an idle tick skips ids that need no run and goes on', () => {
      const { preloader, ranIds, runIdle } = setup({
        shouldRun: id => id !== 1,
      });

      preloader.queueIdle([1, 2, 3]);
      runIdle();

      expect(ranIds()).toEqual([2, 3]);
    });

    it('an id is checked when it starts, not when it is queued', async () => {
      const skip = new Set();
      const { preloader, ranIds, runIdle, settle } = setup({
        shouldRun: id => !skip.has(id),
      });

      preloader.request(10);
      preloader.request(11);
      preloader.queueIdle([1, 2]);
      runIdle();
      skip.add(1);
      await settle(10);
      runIdle();

      expect(ranIds()).toEqual([10, 11, 2]);
    });
  });

  it('reset drops the idle queue, the slots and the budget', async () => {
    const { preloader, ranIds, runIdle, settle } = setup({ maxPerMinute: 3 });

    preloader.request(1);
    preloader.request(2);
    preloader.queueIdle([3, 4]);
    preloader.reset();
    runIdle();

    expect(ranIds()).toEqual([1, 2]);

    expect(preloader.request(5)).toBe(true);
    expect(preloader.request(6)).toBe(true);
    await settle(1);

    expect(preloader.request(7)).toBe(false);
  });

  describe('defaults', () => {
    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    it('runs idle work in a timeout where requestIdleCallback is missing, while the document is visible', async () => {
      vi.useFakeTimers();
      const run = vi.fn(() => Promise.resolve());
      const preloader = createThreadPreloader({ run });

      expect(window.requestIdleCallback).toBeUndefined();
      expect(document.visibilityState).toBe('visible');

      preloader.queueIdle([1]);
      expect(run).not.toHaveBeenCalled();
      vi.runAllTimers();

      expect(run).toHaveBeenCalledWith(1);
    });

    it('uses requestIdleCallback when present', () => {
      const idleCallbacks = [];
      window.requestIdleCallback = vi.fn(callback => {
        idleCallbacks.push(callback);
      });
      try {
        const run = vi.fn(() => Promise.resolve());
        const preloader = createThreadPreloader({ run });

        preloader.queueIdle([1]);
        expect(window.requestIdleCallback).toHaveBeenCalledTimes(1);
        idleCallbacks.forEach(callback => callback());

        expect(run).toHaveBeenCalledWith(1);
      } finally {
        delete window.requestIdleCallback;
      }
    });

    it('drops the idle queue in a hidden document', () => {
      vi.useFakeTimers();
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
      const run = vi.fn(() => Promise.resolve());
      const preloader = createThreadPreloader({ run });

      preloader.queueIdle([1]);
      vi.runAllTimers();

      expect(run).not.toHaveBeenCalled();
    });
  });
});
