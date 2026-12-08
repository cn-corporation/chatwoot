import types from '../../mutation-types';
import getters, {
  getLiveConversations,
  getSelectedChatConversation,
  getSidebarCountSource,
} from './getters';
import actions from './actions';
import { findPendingMessageIndex } from './helpers';
import {
  LATEST_PAGE_SIZE,
  byId,
  carryWindow,
  dropWindow,
  isLocalMessage,
  isNewerVersion,
  isWindowInvalidatedBy,
  isWindowlessRowInvalidatedBy,
  mergeLatestPage,
  oldestConfirmedId,
  placeIncomingMessage,
  replaceWithPage,
  trimWindow,
} from './threadWindow';
import {
  bumpReconcileSeq,
  forgetReconcileState,
  forgetWindow,
  isReconcileSuperseded,
  liveMessageIdsSince,
  markMessageLive,
  markReconcileApplied,
  touchWindow,
  windowIdsToEvict,
} from './threadCache';
import { MESSAGE_STATUS } from 'shared/constants/messages';
import wootConstants from 'dashboard/constants/globals';
import { BUS_EVENTS } from '../../../../shared/constants/busEvents';
import { emitter } from 'shared/helpers/mitt';

const recalculateUnreadCounts = _state => {
  const source = getSidebarCountSource(_state);

  const counts = {
    total: 0,
    byInbox: {},
    byLabel: {},
    byTeam: {},
  };

  source.forEach(conversation => {
    const isOpenOrPending =
      conversation.status === 'open' || conversation.status === 'pending';
    if (!isOpenOrPending) return;

    const unreadCount = conversation.unread_count || 0;
    counts.total += unreadCount;

    const inboxId = conversation.inbox_id;
    if (inboxId) {
      counts.byInbox[inboxId] = (counts.byInbox[inboxId] || 0) + unreadCount;
    }

    const teamId = conversation.team_id || conversation.meta?.team?.id;
    if (teamId) {
      counts.byTeam[teamId] = (counts.byTeam[teamId] || 0) + unreadCount;
    }

    const labels = conversation.labels || [];
    labels.forEach(label => {
      const labelTitle = typeof label === 'string' ? label : label.title;
      if (labelTitle) {
        counts.byLabel[labelTitle] =
          (counts.byLabel[labelTitle] || 0) + unreadCount;
      }
    });
  });

  _state.cachedUnreadCounts = counts;
};

/**
 * Indexes the live stored rows by id, see getLiveConversations.
 *
 * @param {Object} _state - conversations module state
 * @returns {Map<number, Object>} conversation id => stored row
 */
const indexLiveConversations = _state =>
  new Map(
    getLiveConversations(_state).map(conversation => [
      conversation.id,
      conversation,
    ])
  );

export const MAX_CACHED_CONVERSATIONS = 500;

/**
 * Forgets a conversation's gallery attachments and the mark that they were
 * fully loaded, so the next open fetches them again.
 *
 * @param {Object} _state - conversations module state
 * @param {number} id - conversation id
 */
const forgetAttachments = (_state, id) => {
  delete _state.attachments[id];
  delete _state.attachmentsLoaded[id];
};

/**
 * Outdates a conversation's thread: pages requested before are ignored, the
 * next one is requested fresh, and the gallery attachments are forgotten.
 *
 * @param {Object} _state - conversations module state
 * @param {number} id - conversation id
 */
const outdateThread = (_state, id) => {
  bumpReconcileSeq(id);
  forgetAttachments(_state, id);
};

/**
 * Outdates a conversation's thread and drops its window to `lastMessages`,
 * or else its last confirmed message, followed by its pending messages. The
 * window's use is forgotten.
 *
 * @param {Object} _state - conversations module state
 * @param {number} id - conversation id
 * @param {Array<Object>} [lastMessages] - `messages` of a conversation event
 */
const dropThreadWindow = (_state, id, lastMessages) => {
  outdateThread(_state, id);
  forgetWindow(id);
  const chat = _state.allConversations.find(c => c.id === id);
  if (chat) {
    Object.assign(chat, dropWindow(chat, lastMessages));
  }
};

/**
 * Evicts the least recently used windows past MAX_THREAD_WINDOWS (spec B1).
 * Each drops to its last confirmed message and pending messages, and its
 * gallery attachments, its use and its request bookkeeping are forgotten.
 *
 * @param {Object} _state - conversations module state
 */
const evictWindows = _state => {
  const evicted = new Set(
    windowIdsToEvict(_state.allConversations, _state.selectedChatId)
  );
  _state.allConversations.forEach(chat => {
    if (!evicted.has(chat.id)) return;
    forgetReconcileState(chat.id, { stale: chat.windowStale === true });
    Object.assign(chat, dropWindow(chat));
    forgetAttachments(_state, chat.id);
    forgetWindow(chat.id);
  });
};

