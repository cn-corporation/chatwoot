import { MESSAGE_STATUS } from 'shared/constants/messages';

/**
 * Tells whether a message exists only in this tab: a pending message with a
 * temporary id, a numeric message being resent (`progress`), or a send that
 * failed in this tab (`failed` with the client `meta`). A message the server
 * marked failed carries no `meta` and counts as confirmed.
 *
 * @param {Object} message
 * @returns {boolean}
 */
export const isLocalMessage = message =>
  typeof message.id !== 'number' ||
  message.status === MESSAGE_STATUS.PROGRESS ||
  (message.status === MESSAGE_STATUS.FAILED && message.meta !== undefined);

/**
 * Returns the highest id among the confirmed messages of a window.
 *
 * @param {Array<Object>} messages - window messages
 * @returns {number|undefined} undefined when no message is confirmed
 */
export const newestConfirmedId = messages =>
  messages.reduce(
    (newest, message) =>
      !isLocalMessage(message) && (newest === undefined || message.id > newest)
        ? message.id
        : newest,
    undefined
  );

/**
 * Returns the lowest id among the confirmed messages of a window.
 *
 * @param {Array<Object>} messages - window messages
 * @returns {number|undefined} undefined when no message is confirmed
 */
export const oldestConfirmedId = messages =>
  messages.reduce(
    (oldest, message) =>
      !isLocalMessage(message) && (oldest === undefined || message.id < oldest)
        ? message.id
        : oldest,
    undefined
  );

/**
 * Decides where a live message whose id and echo id are not in the window
 * belongs, so the window stays in id order:
 * - `append`: a non-numeric id, a window without confirmed messages, or an id
 *   newer than the newest confirmed one;
 * - `ignore`: an id older than the oldest confirmed one;
 * - `insert`: otherwise, before the first message with a greater numeric id.
 *   Local numeric messages count here, but not for the newest and oldest ids.
 *
 * @param {Array<Object>} messages - window messages
 * @param {Object} message - incoming message
 * @returns {{action: 'append'}|{action: 'ignore'}|{action: 'insert', index: number}}
 */
export const placeIncomingMessage = (messages, message) => {
  const { id } = message;
  const newest = newestConfirmedId(messages);
  if (typeof id !== 'number' || newest === undefined || id > newest) {
    return { action: 'append' };
  }
  if (id < oldestConfirmedId(messages)) {
    return { action: 'ignore' };
  }
  return {
    action: 'insert',
    index: messages.findIndex(m => typeof m.id === 'number' && m.id > id),
  };
};

export const LATEST_PAGE_SIZE = 20;

export const RECONCILE_FRESH_MS = 5000;

export const TRIM_WINDOW_TO = 100;

export const WINDOW_KEYS = [
  'messages',
  'dataFetched',
  'allMessagesLoaded',
  'windowEpoch',
  'windowReconciledAt',
  'windowStale',
];

/**
 * Orders messages by id, ascending.
 *
 * @param {Object} a
 * @param {Object} b
 * @returns {number}
 */
export const byId = (a, b) => a.id - b.id;

const fingerprint = message =>
  JSON.stringify([
    message.content,
    message.status,
    message.content_attributes,
    (message.attachments || []).map(attachment => attachment.id),
  ]);

/**
 * Tells whether `candidate` is a newer copy of the same message than
 * `current`. When both carry `updated_at`, the later one wins; on a tie, or
 * when either lacks it, any difference in content, status,
 * content_attributes or attachment ids counts as newer.
 *
 * @param {Object} candidate
 * @param {Object} current
 * @returns {boolean}
 */
export const isNewerVersion = (candidate, current) => {
  const candidateAt = Date.parse(candidate.updated_at);
  const currentAt = Date.parse(current.updated_at);
  if (
    !Number.isNaN(candidateAt) &&
    !Number.isNaN(currentAt) &&
    candidateAt !== currentAt
  ) {
    return candidateAt > currentAt;
  }
  return fingerprint(candidate) !== fingerprint(current);
};

/**
 * Replaces a window with the latest page. It keeps the local messages, the
 * confirmed messages newer than the page, the messages in `keepIds` (delivered
 * live while the page was requested) that are not below the page, and the
 * pending messages that the page does not echo; those stay at the tail. A
 * kept message below the page would leave a hole under it, so none is kept.
 *
 * @param {Array<Object>} messages - window messages
 * @param {Array<Object>} page - latest page, sorted by id
 * @param {Object} [options]
 * @param {Set<number>} [options.keepIds] - ids delivered live
 * @returns {Array<Object>}
 */
