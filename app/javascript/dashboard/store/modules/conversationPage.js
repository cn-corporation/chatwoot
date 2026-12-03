import * as types from '../mutation-types';

export const LIST_CACHE_MAX_AGE_MS = 120 * 1000;

export const OPEN_LIST_ROWS = {
  HIDDEN: 'hidden',
  CACHED: 'cached',
  CONFIRMED: 'confirmed',
};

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
  refreshedAt: {},
  openListRows: OPEN_LIST_ROWS.HIDDEN,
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
  /**
   * Tells whether the first page of a list loaded within the last
   * LIST_CACHE_MAX_AGE_MS, so the rows stored for it are recent enough to show
   * before its next first page arrives.
   *
   * @param {Object} $state
   * @returns {Function} listKey => boolean, listKey from getConversationListKey
   */
  isListRecentlyRefreshed: $state => listKey => {
    const refreshedAt = $state.refreshedAt[listKey];
    return (
      Boolean(refreshedAt) && Date.now() - refreshedAt < LIST_CACHE_MAX_AGE_MS
    );
  },
  /**
   * Tells what the rows of the list on screen rest on during this visit:
   * HIDDEN when it opened without recent cached rows and no page has loaded
   * yet, CACHED when it shows rows from the cache only, CONFIRMED once one of
   * its pages loaded.
   *
   * @param {Object} $state
   * @returns {string} one of OPEN_LIST_ROWS
   */
  getOpenListRows: $state => $state.openListRows,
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
  /**
   * Records that the first page of a list has just loaded.
   *
   * @param {Object} context
   * @param {string} listKey - from getConversationListKey
   */
  markListRefreshed({ commit }, listKey) {
    commit(types.default.SET_CONVERSATION_LIST_REFRESHED, {
      listKey,
      refreshedAt: Date.now(),
    });
  },
  /**
   * Starts a visit to another list, which shows its cached rows when
   * `fromCache` is true and otherwise waits for its first page.
   *
   * @param {Object} context
   * @param {Object} payload
   * @param {boolean} payload.fromCache - the list may show its cached rows
   */
  openList({ commit }, { fromCache }) {
    commit(
      types.default.SET_OPEN_LIST_ROWS,
      fromCache ? OPEN_LIST_ROWS.CACHED : OPEN_LIST_ROWS.HIDDEN
    );
  },
};

export const mutations = {
  [types.default.SET_CURRENT_PAGE]: ($state, { filter, page }) => {
    $state.currentPage = {
      ...$state.currentPage,
      [filter]: page,
    };
    $state.openListRows = OPEN_LIST_ROWS.CONFIRMED;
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
  [types.default.SET_CONVERSATION_LIST_REFRESHED]: (
    $state,
    { listKey, refreshedAt }
  ) => {
    $state.refreshedAt = { ...$state.refreshedAt, [listKey]: refreshedAt };
  },
  [types.default.SET_OPEN_LIST_ROWS]: ($state, openListRows) => {
    $state.openListRows = openListRows;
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
