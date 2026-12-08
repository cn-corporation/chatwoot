export const FIVE_MINUTES_MS = 300000;

/**
 * Remembers when a key was last marked and reports whether that is younger than `ttlMs`.
 * @param {number} ttlMs
 * @param {() => number} now
 */
export const createTtlMemo = (ttlMs, now = () => Date.now()) => {
  const markedAt = new Map();

  return {
    isFresh: key => markedAt.has(key) && now() - markedAt.get(key) < ttlMs,
    mark: key => {
      markedAt.set(key, now());
    },
    forget: key => {
      markedAt.delete(key);
    },
    clear: () => {
      markedAt.clear();
    },
  };
};

export const contactDetailsMemo = createTtlMemo(FIVE_MINUTES_MS);
export const linkedChannelsMemo = createTtlMemo(FIVE_MINUTES_MS);
export const assignableAgentsMemo = createTtlMemo(FIVE_MINUTES_MS);