/**
 * Leaves the selected conversation's window (spec B1): it is trimmed to its
 * newest TRIM_WINDOW_TO confirmed messages and counts as used now. When it
 * was trimmed, older messages can be loaded again.
 *
 * @param {Object} _state - conversations module state
 */
const leaveSelectedWindow = _state => {
  const chat = _state.allConversations.find(
    c => c.id === _state.selectedChatId
  );
  if (!chat) return;
  const { messages, trimmed } = trimWindow(chat.messages);
  if (trimmed) {
    chat.messages = messages;
    chat.allMessagesLoaded = false;
  }
  touchWindow(chat.id);
};

/**
 * Returns the fresh copy of a row from a list page, with instant switch (spec
 * B1). A stored row with a window, and the selected row, keep their window
 * (see carryWindow); a window that becomes stale outdates the requests made
 * so far, so the next one asks for a fresh page. Any other stored row is
 * replaced by the fresh row and its gallery attachments are forgotten.
 *
 * @param {Object} _state - conversations module state
 * @param {Object} fresh - row from a list page
 * @param {Object} [existing] - stored row with the same id
 * @returns {Object}
 */
const carryRow = (_state, fresh, existing) => {
  if (!existing) return fresh;
  if (existing.dataFetched !== true && existing.id !== _state.selectedChatId) {
    forgetAttachments(_state, existing.id);
    return fresh;
  }
  const row = carryWindow(fresh, existing);
  if (row.windowStale && !existing.windowStale) {
    bumpReconcileSeq(existing.id);
  }
  return row;
};

/**
 * Applies a page of older messages to a window, with instant switch, only
 * while the window still starts at the message the page was requested
 * before. After a reconcile replaced the window, or a deselect trimmed it,
 * the page would leave a gap, so it is dropped; the next scroll asks again.
 * A page that adds no message (empty, or only local copies of its messages)
 * marks the conversation's history as fully loaded: the next request would
 * ask before the same message and get the same page.
 *
 * @param {Object} _state - conversations module state
 * @param {Object} payload
 * @param {number} payload.id - conversation id
 * @param {Array<Object>} payload.data - messages older than `before`
 * @param {number} payload.before - message id the page was requested before
 */
const applyPreviousPage = (_state, { id, data, before }) => {
  const chat = _state.allConversations.find(c => c.id === id);
  if (!chat || oldestConfirmedId(chat.messages) !== before) return;
  const existingIds = new Set(chat.messages.map(m => m.id));
  const added = data.filter(m => !existingIds.has(m.id));
  if (!added.length) {
    chat.allMessagesLoaded = true;
    return;
  }
  chat.messages.unshift(...added);
};

/**
 * Applies a conversation event that invalidates a window (spec B7). The
 * selected window stays on screen, marked stale until a forced reconcile
 * replaces it; any other window is dropped to the event's last messages.
 * Either way the thread is outdated.
 *
 * @param {Object} _state - conversations module state
 * @param {Object} chat - stored conversation, already updated from the event
 * @param {Array<Object>} [lastMessages] - `messages` of the event
 */
const invalidateWindow = (_state, chat, lastMessages) => {
  if (chat.id === _state.selectedChatId) {
    outdateThread(_state, chat.id);
    chat.windowStale = true;
  } else {
    dropThreadWindow(_state, chat.id, lastMessages);
  }
};

/**
 * Tells whether an incoming copy of a confirmed window message is not newer
 * than the copy in the window, so the window copy is kept.
 *
 * @param {Object} existing - window message matched by id or echo id
 * @param {Object} message - incoming message
 * @returns {boolean}
 */
const isOutdatedCopy = (existing, message) =>
  existing.id === message.id &&
  !isLocalMessage(existing) &&
  !!existing.updated_at &&
  !isNewerVersion(message, existing);

/**
 * Removes the local copy of an own message when its confirmed copy is
 * already in the window, as after a reconcile: the messages index returns
 * no echo_id, so the echo would match the confirmed copy and leave the local
 * copy showing as sending.
 *
 * @param {Object} chat - stored conversation
 * @param {Object} message - incoming message
 */
const dropEchoedLocalCopy = (chat, message) => {
  const { echo_id: echoId } = message;
  if (!echoId || echoId === message.id) return;
  if (!chat.messages.some(m => m.id === message.id)) return;
  const localIndex = chat.messages.findIndex(m => m.id === echoId);
  if (localIndex !== -1) chat.messages.splice(localIndex, 1);
};

/**
 * Returns the stored attachments of messages newer than every message of a
 * full attachment list, i.e. the ones added live while the list was fetched.
 *
 * @param {Array<Object>} data - full list from the API
 * @param {Array<Object>} [stored] - attachments in the store
 * @returns {Array<Object>}
 */
