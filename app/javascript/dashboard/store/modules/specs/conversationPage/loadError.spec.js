import * as types from '../../../mutation-types';
import { getters, mutations, actions } from '../../conversationPage';

describe('conversationPage load error', () => {
  it('flags a filter as failed and reports it through the getter', () => {
    const state = { loadError: {} };
    mutations[types.default.SET_CONVERSATION_LOAD_ERROR](state, {
      filter: 'resolved',
    });
    expect(getters.hasLoadError(state)('resolved')).toBe(true);
    expect(getters.hasLoadError(state)('all')).toBe(false);
  });

  it('clears the flag for one filter only', () => {
    const state = { loadError: { resolved: true, all: true } };
    mutations[types.default.CLEAR_CONVERSATION_LOAD_ERROR](state, {
      filter: 'resolved',
    });
    expect(getters.hasLoadError(state)('resolved')).toBe(false);
    expect(getters.hasLoadError(state)('all')).toBe(true);
  });

  it('resets all errors when the page state is cleared on filter or tab change', () => {
    const state = { loadError: { resolved: true, all: true } };
    mutations[types.default.CLEAR_CONVERSATION_PAGE](state);
    expect(state.loadError).toEqual({});
  });

  it('dispatches the mutations through actions', () => {
    const commit = vi.fn();
    actions.setLoadError({ commit }, { filter: 'all' });
    actions.clearLoadError({ commit }, { filter: 'all' });
    expect(commit.mock.calls).toEqual([
      [types.default.SET_CONVERSATION_LOAD_ERROR, { filter: 'all' }],
      [types.default.CLEAR_CONVERSATION_LOAD_ERROR, { filter: 'all' }],
    ]);
  });

  describe('request generation', () => {
    it('bumps the generation whenever the page state is reset', () => {
      const state = { loadError: {}, generation: 4 };
      mutations[types.default.CLEAR_CONVERSATION_PAGE](state);
      expect(getters.getGeneration(state)).toBe(5);
    });

    it('ignores an error from a request started before the last reset', () => {
      const commit = vi.fn();
      actions.setLoadError(
        { commit, state: { generation: 5 } },
        { filter: 'all', generation: 4 }
      );
      expect(commit).not.toHaveBeenCalled();
    });

    it('records an error from a request of the current generation', () => {
      const commit = vi.fn();
      actions.setLoadError(
        { commit, state: { generation: 5 } },
        { filter: 'all', generation: 5 }
      );
      expect(commit).toHaveBeenCalledWith(
        types.default.SET_CONVERSATION_LOAD_ERROR,
        { filter: 'all' }
      );
    });
  });
});
