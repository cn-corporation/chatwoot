import * as types from '../mutation-types';

const state = {
  currentPage: {
    me: 0,
    unassigned: 0,
    all: 0,
    pending: 0,
    stand_by: 0,
    resolved: 0,
    appliedFilters: 0,
  },
  hasEndReached: {
    me: false,
    unassigned: false,
    all: false,
    pending: false,
    stand_by: false,
    resolved: false,
  },
  loadError: {},
  generation: 0,
};

export const getters = {
  getHasEndReached: $state => filter => {
    return $state.hasEndReached[filter];
  },
  getCurrentPageFilter: $state => filter => {
    return $state.currentPage[filter];
  },
  getCurrentPage: $state => {
    return $state.currentPage;
  },
  getGeneration: $state => $state.generation,
  hasLoadError: $state => filter => {
    return Boolean($state.loadError?.[filter]);
  },
};

export const actions = {
  setCurrentPage({ commit }, { filter, page }) {
    commit(types.default.SET_CURRENT_PAGE, { filter, page });
  },
  setEndReached({ commit }, { filter }) {
    commit(types.default.SET_CONVERSATION_END_REACHED, { filter });
  },
  setLoadError({ commit, state: $state }, { filter, generation }) {
    if (generation !== undefined && generation !== $state.generation) return;
    commit(types.default.SET_CONVERSATION_LOAD_ERROR, { filter });
  },
  clearLoadError({ commit }, { filter }) {
    commit(types.default.CLEAR_CONVERSATION_LOAD_ERROR, { filter });
  },
  reset({ commit }) {
    commit(types.default.CLEAR_CONVERSATION_PAGE);
  },
};

export const mutations = {
  [types.default.SET_CURRENT_PAGE]: ($state, { filter, page }) => {
    $state.currentPage = {
      ...$state.currentPage,
      [filter]: page,
    };
  },
  [types.default.SET_CONVERSATION_END_REACHED]: ($state, { filter }) => {
    if (filter === 'all') {
      $state.hasEndReached = {
        ...$state.hasEndReached,
        unassigned: true,
        me: true,
      };
    }
    $state.hasEndReached = {
      ...$state.hasEndReached,
      [filter]: true,
    };
  },
  [types.default.SET_CONVERSATION_LOAD_ERROR]: ($state, { filter }) => {
    $state.loadError = { ...$state.loadError, [filter]: true };
  },
  [types.default.CLEAR_CONVERSATION_LOAD_ERROR]: ($state, { filter }) => {
    if (!$state.loadError?.[filter]) return;
    $state.loadError = { ...$state.loadError, [filter]: false };
  },
  [types.default.CLEAR_CONVERSATION_PAGE]: $state => {
    $state.loadError = {};
    $state.generation = ($state.generation || 0) + 1;

    $state.currentPage = {
      me: 0,
      unassigned: 0,
      all: 0,
      pending: 0,
      stand_by: 0,
      resolved: 0,
      appliedFilters: 0,
    };

    $state.hasEndReached = {
      me: false,
      unassigned: false,
      all: false,
      pending: false,
      stand_by: false,
      resolved: false,
      appliedFilters: false,
    };
  },
};

export default {
  namespaced: true,
  state,
  getters,
  actions,
  mutations,
};
