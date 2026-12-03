import { CONVERSATION_PRIORITY_ORDER } from 'shared/constants/messages';

export const MINE_STATUSES = ['open', 'stand_by'];

const LOCALLY_MATCHED_CONVERSATION_TYPES = ['mine', 'pending', 'unattended'];

export const findPendingMessageIndex = (chat, message) => {
  const { echo_id: tempMessageId } = message;
  return chat.messages.findIndex(
    m => m.id === message.id || m.id === tempMessageId
  );
};

export const filterByStatus = (chatStatus, filterStatus) => {
  if (filterStatus === 'all') return true;
  if (Array.isArray(filterStatus)) return filterStatus.includes(chatStatus);
  return chatStatus === filterStatus;
};

export const filterByInbox = (shouldFilter, inboxId, chatInboxId) => {
  const isOnInbox = Number(inboxId) === chatInboxId;
  return inboxId ? isOnInbox && shouldFilter : shouldFilter;
};

export const filterByTeam = (shouldFilter, teamId, chatTeamId) => {
  const isOnTeam = Number(teamId) === chatTeamId;
  return teamId ? isOnTeam && shouldFilter : shouldFilter;
};

export const filterByLabel = (shouldFilter, labels, chatLabels) => {
  const isOnLabel = labels.every(label => chatLabels.includes(label));
  return labels.length ? isOnLabel && shouldFilter : shouldFilter;
};
export const filterByUnattended = (
  shouldFilter,
  conversationType,
  firstReplyOn,
  waitingSince
) => {
  return conversationType === 'unattended'
    ? (!firstReplyOn || !!waitingSince) && shouldFilter
    : shouldFilter;
};

export const applyPageFilters = (conversation, filters) => {
  const { inboxId, status, labels = [], teamId, conversationType } = filters;
  const {
    status: chatStatus,
    inbox_id: chatInboxId,
    labels: chatLabels = [],
    meta = {},
    first_reply_created_at: firstReplyOn,
    waiting_since: waitingSince,
  } = conversation;
  const team = meta.team || {};
  const { id: chatTeamId } = team;

  let shouldFilter = filterByStatus(chatStatus, status);

  shouldFilter = filterByInbox(shouldFilter, inboxId, chatInboxId);
  shouldFilter = filterByTeam(shouldFilter, teamId, chatTeamId);
  shouldFilter = filterByLabel(shouldFilter, labels, chatLabels);
  shouldFilter = filterByUnattended(
    shouldFilter,
    conversationType,
    firstReplyOn,
    waitingSince
  );

  return shouldFilter;
};

/**
 * Builds the membership test of the "Mine" list. The open status also keeps
 * stand_by conversations, matching the backend.
 *
 * @param {Object} filters - Chat list filters (status, inboxId, teamId, labels...)
 * @param {number|string} currentUserId - The ID of the current user
 * @returns {Function} conversation => boolean
 */
export const matchesMineList = (filters, currentUserId) => {
  const pageFilters =
    filters.status === 'open' ? { ...filters, status: MINE_STATUSES } : filters;
  return conversation => {
    const { assignee } = conversation.meta;
    const isAssignedToMe = Boolean(assignee) && assignee.id === currentUserId;
    return isAssignedToMe && applyPageFilters(conversation, pageFilters);
  };
};

/**
 * Builds the membership test of the unassigned list.
 *
 * @param {Object} filters - Chat list filters
 * @returns {Function} conversation => boolean
 */
export const matchesUnassignedList = filters => conversation => {
  const { assignee } = conversation.meta;
  const isUnAssigned = !assignee || !assignee.id;
  return isUnAssigned && applyPageFilters(conversation, filters);
};

/**
 * Builds the membership test of the archive (resolved) list.
 *
 * @param {Object} filters - Chat list filters
 * @returns {Function} conversation => boolean
 */
export const matchesResolvedList = filters => conversation =>
  conversation.status === 'resolved' && applyPageFilters(conversation, filters);

/**
 * Tells whether list membership for a sidebar conversation type can be
 * decided on the client. Participating and mention lists depend on server
 * data the conversation payload does not carry.
 *
 * @param {string} [conversationType]
 * @returns {boolean}
 */
