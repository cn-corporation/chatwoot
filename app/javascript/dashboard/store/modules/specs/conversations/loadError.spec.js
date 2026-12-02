import axios from 'axios';
import actions from '../../conversations/actions';
import { buildConversationList } from '../../conversations/helpers/actionHelpers';
import types from '../../../mutation-types';

global.axios = axios;
vi.mock('axios');

const buildContext = (hasLoadError = false) => ({
  commit: vi.fn(),
  dispatch: vi.fn(),
  state: {
    conversationFilters: { assigneeType: 'resolved', page: 135 },
  },
  rootGetters: {
    'conversationPage/hasLoadError': () => hasLoadError,
    'conversationPage/getGeneration': 7,
  },
});

describe('conversation list page failures', () => {
  beforeEach(() => {
    axios.get.mockReset();
    axios.post.mockReset();
  });

  describe('#fetchAllConversations', () => {
    it('records the failure for the filter and stops loading', async () => {
      axios.get.mockRejectedValue(new Error('500'));
      const ctx = buildContext();
      await actions.fetchAllConversations(ctx);
      expect(ctx.commit).toHaveBeenCalledWith(types.CLEAR_LIST_LOADING_STATUS);
      expect(ctx.dispatch).toHaveBeenCalledWith(
        'conversationPage/setLoadError',
        { filter: 'resolved', generation: 7 },
        { root: true }
      );
    });

    it('does not call the API again while the filter is in the failed state', async () => {
      const ctx = buildContext(true);
      await actions.fetchAllConversations(ctx);
      await actions.fetchAllConversations(ctx, { retry: false });
      expect(axios.get).not.toHaveBeenCalled();
      expect(ctx.commit).not.toHaveBeenCalled();
    });

    it('requests the same page once more when retry is explicit', async () => {
      axios.get.mockRejectedValue(new Error('500'));
      const ctx = buildContext(true);
      await actions.fetchAllConversations(ctx, { retry: true });
      expect(axios.get).toHaveBeenCalledTimes(1);
      expect(axios.get.mock.calls[0][1].params.page).toBe(135);
    });

    it('a simulated tight loop issues exactly one request after the first failure', async () => {
      axios.get.mockRejectedValue(new Error('500'));
      let failed = false;
      const ctx = buildContext();
      ctx.rootGetters = { 'conversationPage/hasLoadError': () => failed };
      ctx.dispatch = vi.fn(name => {
        if (name === 'conversationPage/setLoadError') failed = true;
      });
      for (let i = 0; i < 10; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await actions.fetchAllConversations(ctx);
      }
      expect(axios.get).toHaveBeenCalledTimes(1);
    });
  });

  describe('#fetchFilteredConversations', () => {
    it('records the failure under appliedFilters and blocks automatic repeats', async () => {
      axios.post.mockRejectedValue(new Error('500'));
      const ctx = buildContext();
      await actions.fetchFilteredConversations(ctx, { queryData: {}, page: 2 });
      expect(ctx.dispatch).toHaveBeenCalledWith(
        'conversationPage/setLoadError',
        { filter: 'appliedFilters', generation: 7 },
        { root: true }
      );
      const blocked = buildContext(true);
      await actions.fetchFilteredConversations(blocked, {
        queryData: {},
        page: 2,
      });
      expect(axios.post).toHaveBeenCalledTimes(1);
    });

    it('retries when retry is true', async () => {
      axios.post.mockRejectedValue(new Error('500'));
      const ctx = buildContext(true);
      await actions.fetchFilteredConversations(ctx, {
        queryData: {},
        page: 2,
        retry: true,
      });
      expect(axios.post).toHaveBeenCalledTimes(1);
    });
  });

  describe('successful loads', () => {
    it('clear the error for the filter and advance the page', () => {
      const context = { commit: vi.fn(), dispatch: vi.fn() };
      buildConversationList(
        context,
        { page: 3 },
        { payload: [{ id: 1, meta: { sender: {} } }], meta: {} },
        'resolved'
      );
      expect(context.dispatch).toHaveBeenCalledWith(
        'conversationPage/clearLoadError',
        { filter: 'resolved' },
        { root: true }
      );
      expect(context.dispatch).toHaveBeenCalledWith(
        'conversationPage/setCurrentPage',
        { filter: 'resolved', page: 3 },
        { root: true }
      );
    });
  });
});