export const replaceWithPage = (
  messages,
  page,
  { keepIds = new Set() } = {}
) => {
  const minId = page.length ? page[0].id : -Infinity;
  const maxId = page.length ? page[page.length - 1].id : Infinity;
  const echoed = new Set(page.map(m => m.echo_id).filter(Boolean));
  const pageIds = new Set(page.map(m => m.id));
  const numericKept = messages.filter(
    m =>
      typeof m.id === 'number' &&
      !pageIds.has(m.id) &&
      (isLocalMessage(m) ||
        m.id > maxId ||
        (keepIds.has(m.id) && m.id >= minId))
  );
  const pendingTail = messages.filter(
    m => typeof m.id !== 'number' && !echoed.has(m.id)
  );
  return [...[...page, ...numericKept].sort(byId), ...pendingTail];
};

/**
 * Merges the latest page into a window (spec B2):
 * - an empty page, or a window whose newest confirmed id is below the page,
 *   replaces the window (see replaceWithPage);
 * - otherwise a page message replaces its window copy when it is a newer
 *   version, and new ids are inserted in id order;
 * - a confirmed message inside the page's id range that the page lacks is
 *   removed, unless its id is in `keepIds` (delivered live while the page was
 *   requested). A page shorter than LATEST_PAGE_SIZE is the whole history, so
 *   its range starts at the beginning;
 * - local messages are kept in place, and pending messages the page does not
 *   echo stay at the tail.
 *
 * @param {Array<Object>} messages - window messages
 * @param {Array<Object>} page - latest page, sorted by id
 * @param {Object} [options]
 * @param {Set<number>} [options.keepIds] - ids rule 3 must not remove
 * @returns {{messages: Array<Object>, replaced: boolean}}
 */
export const mergeLatestPage = (
  messages,
  page,
  { keepIds = new Set() } = {}
) => {
  const newest = newestConfirmedId(messages);
  if (!page.length || newest === undefined || newest < page[0].id) {
    return {
      messages: replaceWithPage(messages, page, { keepIds }),
      replaced: true,
    };
  }
  const minId = page.length < LATEST_PAGE_SIZE ? -Infinity : page[0].id;
  const maxId = page[page.length - 1].id;
  const pageById = new Map(page.map(m => [m.id, m]));
  const echoed = new Set(page.map(m => m.echo_id).filter(Boolean));
  const kept = messages
    .filter(m => typeof m.id === 'number')
    .map(m => {
      if (isLocalMessage(m)) return m;
      const fresh = pageById.get(m.id);
      if (fresh) return isNewerVersion(fresh, m) ? fresh : m;
      return m.id < minId || m.id > maxId || keepIds.has(m.id) ? m : null;
    })
    .filter(Boolean);
  const keptIds = new Set(kept.map(m => m.id));
  const added = page.filter(m => !keptIds.has(m.id));
  const pendingTail = messages.filter(
    m => typeof m.id !== 'number' && !echoed.has(m.id)
  );
  return {
    messages: [...[...kept, ...added].sort(byId), ...pendingTail],
    replaced: false,
  };
};

/**
 * Returns the window fields of a row that are set, to carry them onto a
 * fresh copy of the row.
 *
 * @param {Object} row - stored conversation
 * @returns {Object}
 */
export const pickWindow = row =>
  Object.fromEntries(
    WINDOW_KEYS.filter(key => row[key] !== undefined).map(key => [
      key,
      row[key],
    ])
  );

/**
 * Returns the fields that drop a row's window: the messages become the
 * event's last messages, or else the last confirmed message, followed by the
 * pending messages; every other window field is cleared.
 *
 * @param {Object} row - stored conversation
 * @param {Array<Object>} [lastMessages] - `messages` of a conversation event
 * @returns {Object} fields to assign to the row
 */
export const dropWindow = (row, lastMessages) => {
  const newest = newestConfirmedId(row.messages);
  const last =
    lastMessages ??
    row.messages.filter(m => !isLocalMessage(m) && m.id === newest);
  const pending = row.messages.filter(m => typeof m.id !== 'number');
  return {
    ...Object.fromEntries(WINDOW_KEYS.map(key => [key, undefined])),
    messages: [...last, ...pending],
  };
};

/**
 * Tells whether a window was reconciled less than RECONCILE_FRESH_MS ago and
 * is not known to be stale, so opening it needs no request.
 *
 * @param {Object} row - stored conversation
 * @param {number} [now] - ms
 * @returns {boolean}
 */
