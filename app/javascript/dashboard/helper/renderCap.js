export const RENDER_CAP = 40;

const numericIds = messages =>
  messages
    .filter(message => typeof message.id === 'number')
    .map(message => message.id);

/**
 * Returns the lowest id from position `index` on, so that rendering every
 * message with an id at or above it renders every message from that position
 * on, even where the ids are out of order. Returns null for a position at or
 * before the first message, where everything is rendered.
 *
 * @param {Array<number>} ids
 * @param {number} index
 * @returns {number|null}
 */
const renderFromPosition = (ids, index) =>
  index > 0
    ? ids.slice(index).reduce((lowest, id) => Math.min(lowest, id))
    : null;

/**
 * Returns the id the first render of a window starts from: the newest `cap`
 * messages, or every message from the first unread one on when more are
 * unread. Only messages with a numeric id count; the others are always
 * rendered.
 *
 * @param {Array<Object>} messages - window messages, oldest first
 * @param {number|string|undefined} firstUnreadId
 * @param {number} cap
 * @returns {number|null} null when every message is rendered
 */
export const initialRenderFromId = (
  messages,
  firstUnreadId,
  cap = RENDER_CAP
) => {
  const ids = numericIds(messages);
  const unreadIndex = ids.indexOf(firstUnreadId);
  const newestIndex = ids.length - cap;
  return renderFromPosition(
    ids,
    unreadIndex === -1 ? newestIndex : Math.min(newestIndex, unreadIndex)
  );
};

/**
 * Returns the id the render starts from once the next older chunk is added:
 * `chunk` numeric-id messages before the first one whose id is at or above
 * `fromId`. That message may differ from `fromId` when the window changed in
 * the meantime.
 *
 * @param {Array<Object>} messages - window messages, oldest first
 * @param {number} fromId - the id the render starts from now
 * @param {number} chunk
 * @returns {number|null} null once the chunk reaches the start of the window
 */
export const nextRenderFromId = (messages, fromId, chunk = RENDER_CAP) => {
  const ids = numericIds(messages);
  const firstRendered = ids.findIndex(id => id >= fromId);
  return renderFromPosition(
    ids,
    (firstRendered === -1 ? ids.length : firstRendered) - chunk
  );
};
