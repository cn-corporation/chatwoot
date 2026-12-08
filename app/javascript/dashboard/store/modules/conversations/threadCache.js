import { createThreadPreloader } from 'dashboard/helper/threadPreloader';
import { needsPreload } from './threadWindow';

/**
 * Requests for the latest page in flight, by conversation id. A click joins
 * the request a preload already made.
 *
 * @type {Map<number, Promise<void>>}
 */
export const threadFlight = new Map();

export const MAX_THREAD_WINDOWS = 40;

const LIVE_MESSAGE_MEMORY_MS = 60000;

let lastReconcileSeq = 0;
const appliedReconcileSeq = new Map();
const freshPageNeeded = new Set();
const requestsInFlight = new Map();
const liveMessageAt = new Map();
const windowUsedAt = new Map();
let threadPreloader = null;

/**
 * Returns a sequence number for a new latest-page request. Numbers only grow,
 * so they order requests and drops of the same conversation.
 *
 * @returns {number}
 */
export const nextReconcileSeq = () => {
  lastReconcileSeq += 1;
  return lastReconcileSeq;
};

/**
 * Starts a latest-page request of a conversation: returns its sequence number
 * (see nextReconcileSeq) and counts the request as in flight until
 * settleReconcileRequest.
 *
 * @param {number} id - conversation id
 * @returns {number}
 */
export const startReconcileRequest = id => {
  requestsInFlight.set(id, (requestsInFlight.get(id) ?? 0) + 1);
  return nextReconcileSeq();
};

/**
 * Counts a latest-page request of a conversation as settled.
 *
 * @param {number} id - conversation id
 */
export const settleReconcileRequest = id => {
  const count = requestsInFlight.get(id) - 1;
  if (count > 0) {
    requestsInFlight.set(id, count);
  } else {
    requestsInFlight.delete(id);
  }
};

/**
 * Makes every latest-page request of a conversation made so far outdated, for
 * a window that was dropped or invalidated, and forgets the one in flight so
 * the next open sends a new request. Until a page is applied again, requests
 * for the conversation must bypass the API client's in-flight and response
 * caches, which may still hold a page from before.
 *
 * @param {number} id - conversation id
 */
export const bumpReconcileSeq = id => {
  appliedReconcileSeq.set(id, nextReconcileSeq());
  freshPageNeeded.add(id);
  threadFlight.delete(id);
};

/**
 * Tells whether the next latest-page request of a conversation must bypass
 * the API client caches, because its window was dropped or invalidated and no
 * page was applied since.
 *
 * @param {number} id - conversation id
 * @returns {boolean}
 */
export const isFreshPageNeeded = id => freshPageNeeded.has(id);

/**
 * Tells whether a page was requested before the last page applied to the
 * conversation, or before its window was last dropped.
 *
 * @param {number} id - conversation id
 * @param {number} seq - sequence number of the request
 * @returns {boolean}
 */
export const isReconcileSuperseded = (id, seq) =>
  seq < (appliedReconcileSeq.get(id) ?? 0);

/**
 * Records the request whose page was applied to the conversation; later
 * requests may use the API client caches again.
 *
 * @param {number} id - conversation id
 * @param {number} seq - sequence number of the request
 */
export const markReconcileApplied = (id, seq) => {
  appliedReconcileSeq.set(id, seq);
  freshPageNeeded.delete(id);
};

/**
 * Forgets the request bookkeeping of a conversation whose window was evicted,
 * so it does not grow with every conversation opened: the order of its
 * requests and, unless the window was stale, its fresh-page mark. A stale
 * window still needs a fresh page when it is opened again. Nothing is
 * forgotten while a request for the conversation is in flight, because its
 * page must stay outdated.
 *
 * @param {number} id - conversation id
 * @param {Object} [options]
 * @param {boolean} [options.stale] - the evicted window was stale
 */
export const forgetReconcileState = (id, { stale = false } = {}) => {
  if (requestsInFlight.has(id)) return;
  appliedReconcileSeq.delete(id);
  if (!stale) {
    freshPageNeeded.delete(id);
  }
};

/**
 * Records that a conversation's window was used: opened, left, or brought up
 * to date by a latest page.
 *
 * @param {number} id - conversation id
 * @param {number} [at] - ms
 */
