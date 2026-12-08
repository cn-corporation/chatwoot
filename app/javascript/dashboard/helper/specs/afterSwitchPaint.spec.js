import { afterSwitchPaint } from '../afterSwitchPaint';

describe('afterSwitchPaint', () => {
  let frameCallbacks;
  let idleCallbacks;

  beforeEach(() => {
    frameCallbacks = new Map();
    idleCallbacks = new Map();
    let nextId = 1;
    window.requestAnimationFrame = vi.fn(cb => {
      frameCallbacks.set(nextId, cb);
      nextId += 1;
      return nextId - 1;
    });
    window.cancelAnimationFrame = vi.fn(id => frameCallbacks.delete(id));
    window.requestIdleCallback = vi.fn((cb, options) => {
      idleCallbacks.set(nextId, { cb, options });
      nextId += 1;
      return nextId - 1;
    });
    window.cancelIdleCallback = vi.fn(id => idleCallbacks.delete(id));
  });

  afterEach(() => {
    delete window.requestAnimationFrame;
    delete window.cancelAnimationFrame;
    delete window.requestIdleCallback;
    delete window.cancelIdleCallback;
    vi.useRealTimers();
  });

  const runFrames = () => {
    const pending = [...frameCallbacks.values()];
    frameCallbacks.clear();
    pending.forEach(cb => cb());
  };

  const runIdle = () => {
    const pending = [...idleCallbacks.values()];
    idleCallbacks.clear();
    pending.forEach(({ cb }) => cb());
  };

  it('does not run synchronously', () => {
    const fn = vi.fn();
    afterSwitchPaint(fn);
    expect(fn).not.toHaveBeenCalled();
    expect(window.requestAnimationFrame).toHaveBeenCalledTimes(1);
  });

  it('runs after rAF then rIC with { timeout: 500 }', () => {
    const fn = vi.fn();
    afterSwitchPaint(fn);

    runFrames();
    expect(fn).not.toHaveBeenCalled();
    expect(window.requestIdleCallback).toHaveBeenCalledWith(fn, {
      timeout: 500,
    });

    runIdle();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('cancel before rAF prevents the call', () => {
    const fn = vi.fn();
    const cancel = afterSwitchPaint(fn);

    cancel();
    runFrames();
    runIdle();

    expect(fn).not.toHaveBeenCalled();
    expect(window.requestIdleCallback).not.toHaveBeenCalled();
  });

  it('cancel between rAF and rIC prevents the call', () => {
    const fn = vi.fn();
    const cancel = afterSwitchPaint(fn);

    runFrames();
    cancel();
    runIdle();

    expect(window.cancelIdleCallback).toHaveBeenCalledTimes(1);
    expect(fn).not.toHaveBeenCalled();
  });

  it('falls back to setTimeout without requestIdleCallback', () => {
    vi.useFakeTimers();
    delete window.requestIdleCallback;
    const fn = vi.fn();
    afterSwitchPaint(fn);

    runFrames();
    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(0);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('cancel stops the setTimeout fallback', () => {
    vi.useFakeTimers();
    delete window.requestIdleCallback;
    const fn = vi.fn();
    const cancel = afterSwitchPaint(fn);

    runFrames();
    cancel();
    vi.advanceTimersByTime(10);
    expect(fn).not.toHaveBeenCalled();
  });
});