export const canMatchConversationListLocally = conversationType =>
  !conversationType ||
  LOCALLY_MATCHED_CONVERSATION_TYPES.includes(conversationType);

/**
 * Returns the membership test of the conversation list a page request was
 * made for. It is a superset of what the chat list getters show for the same
 * filters, so replacing every stored conversation it matches drops all stale
 * rows of that list while keeping the rows cached for other lists.
 *
 * @param {Object} filters - The request params (assigneeType, status, conversationType...)
 * @param {number|string} currentUserId - The ID of the current user
 * @returns {Function|undefined} conversation => boolean, or undefined when the
 *   list cannot be matched locally and the whole store has to be replaced
 */
export const getConversationListScope = (filters, currentUserId) => {
  const { assigneeType, conversationType } = filters;
  if (!canMatchConversationListLocally(conversationType)) return undefined;
  if (conversationType === 'mine') {
    return matchesMineList(filters, currentUserId);
  }
  if (assigneeType === 'unassigned') return matchesUnassignedList(filters);
  if (assigneeType === 'resolved') return matchesResolvedList(filters);
  return conversation => applyPageFilters(conversation, filters);
};

/**
 * Identifies a conversation list when tracking how fresh its stored rows are.
 * A filtered or folder list is identified by its filter query, any other list
 * by the filters that decide which conversations belong to it. Paging and
 * sorting do not make another list.
 *
 * @param {Object} params - The list request params (queryData, or assigneeType, status, inboxId...)
 * @returns {string}
 */
export const getConversationListKey = ({
  queryData,
  assigneeType,
  status,
  inboxId,
  teamId,
  labels,
  conversationType,
}) =>
  JSON.stringify(
    queryData
      ? { queryData }
      : { assigneeType, status, inboxId, teamId, labels, conversationType }
  );

/**
 * Filters conversations based on user role and permissions
 *
 * @param {Object} conversation - The conversation object to check permissions for
 * @param {string} role - The user's role (administrator, agent, etc.)
 * @param {Array<string>} permissions - List of permission strings the user has
 * @param {number|string} currentUserId - The ID of the current user
 * @returns {boolean} - Whether the user has permissions to access this conversation
 */
export const applyRoleFilter = (
  conversation,
  role,
  permissions,
  currentUserId
) => {
  // the role === "agent" check is typically not correct on it's own
  // the backend handles this by checking the custom_role_id at the user model
  // here however, the `getUserRole` returns "custom_role" if the id is present,
  // so we can check the role === "agent" directly
  if (['administrator', 'agent'].includes(role)) {
    return true;
  }

  // Check for full conversation management permission
  if (permissions.includes('conversation_manage')) {
    return true;
  }

  const conversationAssignee = conversation.meta.assignee;
  const isUnassigned = !conversationAssignee;
  const isAssignedToUser = conversationAssignee?.id === currentUserId;

  // Check unassigned management permission
  if (permissions.includes('conversation_unassigned_manage')) {
    return isUnassigned || isAssignedToUser;
  }

  // Check participating conversation management permission
  if (permissions.includes('conversation_participating_manage')) {
    return isAssignedToUser;
  }

  return false;
};

const SORT_OPTIONS = {
  last_activity_at_asc: ['sortOnLastActivityAt', 'asc'],
  last_activity_at_desc: ['sortOnLastActivityAt', 'desc'],
  created_at_asc: ['sortOnCreatedAt', 'asc'],
  created_at_desc: ['sortOnCreatedAt', 'desc'],
  priority_asc: ['sortOnPriority', 'asc'],
  priority_desc: ['sortOnPriority', 'desc'],
  waiting_since_asc: ['sortOnWaitingSince', 'asc'],
  waiting_since_desc: ['sortOnWaitingSince', 'desc'],
};
const sortAscending = (valueA, valueB) => valueA - valueB;
const sortDescending = (valueA, valueB) => valueB - valueA;

const getSortOrderFunction = sortOrder =>
  sortOrder === 'asc' ? sortAscending : sortDescending;

