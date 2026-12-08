const BUDGET_WINDOW_MS = 60000;

const STARTED = 'started';
const SKIPPED = 'skipped';
const BUSY = 'busy';
const SPENT = 'spent';

/**
 * Schedules `callback` when the browser is idle, or in a timeout where
 * `requestIdleCallback` is missing (Safari).
 *
 * @param {Function} callback
 */
const requestIdleDefault = callback => {
  if (typeof window.requestIdleCallback === 'function') {
    window.requestIdleCallback(callback);
  } else {
    setTimeout(callback, 0);
  }
};

/**
 * Creates the scheduler of thread preloads (spec B3). It starts at most
 * `maxConcurrent` runs at once and at most `maxPerMinute` runs in any 60 s.
 * An id that `shouldRun` rejects is skipped and counts against neither limit.
 *
 * - `request(id)` starts a run at once, or returns false; it never queues,
 *   and starts nothing in a hidden document (a hover that ends after the tab
 *   was hidden).
 * - `queueIdle(ids)` replaces the idle queue and schedules an idle tick. While
 *   the document is visible, a tick starts queued ids until a run is refused:
 *   with every slot taken it waits for a run to settle and ticks again; with
 *   the budget spent, or in a hidden document, the queue is dropped.
 * - `reset()` drops the idle queue, the slots and the budget; runs still in
 *   flight no longer count.
 *
 * Errors of a run are swallowed.
 *
 * @param {Object} options
 * @param {(id: number) => Promise} options.run - preloads a conversation
 * @param {(id: number) => boolean} [options.shouldRun] - whether an id still needs a run
 * @param {() => number} [options.now] - ms
 * @param {(callback: Function) => void} [options.requestIdle]
 * @param {() => boolean} [options.isVisible]
 * @param {number} [options.maxConcurrent]
 * @param {number} [options.maxPerMinute]
 * @returns {{request: (id: number) => boolean, queueIdle: (ids: number[]) => void, reset: () => void}}
 */
export const createThreadPreloader = ({
  run,
  shouldRun = () => true,
  now = () => Date.now(),
  requestIdle = requestIdleDefault,
  isVisible = () => document.visibilityState === 'visible',
  maxConcurrent = 2,
  maxPerMinute = 20,
}) => {
  let generation = 0;
  let active = 0;
  let startedAt = [];
  let queue = [];
  let isTickScheduled = false;

  const isBudgetSpent = () => {
    const since = now() - BUDGET_WINDOW_MS;
    startedAt = startedAt.filter(at => at > since);
    return startedAt.length >= maxPerMinute;
  };

  let scheduleTick;

  const start = id => {
    const runGeneration = generation;
    active += 1;
    startedAt.push(now());
    const settle = () => {
      if (runGeneration !== generation) return;
      active -= 1;
      scheduleTick();
    };
    new Promise(resolve => {
      resolve(run(id));
    }).then(settle, settle);
  };

  const tryStart = id => {
    if (active >= maxConcurrent) return BUSY;
    if (isBudgetSpent()) return SPENT;
    if (!shouldRun(id)) return SKIPPED;
    start(id);
    return STARTED;
  };

  const tick = () => {
    isTickScheduled = false;
    if (!isVisible()) {
      queue = [];
      return;
    }
    while (queue.length) {
      const result = tryStart(queue[0]);
      if (result === BUSY) return;
      if (result === SPENT) {
        queue = [];
        return;
      }
      queue.shift();
    }
  };

  scheduleTick = () => {
    if (isTickScheduled || !queue.length) return;
    isTickScheduled = true;
    requestIdle(tick);
  };

  return {
    request: id => isVisible() && tryStart(id) === STARTED,
    queueIdle: ids => {
      queue = [...new Set(ids)];
      scheduleTick();
    },
    reset: () => {
      generation += 1;
      active = 0;
      startedAt = [];
      queue = [];
    },
  };
};
