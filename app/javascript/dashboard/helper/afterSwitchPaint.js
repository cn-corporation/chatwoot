const IDLE_TIMEOUT_MS = 500;

/**
 * Runs `fn` after the browser painted the next frame and went idle.
 * Falls back to `setTimeout(fn, 0)` where `requestIdleCallback` is missing.
 * @param {() => void} fn
 * @returns {() => void} Cancels whichever stage is still pending.
 */
export const afterSwitchPaint = fn => {
  let frameId = null;
  let idleId = null;
  let timeoutId = null;

  frameId = window.requestAnimationFrame(() => {
    frameId = null;
    if (typeof window.requestIdleCallback === 'function') {
      idleId = window.requestIdleCallback(fn, { timeout: IDLE_TIMEOUT_MS });
    } else {
      timeoutId = setTimeout(fn, 0);
    }
  });

  return () => {
    if (frameId !== null) window.cancelAnimationFrame(frameId);
    if (idleId !== null) window.cancelIdleCallback(idleId);
    if (timeoutId !== null) clearTimeout(timeoutId);
    frameId = null;
    idleId = null;
    timeoutId = null;
  };
};