const sortConfig = {
  sortOnLastActivityAt: (a, b, sortDirection) =>
    getSortOrderFunction(sortDirection)(a.last_activity_at, b.last_activity_at),

  sortOnCreatedAt: (a, b, sortDirection) =>
    getSortOrderFunction(sortDirection)(a.created_at, b.created_at),

  sortOnPriority: (a, b, sortDirection) => {
    const getOverlay = c => {
      const val =
        c.meta?.sender?.custom_attributes?.overlay ??
        c.custom_attributes?.overlay;
      return val != null ? Number(val) : null;
    };
    const getTicketCount = c =>
      c.custom_attributes?.ticket_count ??
      c.meta?.sender?.custom_attributes?.ticket_count ??
      0;

    const ticketA = getTicketCount(a);
    const ticketB = getTicketCount(b);
    const isNewA = ticketA <= 1;
    const isNewB = ticketB <= 1;

    if (isNewA !== isNewB) return isNewA ? -1 : 1;
    if (isNewA && isNewB) {
      const overlayA = getOverlay(a);
      const overlayB = getOverlay(b);
      if (overlayA != null && overlayB != null && overlayA !== overlayB) {
        return sortAscending(overlayA, overlayB);
      }
      if (overlayA != null && overlayB == null) return -1;
      if (overlayA == null && overlayB != null) return 1;

      const DEFAULT_FOR_NULL = sortDirection === 'asc' ? 5 : 0;
      const p1 = CONVERSATION_PRIORITY_ORDER[a.priority] || DEFAULT_FOR_NULL;
      const p2 = CONVERSATION_PRIORITY_ORDER[b.priority] || DEFAULT_FOR_NULL;
      const priorityResult = getSortOrderFunction(sortDirection)(p1, p2);
      if (priorityResult !== 0) return priorityResult;

      return sortDescending(a.last_activity_at, b.last_activity_at);
    }

    const overlayA = getOverlay(a);
    const overlayB = getOverlay(b);
    const hasOverlayA = overlayA != null;
    const hasOverlayB = overlayB != null;

    if (hasOverlayA !== hasOverlayB) return hasOverlayA ? -1 : 1;
    if (hasOverlayA && hasOverlayB) {
      if (overlayA !== overlayB) return sortAscending(overlayA, overlayB);

      const DEFAULT_FOR_NULL = sortDirection === 'asc' ? 5 : 0;
      const p1 = CONVERSATION_PRIORITY_ORDER[a.priority] || DEFAULT_FOR_NULL;
      const p2 = CONVERSATION_PRIORITY_ORDER[b.priority] || DEFAULT_FOR_NULL;
      const priorityResult = getSortOrderFunction(sortDirection)(p1, p2);
      if (priorityResult !== 0) return priorityResult;

      return sortDescending(a.last_activity_at, b.last_activity_at);
    }

    const DEFAULT_FOR_NULL = sortDirection === 'asc' ? 5 : 0;
    const p1 = CONVERSATION_PRIORITY_ORDER[a.priority] || DEFAULT_FOR_NULL;
    const p2 = CONVERSATION_PRIORITY_ORDER[b.priority] || DEFAULT_FOR_NULL;

    const priorityResult = getSortOrderFunction(sortDirection)(p1, p2);
    if (priorityResult !== 0) return priorityResult;

    return sortDescending(a.last_activity_at, b.last_activity_at);
  },

  sortOnWaitingSince: (a, b, sortDirection) => {
    const sortFunc = getSortOrderFunction(sortDirection);
    if (!a.waiting_since || !b.waiting_since) {
      if (!a.waiting_since && !b.waiting_since) {
        return sortFunc(a.created_at, b.created_at);
      }
      return sortFunc(a.waiting_since ? 0 : 1, b.waiting_since ? 0 : 1);
    }

    return sortFunc(a.waiting_since, b.waiting_since);
  },
};

export const sortComparator = (a, b, sortKey) => {
  const [sortMethod, sortDirection] =
    SORT_OPTIONS[sortKey] || SORT_OPTIONS.last_activity_at_desc;
  return sortConfig[sortMethod](a, b, sortDirection);
};
