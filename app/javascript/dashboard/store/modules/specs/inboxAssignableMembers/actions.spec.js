import axios from 'axios';
import { actions, types } from '../../inboxAssignableAgents';
import agentsData from './fixtures';
import {
  assignableAgentsMemo,
  FIVE_MINUTES_MS,
} from '../../../../helper/ttlMemo';

const commit = vi.fn();
global.axios = axios;
vi.mock('axios');

describe('#actions', () => {
  describe('#fetch', () => {
    it('sends correct actions if API is success', async () => {
      axios.get.mockResolvedValue({
        data: { payload: agentsData },
      });
      await actions.fetch({ commit }, [1]);
      expect(commit.mock.calls).toEqual([
        [types.SET_INBOX_ASSIGNABLE_AGENTS_UI_FLAG, { isFetching: true }],
        [
          types.SET_INBOX_ASSIGNABLE_AGENTS,
          { inboxId: '1', members: agentsData },
        ],
        [types.SET_INBOX_ASSIGNABLE_AGENTS_UI_FLAG, { isFetching: false }],
      ]);
    });
    it('sends correct actions if API is error', async () => {
      axios.get.mockRejectedValue({ message: 'Incorrect header' });
      await expect(actions.fetch({ commit }, { inboxId: 1 })).rejects.toThrow(
        Error
      );
      expect(commit.mock.calls).toEqual([
        [types.SET_INBOX_ASSIGNABLE_AGENTS_UI_FLAG, { isFetching: true }],
        [types.SET_INBOX_ASSIGNABLE_AGENTS_UI_FLAG, { isFetching: false }],
      ]);
    });
  });

  describe('#fetchCached', () => {
    const buildContext = (
      state = { records: {} },
      { storesRecords = true } = {}
    ) => ({
      state,
      dispatch: vi.fn(async (_, inboxIds) => {
        if (storesRecords) {
          state.records = {
            ...state.records,
            [inboxIds.join(',')]: [...agentsData],
          };
        }
      }),
    });

    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-04T10:00:00Z'));
      assignableAgentsMemo.clear();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('dispatches fetch once for two calls within 5 min', async () => {
      const context = buildContext();
      await actions.fetchCached(context, [1]);
      vi.advanceTimersByTime(FIVE_MINUTES_MS - 1);
      await actions.fetchCached(context, [1]);
      expect(context.dispatch).toHaveBeenCalledTimes(1);
      expect(context.dispatch).toHaveBeenCalledWith('fetch', [1]);
    });

    it('fetches again at 300000 ms', async () => {
      const context = buildContext();
      await actions.fetchCached(context, [1]);
      vi.advanceTimersByTime(FIVE_MINUTES_MS);
      await actions.fetchCached(context, [1]);
      expect(context.dispatch).toHaveBeenCalledTimes(2);
    });

    it('keys the memo by the joined inbox ids', async () => {
      const context = buildContext();
      await actions.fetchCached(context, [1, 2]);
      expect(assignableAgentsMemo.isFresh('1,2')).toBe(true);
      expect(assignableAgentsMemo.isFresh('1')).toBe(false);
    });

    it('does not mark when fetch rejects', async () => {
      const context = buildContext();
      context.dispatch.mockRejectedValueOnce(new Error('boom'));
      await expect(actions.fetchCached(context, [1])).rejects.toThrow('boom');
      expect(assignableAgentsMemo.isFresh('1')).toBe(false);
      await actions.fetchCached(context, [1]);
      expect(context.dispatch).toHaveBeenCalledTimes(2);
    });

    it('does not mark when fetch resolved without storing records', async () => {
      const context = buildContext(undefined, { storesRecords: false });
      await actions.fetchCached(context, [1]);
      expect(assignableAgentsMemo.isFresh('1')).toBe(false);
    });

    it('does not mark when a refresh after the TTL resolved leaving the stale record', async () => {
      const context = buildContext();
      await actions.fetchCached(context, [1]);
      vi.advanceTimersByTime(FIVE_MINUTES_MS);
      context.dispatch.mockImplementationOnce(async () => {});
      await actions.fetchCached(context, [1]);
      expect(assignableAgentsMemo.isFresh('1')).toBe(false);
      await actions.fetchCached(context, [1]);
      expect(context.dispatch).toHaveBeenCalledTimes(3);
    });
  });
});