const attachmentsAddedAfter = (data, stored = []) => {
  const newest = data.reduce(
    (max, attachment) => Math.max(max, attachment.message_id),
    -Infinity
  );
  return stored.filter(attachment => attachment.message_id > newest);
};

/**
 * Replaces the stored rows of one conversation list with a fresh first page.
 * Rows outside `replaceScope` stay cached for the other lists, unless there
 * are more than MAX_CACHED_CONVERSATIONS of them; without a scope every row
 * is replaced. The selected conversation is always kept together with its
 * loaded messages; with instant switch, so is every window (see carryRow).
 * The ids of the rows kept as cache are remembered until a page or a
 * real-time update brings the row again.
 *
 * @param {Object} _state - conversations module state
 * @param {Array} conversationList - fresh first page from the API
 * @param {Function} [replaceScope] - conversation => boolean, rows it matches are replaced
 */
const replaceConversationList = (_state, conversationList, replaceScope) => {
  const { selectedChatId } = _state;
  const selectedChat = _state.allConversations.find(
    c => c.id === selectedChatId
  );
  const freshList = conversationList.map(conversation => {
    if (_state.instantSwitch) {
      return carryRow(
        _state,
        conversation,
        _state.allConversations.find(c => c.id === conversation.id)
      );
    }
    if (!selectedChat || conversation.id !== selectedChatId) {
      return conversation;
    }
    return {
      ...conversation,
      allMessagesLoaded: selectedChat.allMessagesLoaded,
      messages: selectedChat.messages,
      dataFetched: selectedChat.dataFetched,
    };
  });
  const freshIds = new Set(freshList.map(c => c.id));
  const keptSelected =
    selectedChat && !freshIds.has(selectedChatId) ? [selectedChat] : [];
  const cachedList = replaceScope
    ? _state.allConversations.filter(
        conversation =>
          !freshIds.has(conversation.id) &&
          conversation.id !== selectedChatId &&
          !replaceScope(conversation)
      )
    : [];
  const keptCache =
    cachedList.length > MAX_CACHED_CONVERSATIONS ? [] : cachedList;
  _state.allConversations = [...freshList, ...keptSelected, ...keptCache];
  _state.cachedConversationIds = new Set(keptCache.map(c => c.id));
};

const state = {
  allConversations: [],
  cachedConversationIds: new Set(),
  attachments: {},
  attachmentsLoaded: {},
  listLoadingStatus: true,
  chatStatusFilter: wootConstants.STATUS_TYPE.OPEN,
  chatSortFilter: wootConstants.SORT_BY_TYPE.PRIORITY_DESC,
  currentInbox: null,
  selectedChatId: null,
  instantSwitch: false,
  appliedFilters: [],
  contextMenuChatId: null,
  conversationParticipants: [],
  conversationLastSeen: null,
  syncConversationsMessages: {},
  conversationFilters: {},
  copilotAssistant: {},
  // Separate storage for sidebar counts
  sidebarCountsData: [],
  operatorNotifications: new Map(),
  operatorNotificationsReady: false,
  conversationTopics: new Map(),
  // Cached computations to avoid expensive recalculations
  // Cached unread counts
  cachedUnreadCounts: {
    total: 0,
    byInbox: {},
    byLabel: {},
    byTeam: {},
  },
};