export const isReconcileFresh = (row, now = Date.now()) =>
  row.dataFetched === true &&
  !row.windowStale &&
  now - row.windowReconciledAt < RECONCILE_FRESH_MS;

/**
 * Tells whether a conversation event invalidates a row's window (spec B7): the
 * conversation entered retention, or its workflow epoch differs from the
 * window's. An unknown epoch on either side does not count.
 *
 * @param {Object} row - stored conversation
 * @param {Object} event - conversation event payload
 * @returns {boolean}
 */
export const isWindowInvalidatedBy = (row, event) =>
  row.dataFetched === true &&
  (event.retention_active === true ||
    (event.workflow_epoch !== undefined &&
      row.windowEpoch !== undefined &&
      event.workflow_epoch !== row.windowEpoch));

/**
 * Tells whether a conversation event outdates what is cached for a row that
 * has no window, such as its gallery attachments: the conversation entered
 * retention, or its workflow epoch differs from the one of the last event the
 * row saw. An unknown epoch on either side does not count. Rows with a window
 * are judged by isWindowInvalidatedBy.
 *
 * @param {Object} row - stored conversation
 * @param {Object} event - conversation event payload
 * @returns {boolean}
 */
export const isWindowlessRowInvalidatedBy = (row, event) =>
  row.dataFetched !== true &&
  (event.retention_active === true ||
    (event.workflow_epoch !== undefined &&
      row.workflow_epoch !== undefined &&
      event.workflow_epoch !== row.workflow_epoch));

/**
 * Returns the fresh copy of a row from a list page with the window of the
 * stored row (spec B1). When the stored row has a window and the fresh row's
 * last message is newer than the window's newest confirmed message, the
 * window is marked stale; the fresh message is not spliced in, which would
 * hide the gap before it.
 *
 * @param {Object} fresh - row from a list page
 * @param {Object} existing - stored row with the same id
 * @returns {Object}
 */
export const carryWindow = (fresh, existing) => {
  const freshNewest = Math.max(
    fresh.messages?.at(-1)?.id ?? 0,
    fresh.last_non_activity_message?.id ?? 0
  );
  const isStale =
    existing.dataFetched === true &&
    freshNewest > (newestConfirmedId(existing.messages) ?? 0);
  return {
    ...fresh,
    ...pickWindow(existing),
    ...(isStale && { windowStale: true }),
  };
};

/**
 * Trims a window to its newest `max` confirmed messages, keeping every local
 * message in place.
 *
 * @param {Array<Object>} messages - window messages
 * @param {number} [max]
 * @returns {{messages: Array<Object>, trimmed: boolean}} `messages` is the
 *   given array when nothing was trimmed
 */
export const trimWindow = (messages, max = TRIM_WINDOW_TO) => {
  const confirmedIds = messages
    .filter(m => !isLocalMessage(m))
    .map(m => m.id)
    .sort((a, b) => b - a);
  if (confirmedIds.length <= max) return { messages, trimmed: false };
  const oldestKept = confirmedIds[max - 1];
  return {
    messages: messages.filter(m => isLocalMessage(m) || m.id >= oldestKept),
    trimmed: true,
  };
};

export const IDLE_PRELOAD_LIMIT = 6;

/**
 * Tells whether a row needs a preload (spec B3): it has no window, or its
 * window is stale.
 *
 * @param {Object} row - stored conversation
 * @returns {boolean}
 */
export const needsPreload = row =>
  row.dataFetched !== true || row.windowStale === true;

/**
 * Returns the ids of the rows to preload at idle (spec B3c). Of the first
 * `limit` rows that are unread or waiting for a reply, in display order and
 * without the selected row, it returns those that need a preload. A row whose
 * window is up to date keeps its place among the first `limit`, so a preload
 * that lands does not pull in the next row.
 *
 * @param {Array<Object>} rows - rows of the list, in display order
 * @param {number|null} selectedChatId
 * @param {number} [limit]
 * @returns {number[]}
 */
export const selectIdlePreloadCandidates = (
  rows,
  selectedChatId,
  limit = IDLE_PRELOAD_LIMIT
) =>
  rows
    .filter(
      row =>
        row.id !== selectedChatId &&
        (row.unread_count > 0 || row.waiting_since > 0)
    )
    .slice(0, limit)
    .filter(needsPreload)
    .map(row => row.id);
