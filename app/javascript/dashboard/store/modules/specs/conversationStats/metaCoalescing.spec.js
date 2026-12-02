import axios from 'axios';
import { actions, resetMetaScheduler } from '../../conversationStats';
import types from '../../../mutation-types';

global.axios = axios;
vi.mock('axios');

describe('conversationStats/get coalescing', () => {
  const commit = vi.fn();
  const meta = { data: { meta: { mine_count: 1 } } };

  beforeEach(() => {
    vi.useFakeTimers();
    resetMetaScheduler();
    commit.mockClear();
    axios.get.mockReset();
    axios.get.mockResolvedValue(meta);
  });

  afterEach(() => {
    resetMetaScheduler();
    vi.useRealTimers();
  });

  it('collapses a burst of calls into one request with the latest params', async () => {
    for (let i = 0; i < 50; i += 1) {
      actions.get({ commit, state: { allCount: 0 } }, { status: `s${i}` });
    }
    await vi.advanceTimersByTimeAsync(10000);
    expect(axios.get).toHaveBeenCalledTimes(1);
    expect(axios.get.mock.calls[0][1].params.status).toBe('s49');
    expect(commit).toHaveBeenCalledWith(types.SET_CONV_TAB_META, {
      mine_count: 1,
    });
  });

  it('issues at most one request per interval under a sustained stream of events', async () => {
    for (let t = 0; t < 30000; t += 100) {
      actions.get({ commit, state: { allCount: 0 } }, {});
      // eslint-disable-next-line no-await-in-loop
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(axios.get.mock.calls.length).toBeLessThanOrEqual(11);
    expect(axios.get.mock.calls.length).toBeGreaterThanOrEqual(9);
  });

  it('never leaves counters stale longer than the interval', async () => {
    actions.get({ commit, state: { allCount: 0 } }, {});
    await vi.advanceTimersByTimeAsync(0);
    expect(axios.get).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    actions.get({ commit, state: { allCount: 0 } }, {});
    await vi.advanceTimersByTimeAsync(1999);
    expect(axios.get).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2);
    expect(axios.get).toHaveBeenCalledTimes(2);
  });

  it('uses the same 3 s interval regardless of all_count', async () => {
    actions.get({ commit, state: { allCount: 0 } }, {});
    await vi.advanceTimersByTimeAsync(0);
    actions.get({ commit, state: { allCount: 20000 } }, {});
    await vi.advanceTimersByTimeAsync(2900);
    expect(axios.get).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(axios.get).toHaveBeenCalledTimes(2);
  });

  it('does not start a second request while one is in flight', async () => {
    let resolveFirst;
    axios.get.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveFirst = resolve;
        })
    );
    actions.get({ commit, state: { allCount: 0 } }, {});
    await vi.advanceTimersByTimeAsync(0);
    actions.get({ commit, state: { allCount: 0 } }, {});
    await vi.advanceTimersByTimeAsync(20000);
    expect(axios.get).toHaveBeenCalledTimes(1);
    resolveFirst(meta);
    await vi.advanceTimersByTimeAsync(3100);
    expect(axios.get).toHaveBeenCalledTimes(2);
  });

  it('keeps going after an API error', async () => {
    axios.get.mockRejectedValueOnce(new Error('boom'));
    actions.get({ commit, state: { allCount: 0 } }, {});
    await vi.advanceTimersByTimeAsync(0);
    expect(commit).not.toHaveBeenCalled();
    actions.get({ commit, state: { allCount: 0 } }, {});
    await vi.advanceTimersByTimeAsync(3100);
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it('releases the in-flight lock when commit throws', async () => {
    const failingCommit = vi.fn(() => {
      throw new Error('commit failed');
    });
    actions.get({ commit: failingCommit, state: { allCount: 0 } }, {});
    await vi.advanceTimersByTimeAsync(0);
    expect(failingCommit).toHaveBeenCalledTimes(1);
    actions.get({ commit, state: { allCount: 0 } }, {});
    await vi.advanceTimersByTimeAsync(3100);
    expect(commit).toHaveBeenCalledTimes(1);
  });
});