// mutations
export const mutations = {
  [types.SET_ALL_CONVERSATION](_state, payload) {
    // Handle both old format (array) and new format (object with conversations and replace flag)
    const conversationList = Array.isArray(payload)
      ? payload
      : payload.conversations;
    const shouldReplace = payload.replace === true;

    if (shouldReplace) {
      replaceConversationList(_state, conversationList, payload.replaceScope);
    } else {
      // Add/update conversations (for pagination or updates)
      const newAllConversations = [..._state.allConversations];
      conversationList.forEach(conversation => {
        const indexInCurrentList = newAllConversations.findIndex(
          c => c.id === conversation.id
        );
        if (indexInCurrentList < 0) {
          newAllConversations.push(conversation);
        } else if (_state.instantSwitch) {
          newAllConversations[indexInCurrentList] = carryRow(
            _state,
            conversation,
            newAllConversations[indexInCurrentList]
          );
        } else if (conversation.id !== _state.selectedChatId) {
          newAllConversations[indexInCurrentList] = conversation;
        } else {
          const existingConversation = newAllConversations[indexInCurrentList];
          newAllConversations[indexInCurrentList] = {
            ...conversation,
            allMessagesLoaded: existingConversation.allMessagesLoaded,
            messages: existingConversation.messages,
            dataFetched: existingConversation.dataFetched,
          };
        }
        _state.cachedConversationIds.delete(conversation.id);
      });
      _state.allConversations = newAllConversations;
    }

    recalculateUnreadCounts(_state);
  },
  /**
   * Drops the rows kept only as cache that belong to a list, or every cached
   * row when no list test is given. The selected conversation stays.
   *
   * @param {Object} _state
   * @param {Function} [isInList] - conversation => boolean
   */
  [types.REMOVE_CACHED_CONVERSATIONS](_state, isInList) {
    const { selectedChatId, cachedConversationIds } = _state;
    _state.allConversations = _state.allConversations.filter(
      conversation =>
        conversation.id === selectedChatId ||
        !cachedConversationIds.has(conversation.id) ||
        (isInList && !isInList(conversation))
    );
    recalculateUnreadCounts(_state);
  },
  [types.KEEP_CONVERSATIONS_OF_LIST](_state, isInList) {
    _state.allConversations = _state.allConversations.filter(
      conversation =>
        conversation.id === _state.selectedChatId || isInList(conversation)
    );
    recalculateUnreadCounts(_state);
  },
  [types.EMPTY_ALL_CONVERSATION](_state) {
    // Don't clear conversations immediately to avoid flickering
    // They will be replaced when new data arrives
    if (_state.instantSwitch) {
      leaveSelectedWindow(_state);
    }
    _state.selectedChatId = null;
  },

  [types.UPDATE_CONVERSATIONS_FOR_COUNTS](_state, conversations) {
    const liveConversations = indexLiveConversations(_state);
    const apiIds = new Set();
    const result = [];
    conversations.forEach(conv => {
      if (apiIds.has(conv.id)) return;
      apiIds.add(conv.id);
      const liveConv = liveConversations.get(conv.id);
      const src = liveConv || conv;
      result.push({
        id: conv.id,
        unread_count: conv.unread_count || 0,
        labels: conv.labels || [],
        inbox_id: conv.inbox_id,
        team_id: conv.meta?.team?.id || conv.team_id,
        status: liveConv ? liveConv.status : conv.status,
        assignee_id: liveConv
          ? liveConv.meta?.assignee?.id || liveConv.assignee_id
          : conv.meta?.assignee?.id || conv.assignee_id,
        waiting_since: src.waiting_since,
        first_reply_created_at: src.first_reply_created_at,
      });
    });

    _state.sidebarCountsData.forEach(existing => {
      if (apiIds.has(existing.id)) return;
      const liveConv = liveConversations.get(existing.id);
      if (!liveConv) return;
      result.push({
        id: existing.id,
        unread_count: liveConv.unread_count || 0,
        labels: liveConv.labels || [],
        inbox_id: liveConv.inbox_id,
        team_id: liveConv.meta?.team?.id || liveConv.team_id,
        status: liveConv.status,
        assignee_id: liveConv.meta?.assignee?.id || liveConv.assignee_id,
        waiting_since: liveConv.waiting_since,
        first_reply_created_at: liveConv.first_reply_created_at,
      });
    });

    _state.sidebarCountsData = result;
    recalculateUnreadCounts(_state);
  },
  [types.CLEAR_CONVERSATIONS_FOR_COUNTS](_state) {
    _state.sidebarCountsData = [];
    recalculateUnreadCounts(_state);
  },
  [types.SET_ALL_MESSAGES_LOADED](_state) {
    const [chat] = getSelectedChatConversation(_state);
    chat.allMessagesLoaded = true;
  },

  [types.CLEAR_ALL_MESSAGES_LOADED](_state) {
    const [chat] = getSelectedChatConversation(_state);
    chat.allMessagesLoaded = false;
  },
  [types.CLEAR_CURRENT_CHAT_WINDOW](_state) {
    if (_state.instantSwitch) {
      leaveSelectedWindow(_state);
    }
    _state.selectedChatId = null;
  },

  [types.SET_PREVIOUS_CONVERSATIONS](_state, { id, data, before }) {
    if (_state.instantSwitch) {
      applyPreviousPage(_state, { id, data, before });
      return;
    }
    if (data.length) {
      const [chat] = _state.allConversations.filter(c => c.id === id);
      if (!chat) return;
      const existingIds = new Set((chat.messages || []).map(m => m.id));
      const newMessages = data.filter(m => !existingIds.has(m.id));
      if (newMessages.length) {
        chat.messages.unshift(...newMessages);
      }
    }
  },
  [types.SET_ALL_ATTACHMENTS](_state, { id, data, failed = false }) {
    if (_state.instantSwitch) {
      _state.attachments[id] = [
        ...data,
        ...attachmentsAddedAfter(data, _state.attachments[id]),
      ];
    } else {
      _state.attachments[id] = [...data];
    }
    if (!failed) {
      _state.attachmentsLoaded = { ..._state.attachmentsLoaded, [id]: true };
    }
  },
  [types.SET_MISSING_MESSAGES](_state, { id, data }) {
    const [chat] = _state.allConversations.filter(c => c.id === id);
    if (!chat) return;
    chat.messages = data;
  },

  [types.SET_CURRENT_CHAT_WINDOW](_state, activeChat) {
    if (activeChat) {
      if (_state.instantSwitch && activeChat.id !== _state.selectedChatId) {
        leaveSelectedWindow(_state);
        _state.selectedChatId = activeChat.id;
        touchWindow(activeChat.id);
        evictWindows(_state);
        return;
      }
      _state.selectedChatId = activeChat.id;
    }
  },

  [types.ASSIGN_AGENT](_state, assignee) {
    const [chat] = getSelectedChatConversation(_state);
    chat.meta.assignee = assignee;
  },

  [types.ASSIGN_TEAM](_state, { team, conversationId }) {
    const [chat] = _state.allConversations.filter(c => c.id === conversationId);
    chat.meta.team = team;
  },

  [types.UPDATE_CONVERSATION_LAST_ACTIVITY](
    _state,
    { lastActivityAt, conversationId }
  ) {
    const [chat] = _state.allConversations.filter(c => c.id === conversationId);
    if (chat) {
      chat.last_activity_at = lastActivityAt;
    }
  },
  [types.ASSIGN_PRIORITY](_state, { priority, conversationId }) {
    const [chat] = _state.allConversations.filter(c => c.id === conversationId);
    chat.priority = priority;
  },

  [types.UPDATE_CONVERSATION_CUSTOM_ATTRIBUTES](_state, custom_attributes) {
    const [chat] = getSelectedChatConversation(_state);
    chat.custom_attributes = custom_attributes;
  },

  [types.CHANGE_CONVERSATION_STATUS](
    _state,
    { conversationId, status, snoozedUntil, resolutionReason }
  ) {
    const conversation =
      getters.getConversationById(_state)(conversationId) || {};
    conversation.snoozed_until = snoozedUntil;
    conversation.status = status;
    if (resolutionReason !== undefined) {
      conversation.resolution_reason = resolutionReason;
    }
  },

  [types.MUTE_CONVERSATION](_state) {
    const [chat] = getSelectedChatConversation(_state);
    chat.muted = true;
  },

  [types.UNMUTE_CONVERSATION](_state) {
    const [chat] = getSelectedChatConversation(_state);
    chat.muted = false;
  },

  [types.ADD_CONVERSATION_ATTACHMENTS](_state, message) {
    // early return if the message has not been sent, or has no attachments
    if (
      message.status !== MESSAGE_STATUS.SENT ||
      !message.attachments?.length
    ) {
      return;
    }

    const id = message.conversation_id;
    const existingAttachments = _state.attachments[id] || [];

    const attachmentsToAdd = message.attachments.filter(attachment => {
      // if the attachment is not already in the store, add it
      // this is to prevent duplicates
      return !existingAttachments.some(
        existingAttachment => existingAttachment.id === attachment.id
      );
    });

    // replace the attachments in the store
    _state.attachments[id] = [...existingAttachments, ...attachmentsToAdd];
  },

  [types.DELETE_CONVERSATION_ATTACHMENTS](_state, message) {
    if (!_state.instantSwitch && message.status !== MESSAGE_STATUS.SENT) return;

    const { conversation_id: id } = message;
    const existingAttachments = _state.attachments[id] || [];
    if (!existingAttachments.length) return;

    _state.attachments[id] = existingAttachments.filter(attachment => {
      return attachment.message_id !== message.id;
    });
  },

  [types.ADD_MESSAGE](_state, message) {
    const { conversation_id: conversationId } = message;
    const [chat] = getSelectedChatConversation({
      allConversations: _state.allConversations,
      selectedChatId: conversationId,
    });
    if (!chat) return;

    if (_state.instantSwitch) {
      dropEchoedLocalCopy(chat, message);
    }
    const pendingMessageIndex = findPendingMessageIndex(chat, message);
    if (pendingMessageIndex !== -1) {
      if (_state.instantSwitch) {
        markMessageLive(message.id);
        if (isOutdatedCopy(chat.messages[pendingMessageIndex], message)) return;
      }
      chat.messages[pendingMessageIndex] = message;
    } else {
      if (_state.instantSwitch) {
        const placement = placeIncomingMessage(chat.messages, message);
        if (placement.action === 'ignore') return;
        markMessageLive(message.id);
        if (placement.action === 'insert') {
          chat.messages.splice(placement.index, 0, message);
          if (_state.selectedChatId === conversationId) {
            emitter.emit(BUS_EVENTS.SCROLL_TO_MESSAGE);
          }
          return;
        }
      }
      chat.messages.push(message);
      chat.timestamp = message.created_at;
      const {
        conversation: {
          unread_count: unreadCount = 0,
          unread_count_full: unreadCountFull,
        } = {},
      } = message;
      chat.unread_count = unreadCount;
      if (unreadCountFull !== undefined) {
        chat.unread_count_full = unreadCountFull;
      }
      // Update sidebar counts if conversation exists there
      const sidebarItem = _state.sidebarCountsData.find(
        c => c.id === conversationId
      );
      if (sidebarItem) {
        sidebarItem.unread_count = unreadCount;
      }
      if (_state.selectedChatId === conversationId) {
        emitter.emit(BUS_EVENTS.FETCH_LABEL_SUGGESTIONS);
        emitter.emit(BUS_EVENTS.SCROLL_TO_MESSAGE);
      }
    }
  },

  [types.ADD_CONVERSATION](_state, conversation) {
    const exists = _state.allConversations.some(c => c.id === conversation.id);
    if (!exists) {
      _state.allConversations.push(conversation);
    }
    _state.cachedConversationIds.delete(conversation.id);
    if (
      _state.sidebarCountsData.length > 0 &&
      !_state.sidebarCountsData.some(c => c.id === conversation.id)
    ) {
      _state.sidebarCountsData.push({
        id: conversation.id,
        unread_count: conversation.unread_count || 0,
        labels: conversation.labels || [],
        inbox_id: conversation.inbox_id,
        team_id: conversation.meta?.team?.id || conversation.team_id,
        status: conversation.status,
        assignee_id:
          conversation.meta?.assignee?.id || conversation.assignee_id,
        waiting_since: conversation.waiting_since,
        first_reply_created_at: conversation.first_reply_created_at,
      });
      recalculateUnreadCounts(_state);
    }
  },

  [types.DELETE_CONVERSATION](_state, conversationId) {
    if (_state.instantSwitch) {
      outdateThread(_state, conversationId);
      forgetWindow(conversationId);
    }
    _state.allConversations = _state.allConversations.filter(
      c => c.id !== conversationId
    );
    // Also remove from sidebar counts data
    _state.sidebarCountsData = _state.sidebarCountsData.filter(
      c => c.id !== conversationId
    );
  },

  [types.UPDATE_CONVERSATION](_state, conversation) {
    const { allConversations } = _state;
    const index = allConversations.findIndex(c => c.id === conversation.id);

    if (index > -1) {
      const selectedConversation = allConversations[index];

      // ignore out of order events
      if (conversation.updated_at < selectedConversation.updated_at) {
        return;
      }
      _state.cachedConversationIds.delete(conversation.id);

      const { messages, ...updates } = conversation;
      allConversations[index] = { ...selectedConversation, ...updates };
      if (_state.instantSwitch) {
        if (isWindowInvalidatedBy(selectedConversation, conversation)) {
          invalidateWindow(_state, allConversations[index], messages);
        } else if (
          isWindowlessRowInvalidatedBy(selectedConversation, conversation)
        ) {
          outdateThread(_state, conversation.id);
        }
      }

      if (_state.sidebarCountsData.length > 0) {
        const sidebarItem = _state.sidebarCountsData.find(
          c => c.id === conversation.id
        );
        if (sidebarItem) {
          sidebarItem.unread_count = conversation.unread_count || 0;
          sidebarItem.labels = conversation.labels || [];
          sidebarItem.team_id = conversation.meta?.team?.id;
          sidebarItem.status = conversation.status;
          sidebarItem.assignee_id = conversation.meta?.assignee?.id;
          sidebarItem.waiting_since = conversation.waiting_since;
          sidebarItem.first_reply_created_at =
            conversation.first_reply_created_at;
        } else {
          _state.sidebarCountsData.push({
            id: conversation.id,
            unread_count: conversation.unread_count || 0,
            labels: conversation.labels || [],
            inbox_id: conversation.inbox_id,
            team_id: conversation.meta?.team?.id || conversation.team_id,
            status: conversation.status,
            assignee_id:
              conversation.meta?.assignee?.id || conversation.assignee_id,
            waiting_since: conversation.waiting_since,
            first_reply_created_at: conversation.first_reply_created_at,
          });
        }
        recalculateUnreadCounts(_state);
      }
      if (_state.selectedChatId === conversation.id) {
        emitter.emit(BUS_EVENTS.FETCH_LABEL_SUGGESTIONS);
        emitter.emit(BUS_EVENTS.SCROLL_TO_MESSAGE);
      }
    } else {
      _state.cachedConversationIds.delete(conversation.id);
      if (!_state.allConversations.some(c => c.id === conversation.id)) {
        _state.allConversations.push(conversation);
      }
      if (
        _state.sidebarCountsData.length > 0 &&
        !_state.sidebarCountsData.some(c => c.id === conversation.id)
      ) {
        _state.sidebarCountsData.push({
          id: conversation.id,
          unread_count: conversation.unread_count || 0,
          labels: conversation.labels || [],
          inbox_id: conversation.inbox_id,
          team_id: conversation.meta?.team?.id || conversation.team_id,
          status: conversation.status,
          assignee_id:
            conversation.meta?.assignee?.id || conversation.assignee_id,
          waiting_since: conversation.waiting_since,
          first_reply_created_at: conversation.first_reply_created_at,
        });
        recalculateUnreadCounts(_state);
      }
    }
  },

  [types.SET_LIST_LOADING_STATUS](_state) {
    _state.listLoadingStatus = true;
  },

  [types.CLEAR_LIST_LOADING_STATUS](_state) {
    _state.listLoadingStatus = false;
  },

  [types.UPDATE_MESSAGE_UNREAD_COUNT](
    _state,
    { id, lastSeen, unreadCount = 0, unreadCountFull }
  ) {
    const [chat] = _state.allConversations.filter(c => c.id === id);
    if (chat) {
      chat.agent_last_seen_at = lastSeen;
      chat.unread_count = unreadCount;
      if (unreadCountFull !== undefined) {
        chat.unread_count_full = unreadCountFull;
      }
    }
    const sidebarItem = _state.sidebarCountsData.find(c => c.id === id);
    if (sidebarItem) {
      sidebarItem.unread_count = unreadCount;
      recalculateUnreadCounts(_state);
    }
  },
  [types.CHANGE_CHAT_STATUS_FILTER](_state, data) {
    _state.chatStatusFilter = data;
  },

  [types.CHANGE_CHAT_SORT_FILTER](_state, data) {
    _state.chatSortFilter = data;
  },

  // Update assignee on action cable message
  [types.UPDATE_ASSIGNEE](_state, payload) {
    const [chat] = _state.allConversations.filter(c => c.id === payload.id);
    chat.meta.assignee = payload.assignee;
  },

  [types.UPDATE_CONVERSATION_CONTACT](_state, { conversationId, ...payload }) {
    const [chat] = _state.allConversations.filter(c => c.id === conversationId);
    if (chat) {
      chat.meta.sender = payload;
    }
  },

  [types.SET_INSTANT_SWITCH](_state, enabled) {
    _state.instantSwitch = enabled;
  },

  /**
   * Applies the latest page of a conversation to its window (spec B2). A page
   * requested before the last applied page or the last drop, or one from an
   * older workflow epoch, is ignored. A window from another epoch, or without
   * one, is replaced; otherwise the page is merged. Either way the messages
   * that arrived live while it was requested are kept. Unread state, labels
   * and the timestamp are left alone.
   *
   * @param {Object} _state
   * @param {Object} payload
   * @param {number} payload.id - conversation id
   * @param {Array<Object>} payload.page - latest page
   * @param {number} payload.epoch - meta.workflow_epoch of the page
   * @param {number} payload.reconciledAt - ms
   * @param {number} payload.seq - sequence number of the request
   * @param {number} payload.requestedAt - ms, when the request started
   */
  [types.RECONCILE_THREAD](
    _state,
    { id, page, epoch, reconciledAt, seq, requestedAt }
  ) {
    const chat = _state.allConversations.find(c => c.id === id);
    if (!chat) return;
    if (isReconcileSuperseded(id, seq)) return;
    if (chat.windowEpoch !== undefined && epoch < chat.windowEpoch) return;

    const latestPage = [...page].sort(byId);
    const keepIds = liveMessageIdsSince(requestedAt);
    if (
      chat.dataFetched === true &&
      (chat.windowEpoch === undefined || chat.windowEpoch !== epoch)
    ) {
      chat.messages = replaceWithPage(chat.messages, latestPage, { keepIds });
      chat.allMessagesLoaded = false;
    } else {
      const { messages, replaced } = mergeLatestPage(
        chat.messages,
        latestPage,
        { keepIds }
      );
      chat.messages = messages;
      if (replaced) {
        chat.allMessagesLoaded = false;
      }
    }
    if (latestPage.length < LATEST_PAGE_SIZE) {
      chat.allMessagesLoaded = true;
    }
    chat.dataFetched = true;
    chat.windowEpoch = epoch;
    chat.windowReconciledAt = reconciledAt;
    chat.windowStale = false;
    markReconcileApplied(id, seq);
    touchWindow(id);
    evictWindows(_state);
  },

  /**
   * Drops a conversation's window to its last confirmed message and pending
   * messages, for example after a 409 (retention), and outdates its thread.
   *
   * @param {Object} _state
   * @param {number} id - conversation id
   */
  [types.DROP_THREAD_WINDOW](_state, id) {
    dropThreadWindow(_state, id);
  },

  /**
   * Ends the loading state of the selected conversation after a latest-page
   * request for it failed, or a 409 dropped its window: without a window it
   * counts as fetched, so the pane shows its messages instead of a spinner,
   * as without instant switch. It is marked stale, so the next open waits
   * for the page again before scrolling and marking messages read.
   *
   * @param {Object} _state
   * @param {number} id - conversation id
   */
  [types.SETTLE_FAILED_THREAD](_state, id) {
    const chat = _state.allConversations.find(c => c.id === id);
    if (chat && id === _state.selectedChatId && chat.dataFetched !== true) {
      chat.dataFetched = true;
      chat.windowStale = true;
    }
  },

  /**
   * Drops the window of every conversation except the selected one, after a
   * websocket gap. Pages requested before are outdated for those
   * conversations, and their window uses are forgotten. Every attachment
   * list but the selected one is forgotten, and no list counts as fully
   * loaded any more.
   *
   * @param {Object} _state
   */
  [types.DROP_OTHER_THREAD_WINDOWS](_state) {
    const { selectedChatId } = _state;
    _state.allConversations.forEach(chat => {
      if (chat.id === selectedChatId) return;
      bumpReconcileSeq(chat.id);
      forgetWindow(chat.id);
      if (chat.dataFetched === true) {
        Object.assign(chat, dropWindow(chat));
      }
    });
    const selectedAttachments = _state.attachments[selectedChatId];
    _state.attachments = selectedAttachments
      ? { [selectedChatId]: selectedAttachments }
      : {};
    _state.attachmentsLoaded = {};
  },

  [types.SET_ACTIVE_INBOX](_state, inboxId) {
    _state.currentInbox = inboxId ? parseInt(inboxId, 10) : null;
  },

  [types.SET_CONVERSATION_CAN_REPLY](_state, { conversationId, canReply }) {
    const [chat] = _state.allConversations.filter(c => c.id === conversationId);
    if (chat) {
      chat.can_reply = canReply;
    }
  },

  [types.CLEAR_CONTACT_CONVERSATIONS](_state, contactId) {
    const chats = _state.allConversations.filter(
      c => c.meta.sender.id !== contactId
    );
    _state.allConversations = chats;
  },

  [types.SET_CONVERSATION_FILTERS](_state, data) {
    _state.appliedFilters = data;
  },

  [types.CLEAR_CONVERSATION_FILTERS](_state) {
    _state.appliedFilters = [];
  },

  [types.SET_LAST_MESSAGE_ID_IN_SYNC_CONVERSATION](
    _state,
    { conversationId, messageId }
  ) {
    _state.syncConversationsMessages[conversationId] = messageId;
  },

  [types.SET_CONTEXT_MENU_CHAT_ID](_state, chatId) {
    _state.contextMenuChatId = chatId;
  },

  [types.SET_CHAT_LIST_FILTERS](_state, data) {
    _state.conversationFilters = data;
  },
  [types.UPDATE_CHAT_LIST_FILTERS](_state, data) {
    _state.conversationFilters = { ..._state.conversationFilters, ...data };
  },
  [types.SET_INBOX_CAPTAIN_ASSISTANT](_state, data) {
    _state.copilotAssistant = data.assistant;
  },
  [types.SET_OPERATOR_NOTIFICATION_COUNT](
    _state,
    { conversationId, unreadCount }
  ) {
    if (unreadCount > 0) {
      _state.operatorNotifications.set(String(conversationId), unreadCount);
    } else {
      _state.operatorNotifications.delete(String(conversationId));
    }
  },
  [types.SET_OPERATOR_NOTIFICATIONS_READY](_state, ready) {
    _state.operatorNotificationsReady = ready;
  },
  [types.CLEAR_OPERATOR_NOTIFICATIONS](_state) {
    _state.operatorNotifications.clear();
    _state.operatorNotificationsReady = false;
  },
  [types.SET_CONVERSATION_TOPIC](
    _state,
    { conversationId, topic, labelColor }
  ) {
    _state.conversationTopics.set(String(conversationId), {
      topic,
      labelColor,
    });

    const conversation = _state.allConversations.find(
      c => c.id === Number(conversationId)
    );
    if (conversation) {
      if (!conversation.custom_attributes) {
        conversation.custom_attributes = {};
      }
      conversation.custom_attributes.bot_topic = topic;
    }
  },
  [types.CLEAR_CONVERSATION_TOPICS](_state) {
    _state.conversationTopics.clear();
  },
};

export default {
  state,
  getters,
  actions,
  mutations,
};
