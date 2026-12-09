const PLAYER_ID_PATTERN = /^\d{4}-\d{4}$/;
const CMS_TIME_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/;
const STATUS_TONES = {
  pending: 'amber',
  approving: 'amber',
  approved: 'teal',
  rejected: 'ruby',
};
const CHIP_TONES = {
  pending: 'amber',
  in_progress: 'amber',
  completed: 'teal',
  rejected: 'ruby',
  failed: 'ruby',
};
const ERROR_CODES = [
  'invalid_player_id',
  'invalid_comment',
  'invalid_request_key',
  'rate_limited',
  'not_configured',
  'cms_timeout',
  'cms_unavailable',
];

export const MAX_BONUS_COMMENT_LENGTH = 2000;

/**
 * Whether the value is a ClubGG player id the CMS accepts: xxxx-xxxx digits, not the 0000-0000 placeholder.
 * @param {string} value
 * @returns {boolean}
 */
export const isRealPlayerId = value =>
  PLAYER_ID_PATTERN.test(value) && value !== '0000-0000';

/**
 * Formats a CMS timestamp (naive Kyiv time, "2026-12-09T15:10:00") as "09.12.2026 15:10" without shifting it to the
 * browser's time zone.
 * @param {string|null} value
 * @returns {string}
 */
export const formatCmsTime = value => {
  const match = CMS_TIME_PATTERN.exec(value || '');
  if (!match) return '';
  const [, year, month, day, hours, minutes] = match;
  return `${day}.${month}.${year} ${hours}:${minutes}`;
};

/**
 * The colour tone of a request status badge.
 * @param {string} status
 * @returns {string} amber, teal, ruby or slate
 */
export const statusTone = status => STATUS_TONES[status] || 'slate';

/**
 * The status and tone of the chip transfer badge, or null before the VIP manager approved the request. An unknown
 * status is reported as `other`.
 * @param {string|null} chipStatus
 * @returns {{status: string, tone: string}|null}
 */
export const chipStatusBadge = chipStatus => {
  if (!chipStatus) return null;
  if (!(chipStatus in CHIP_TONES)) return { status: 'other', tone: 'slate' };
  return { status: chipStatus, tone: CHIP_TONES[chipStatus] };
};

/**
 * Whether the list still waits for a decision or a chip transfer, so the panel keeps refreshing it.
 * @param {Array<{status: string, chip_task_status: string|null}>} items
 * @returns {boolean}
 */
export const hasActiveBonusRequests = items =>
  items.some(
    item =>
      ['pending', 'approving'].includes(item.status) ||
      (item.status === 'approved' &&
        ['pending', 'in_progress'].includes(item.chip_task_status))
  );

/**
 * What went wrong with a request: the CMS's own explanation as `text` when it refused the request, otherwise the
 * server's error `code` (`generic` for anything else, network failures included).
 * @param {Error} error axios error
 * @returns {{text: string}|{code: string}}
 */
export const bonusRequestError = error => {
  const data = error?.response?.data || {};
  if (data.code === 'cms_rejected' && data.error) return { text: data.error };
  return { code: ERROR_CODES.includes(data.code) ? data.code : 'generic' };
};
