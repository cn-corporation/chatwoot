import types from '../mutation-types';
import ConversationApi from '../../api/inbox/conversation';

const state = {
  mineCount: 0,
  unAssignedCount: 0,
  allCount: 0,
  pendingCount: 0,
  resolvedCount: 0,
  standByCount: 0,
};

export const getters = {
  getStats: $state => $state,
};

const META_MIN_INTERVAL_MS = 3000;

let metaTimer = null;
let metaInFlight = false;
let metaLastStartedAt = 0;
let metaPending = null;

/**
 * Coalesces meta refreshes. Any number of calls collapse into one trailing
 * request carrying the latest params, started at most once per 3 s regardless
 * of account size and never while a previous request is in flight. A pending
 * refresh is not postponed by newer calls, so counters are at most 3 s stale.
 */
const scheduleMetaFetch = () => {
  if (metaTimer) return;
  const wait = Math.max(
    0,
    metaLastStartedAt + META_MIN_INTERVAL_MS - Date.now()
  );
  metaTimer = setTimeout(async () => {
    metaTimer = null;
    const { commit, params } = metaPending;
    metaPending = null;
    metaInFlight = true;
    metaLastStartedAt = Date.now();
    await Promise.resolve()
      .then(() => ConversationApi.meta(params))
      .then(response => commit(types.SET_CONV_TAB_META, response.data.meta))
      .catch(() => null);
    metaInFlight = false;
    if (metaPending) scheduleMetaFetch();
  }, wait);
};

export const resetMetaScheduler = () => {
  if (metaTimer) clearTimeout(metaTimer);
  metaTimer = null;
  metaInFlight = false;
  metaLastStartedAt = 0;
  metaPending = null;
};

export const actions = {
  get: async ({ commit }, params) => {
    metaPending = { commit, params };
    if (!metaInFlight) scheduleMetaFetch();
  },
  set({ commit }, meta) {
    commit(types.SET_CONV_TAB_META, meta);
  },
};

export const mutations = {
  [types.SET_CONV_TAB_META](
    $state,
    {
      mine_count: mineCount,
      unassigned_count: unAssignedCount,
      all_count: allCount,
      pending_count: pendingCount,
      resolved_count: resolvedCount,
      stand_by_count: standByCount,
    } = {}
  ) {
    $state.mineCount = mineCount || 0;
    $state.allCount = allCount || 0;
    $state.unAssignedCount = unAssignedCount || 0;
    $state.pendingCount = pendingCount || 0;
    $state.resolvedCount = resolvedCount || 0;
    $state.standByCount = standByCount || 0;
    $state.updatedOn = new Date();
  },
};

export default {
  namespaced: true,
  state,
  getters,
  actions,
  mutations,
};