export const touchWindow = (id, at = Date.now()) => {
  windowUsedAt.set(id, at);
};

/**
 * Forgets when a conversation's window was last used, for a window that was
 * dropped or a conversation that was deleted.
 *
 * @param {number} id - conversation id
 */
export const forgetWindow = id => {
  windowUsedAt.delete(id);
};

/**
 * Returns the number of conversations whose window use is remembered.
 *
 * @returns {number}
 */
export const windowUseCount = () => windowUsedAt.size;

/**
 * Returns the ids of the rows whose window must be evicted (spec B1): the
 * rows with a window past the `cap` most recently used ones. The selected
 * row counts toward the cap but is never returned; a window never used counts
 * as the least recently used. Uses remembered for conversations without a
 * window among `rows` are forgotten.
 *
 * @param {Array<Object>} rows - stored conversations
 * @param {number|null} selectedChatId
 * @param {number} [cap]
 * @returns {number[]} most recently used first
 */
export const windowIdsToEvict = (
  rows,
  selectedChatId,
  cap = MAX_THREAD_WINDOWS
) => {
  const windowedIds = rows
    .filter(row => row.dataFetched === true)
    .map(row => row.id);
  const windowed = new Set(windowedIds);
  [...windowUsedAt.keys()].forEach(id => {
    if (!windowed.has(id)) {
      windowUsedAt.delete(id);
    }
  });
  const usedAt = id =>
    id === selectedChatId ? Infinity : (windowUsedAt.get(id) ?? 0);
  return windowedIds.sort((a, b) => usedAt(b) - usedAt(a)).slice(cap);
};

/**
 * Records that a message reached a window live, now. Entries older than a
 * minute are dropped, which is longer than any request may stay in flight.
 * Entries are kept in time order, so dropping stops at the first recent one.
 *
 * @param {number|string} id - message id
 */
export const markMessageLive = id => {
  const now = Date.now();
  liveMessageAt.delete(id);
  liveMessageAt.set(id, now);
  const entries = liveMessageAt.entries();
  let entry = entries.next();
  while (!entry.done && entry.value[1] < now - LIVE_MESSAGE_MEMORY_MS) {
    liveMessageAt.delete(entry.value[0]);
    entry = entries.next();
  }
};

/**
 * Returns the ids of the messages that reached a window live at or after a
 * time, for example since a latest-page request started.
 *
 * @param {number} since - ms
 * @returns {Set<number|string>}
 */
export const liveMessageIdsSince = since =>
  new Set(
    [...liveMessageAt].filter(([, liveAt]) => liveAt >= since).map(([id]) => id)
  );

/**
 * Returns the tab's thread preloader (spec B3), created on first use for the
 * store of the given action context. A run is `reconcileThread`. A
 * conversation is skipped, without using a slot or the budget, when instant
 * switch was turned off since it was queued, or when it is not stored, is
 * selected, has a window that is up to date (see needsPreload) or has a
 * latest-page request in flight.
 *
 * @param {Object} context - dispatch and state of a conversations action
 * @returns {{request: (id: number) => boolean, queueIdle: (ids: number[]) => void, reset: () => void}}
 */
export const getThreadPreloader = ({ dispatch, state }) => {
  if (!threadPreloader) {
    threadPreloader = createThreadPreloader({
      run: id => dispatch('reconcileThread', { id }),
      shouldRun: id => {
        const row = state.allConversations.find(c => c.id === id);
        return (
          state.instantSwitch &&
          !!row &&
          id !== state.selectedChatId &&
          needsPreload(row) &&
          !threadFlight.has(id)
        );
      },
    });
  }
  return threadPreloader;
};

/**
 * Clears every thread cache: requests in flight, request order, the
 * conversations that need a fresh page, live message times, window uses and
 * the preloader, which is reset and created again on next use.
 */
export const resetThreadCache = () => {
  threadFlight.clear();
  appliedReconcileSeq.clear();
  freshPageNeeded.clear();
  requestsInFlight.clear();
  liveMessageAt.clear();
  windowUsedAt.clear();
  lastReconcileSeq = 0;
  threadPreloader?.reset();
  threadPreloader = null;
};
