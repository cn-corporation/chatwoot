import types from '../../mutation-types';
import ConversationApi from '../../../api/inbox/conversation';
import MessageApi from '../../../api/inbox/message';
import ChatwootExtraAPI from '../../../api/chatwootExtra';
import { MESSAGE_STATUS, MESSAGE_TYPE } from 'shared/constants/messages';
import { createPendingMessage } from 'dashboard/helper/commons';
import {
  buildConversationList,
  isOnMentionsView,
  isOnUnattendedView,
} from './helpers/actionHelpers';
import { getConversationListScope } from './helpers';
import { OPEN_LIST_ROWS } from '../conversationPage';
import messageReadActions from './actions/messageReadActions';
import * as Sentry from '@sentry/vue';

export const hasMessageFailedWithExternalError = pendingMessage => {
  // This helper is used to check if the message has failed with an external error.
  // We have two cases
  // 1. Messages that fail from the UI itself (due to large attachments or a failed network):
  //    In this case, the message will have a status of failed but no external error. So we need to create that message again
  // 2. Messages sent from Chatwoot but failed to deliver to the customer for some reason (user blocking or client system down):
  //    In this case, the message will have a status of failed and an external error. So we need to retry that message
  const { content_attributes: contentAttributes, status } = pendingMessage;
  const externalError = contentAttributes?.external_error ?? '';
  return status === MESSAGE_STATUS.FAILED && externalError !== '';
};

let fetchCountsInFlight = null;
let latestListRequest = 0;

/**
 * Marks the conversation list as loading and returns a token identifying
 * this request among all list requests.
 *
 * @param {Function} commit
 * @returns {number}
 */
const startListRequest = commit => {
  latestListRequest += 1;
  commit(types.SET_LIST_LOADING_STATUS);
  return latestListRequest;
};

/**
 * Tells whether a list request belongs to a list that was reset (tab, filter
 * or view switch) after it started. Its result must not reach the store; only
 * the most recent request may still clear the loading flag.
 *
 * @param {Object} context - commit and rootGetters of the action
 * @param {Object} request - { id, generation } captured when the request started
 * @returns {boolean}
 */
const discardOutdatedListRequest = ({ commit, rootGetters }, request) => {
  const generation = rootGetters?.['conversationPage/getGeneration'];
  if (generation === request.generation) return false;
  if (request.id === latestListRequest) {
    commit(types.CLEAR_LIST_LOADING_STATUS);
  }
  return true;
};

/**
 * Drops the cached rows of the list on screen when its first page fails while
 * it shows rows from the cache only (it opened from the cache and none of its
 * pages loaded since), so it shows what it would without the cache next to
 * its error state. The selected conversation and rows received in real time
 * stay. In every other case, a list confirmed by a page during this visit or
 * a later page failing, the store is left as it is.
 *
 * @param {Object} context - commit and rootGetters of the action
 * @param {Object} params - the failed request params, `page` included
 * @param {Function} [replaceScope] - rows of the list, see getConversationListScope;
 *   without it every cached row is dropped
 */
const clearCachedRowsOfFailedList = (
  { commit, rootGetters },
  params,
  replaceScope
) => {
  const showsCachedRows =
    rootGetters?.['conversationPage/getOpenListRows'] === OPEN_LIST_ROWS.CACHED;
  if (params.page !== 1 || !showsCachedRows) return;
  commit(types.REMOVE_CACHED_CONVERSATIONS, replaceScope);
};

// actions
const actions = {
  getConversation: async ({ commit }, conversationId) => {
    try {
      const response = await ConversationApi.show(conversationId);
      commit(types.UPDATE_CONVERSATION, response.data);
      commit(`contacts/${types.SET_CONTACT_ITEM}`, response.data.meta.sender);
    } catch (error) {
      // Ignore error
    }
  },

  fetchAllConversations: async (
    { commit, state, dispatch, rootGetters },
    { retry = false } = {}
  ) => {
    const params = state.conversationFilters;
    const filter = params.assigneeType;
    if (!retry && rootGetters?.['conversationPage/hasLoadError'](filter)) {
      return;
    }
    const generation = rootGetters?.['conversationPage/getGeneration'];
    const replaceScope = getConversationListScope(
      params,
      rootGetters?.getCurrentUser?.id
    );
    const request = { id: startListRequest(commit), generation };
    try {
      const {
        data: { data },
      } = await ConversationApi.get(params);
      if (discardOutdatedListRequest({ commit, rootGetters }, request)) return;
      buildConversationList(
        { commit, dispatch },
        params,
        data,
        filter,
        replaceScope
      );
    } catch (error) {
      if (discardOutdatedListRequest({ commit, rootGetters }, request)) return;
      clearCachedRowsOfFailedList(
        { commit, rootGetters },
        params,
        replaceScope
      );
      commit(types.CLEAR_LIST_LOADING_STATUS);
      dispatch(
        'conversationPage/setLoadError',
        { filter, generation },
        { root: true }
      );
    }
  },

  /**
   * Drops the rows cached for lists other than the current one. Used after a
   * websocket gap, when those rows may have missed real-time updates. Filtered
   * and folder lists already hold only their own rows and are left as is.
   */
  pruneConversationsToCurrentList: ({ commit, state, rootGetters }) => {
    const { conversationFilters, appliedFilters } = state;
    if (
      !conversationFilters.assigneeType ||
      appliedFilters.length ||
      rootGetters['customViews/getActiveConversationFolder']
    ) {
      return;
    }
    const scope = getConversationListScope(
      conversationFilters,
      rootGetters.getCurrentUser?.id
    );
    if (scope) commit(types.KEEP_CONVERSATIONS_OF_LIST, scope);
  },

  fetchAllConversationsForCounts: async ({ commit }) => {
    if (fetchCountsInFlight) return fetchCountsInFlight;

    fetchCountsInFlight = (async () => {
      try {
        const response = await ConversationApi.sidebarCounts();
        const payload = response.data || [];
        if (payload.length > 0) {
          commit(types.UPDATE_CONVERSATIONS_FOR_COUNTS, payload);
        }
      } catch (error) {
        // Handle error silently - counts are not critical
      } finally {
        fetchCountsInFlight = null;
      }
    })();

    return fetchCountsInFlight;
  },

  revalidateConversationCounts: async ({ commit, dispatch }) => {
    commit(types.CLEAR_CONVERSATIONS_FOR_COUNTS);
    await dispatch('fetchAllConversationsForCounts');
  },

  cleanupInboxCounts: ({ commit, state }, inboxId) => {
    const filteredCounts = state.sidebarCountsData.filter(
      conversation => conversation.inbox_id !== inboxId
    );
    commit(types.UPDATE_CONVERSATIONS_FOR_COUNTS, filteredCounts);
  },

  fetchFilteredConversations: async (
    { commit, dispatch, rootGetters },
    params
  ) => {
    const filter = 'appliedFilters';
    if (
      !params.retry &&
      rootGetters?.['conversationPage/hasLoadError'](filter)
    ) {
      return;
    }
    const generation = rootGetters?.['conversationPage/getGeneration'];
    const request = { id: startListRequest(commit), generation };
    try {
      const { data } = await ConversationApi.filter(params);
      if (discardOutdatedListRequest({ commit, rootGetters }, request)) return;
      buildConversationList({ commit, dispatch }, params, data, filter);
    } catch (error) {
      if (discardOutdatedListRequest({ commit, rootGetters }, request)) return;
      clearCachedRowsOfFailedList({ commit, rootGetters }, params);
      commit(types.CLEAR_LIST_LOADING_STATUS);
      dispatch(
        'conversationPage/setLoadError',
        { filter, generation },
        { root: true }
      );
    }
  },

  emptyAllConversations({ commit }) {
    commit(types.EMPTY_ALL_CONVERSATION);
  },

  clearSelectedState({ commit }) {
    commit(types.CLEAR_CURRENT_CHAT_WINDOW);
  },

  fetchPreviousMessages: async ({ commit }, data) => {
    try {
      const {
        data: { meta, payload },
      } = await MessageApi.getPreviousMessages(data);
      commit(`conversationMetadata/${types.SET_CONVERSATION_METADATA}`, {
        id: data.conversationId,
        data: meta,
      });
      commit(types.SET_PREVIOUS_CONVERSATIONS, {
        id: data.conversationId,
        data: payload,
      });
      if (!payload.length) {
        commit(types.SET_ALL_MESSAGES_LOADED);
      }
    } catch (error) {
      // Handle error
    }
  },

  fetchAllAttachments: async ({ commit }, conversationId) => {
    let attachments = [];

    try {
      const { data } = await ConversationApi.getAllAttachments(conversationId);
      attachments = data.payload;
    } catch (error) {
      // in case of error, log the error and continue
      Sentry.setContext('Conversation', {
        id: conversationId,
      });
      Sentry.captureException(error);
    } finally {
      // we run the commit even if the request fails
      // this ensures that the `attachment` variable is always present on chat
      commit(types.SET_ALL_ATTACHMENTS, {
        id: conversationId,
        data: attachments,
      });
    }
  },

  syncActiveConversationMessages: async (
    { commit, state, dispatch },
    { conversationId }
  ) => {
    const { allConversations, syncConversationsMessages } = state;
    const lastMessageId = syncConversationsMessages[conversationId];
    const selectedChat = allConversations.find(
      conversation => conversation.id === conversationId
    );
    if (!selectedChat) return;
    try {
      const { messages } = selectedChat;
      // Fetch all the messages after the last message id
      const {
        data: { meta, payload },
      } = await MessageApi.getPreviousMessages({
        conversationId,
        after: lastMessageId,
      });
      commit(`conversationMetadata/${types.SET_CONVERSATION_METADATA}`, {
        id: conversationId,
        data: meta,
      });
      // Find the messages that are not already present in the store
      const missingMessages = payload.filter(
        message => !messages.find(item => item.id === message.id)
      );
      selectedChat.messages.push(...missingMessages);
      // Sort the messages by created_at
      const sortedMessages = selectedChat.messages.sort((a, b) => {
        return new Date(a.created_at) - new Date(b.created_at);
      });
      commit(types.SET_MISSING_MESSAGES, {
        id: conversationId,
        data: sortedMessages,
      });
      commit(types.SET_LAST_MESSAGE_ID_IN_SYNC_CONVERSATION, {
        conversationId,
        messageId: null,
      });
      dispatch('markMessagesRead', { id: conversationId }, { root: true });
    } catch (error) {
      // Handle error
    }
  },

  setConversationLastMessageId: async (
    { commit, state },
    { conversationId }
  ) => {
    const { allConversations } = state;
    const selectedChat = allConversations.find(
      conversation => conversation.id === conversationId
    );
    if (!selectedChat) return;
    const { messages } = selectedChat;
    const lastMessage = messages.last();
    if (!lastMessage) return;
    commit(types.SET_LAST_MESSAGE_ID_IN_SYNC_CONVERSATION, {
      conversationId,
      messageId: lastMessage.id,
    });
  },

  async setActiveChat({ commit, dispatch }, { data, after }) {
    commit(types.SET_CURRENT_CHAT_WINDOW, data);
    commit(types.CLEAR_ALL_MESSAGES_LOADED);
    if (data.dataFetched === undefined) {
      try {
        await dispatch('fetchPreviousMessages', {
          after,
          before: data.messages[0].id,
          conversationId: data.id,
        });
        data.dataFetched = true;
      } catch (error) {
        // Ignore error
      }
    }
  },

  assignAgent: async ({ dispatch }, { conversationId, agentId }) => {
    try {
      const response = await ConversationApi.assignAgent({
        conversationId,
        agentId,
      });
      dispatch('setCurrentChatAssignee', response.data);
      // Refresh conversation stats to update unread counts after reassignment
      dispatch('conversationStats/get', {}, { root: true });
    } catch (error) {
      // Handle error
    }
  },

  setCurrentChatAssignee({ commit }, assignee) {
    commit(types.ASSIGN_AGENT, assignee);
  },

  assignTeam: async ({ dispatch }, { conversationId, teamId }) => {
    try {
      const response = await ConversationApi.assignTeam({
        conversationId,
        teamId,
      });
      dispatch('setCurrentChatTeam', { team: response.data, conversationId });
    } catch (error) {
      // Handle error
    }
  },

  setCurrentChatTeam({ commit }, { team, conversationId }) {
    commit(types.ASSIGN_TEAM, { team, conversationId });
  },

  toggleStatus: async (
    { commit, dispatch },
    {
      conversationId,
      status,
      snoozedUntil = null,
      closeTopics = null,
      closedFromNoCategory = false,
    }
  ) => {
    try {
      const {
        data: {
          payload: {
            current_status: updatedStatus,
            snoozed_until: updatedSnoozedUntil,
          } = {},
        } = {},
      } = await ConversationApi.toggleStatus({
        conversationId,
        status,
        snoozedUntil,
        closeTopics,
        closedFromNoCategory,
      });
      commit(types.CHANGE_CONVERSATION_STATUS, {
        conversationId,
        status: updatedStatus,
        snoozedUntil: updatedSnoozedUntil,
      });

      // Automatically unassign agent when conversation is resolved
      if (updatedStatus === 'resolved') {
        await dispatch('assignAgent', { conversationId, agentId: 0 });
      }
    } catch (error) {
      // Handle error
    }
  },

  createPendingMessageAndSend: async ({ dispatch }, data) => {
    const pendingMessage = createPendingMessage(data);
    dispatch('sendMessageWithData', pendingMessage);
  },

  sendMessageWithData: async ({ commit }, pendingMessage) => {
    const { conversation_id: conversationId, id } = pendingMessage;
    try {
      commit(types.ADD_MESSAGE, {
        ...pendingMessage,
        status: MESSAGE_STATUS.PROGRESS,
      });
      const response = hasMessageFailedWithExternalError(pendingMessage)
        ? await MessageApi.retry(conversationId, id)
        : await MessageApi.create(pendingMessage);
      commit(types.ADD_MESSAGE, {
        ...response.data,
        status: MESSAGE_STATUS.SENT,
      });
      commit(types.ADD_CONVERSATION_ATTACHMENTS, {
        ...response.data,
        status: MESSAGE_STATUS.SENT,
      });
    } catch (error) {
      const errorMessage = error.response
        ? error.response.data.error
        : undefined;
      commit(types.ADD_MESSAGE, {
        ...pendingMessage,
        meta: {
          error: errorMessage,
        },
        status: MESSAGE_STATUS.FAILED,
      });
      throw error;
    }
  },

  addMessage({ commit }, message) {
    commit(types.ADD_MESSAGE, message);
    if (message.message_type === MESSAGE_TYPE.INCOMING) {
      commit(types.SET_CONVERSATION_CAN_REPLY, {
        conversationId: message.conversation_id,
        canReply: true,
      });
      commit(types.ADD_CONVERSATION_ATTACHMENTS, message);
    }
  },

  updateMessage({ commit }, message) {
    commit(types.ADD_MESSAGE, message);
  },

  editMessage: async function editMessage(
    { commit },
    { conversationId, messageId, content }
  ) {
    try {
      const { data } = await MessageApi.update(
        conversationId,
        messageId,
        content
      );
      commit(types.ADD_MESSAGE, data);
    } catch (error) {
      throw new Error(error);
    }
  },

  deleteMessage: async function deleteLabels(
    { commit },
    { conversationId, messageId }
  ) {
    try {
      const { data } = await MessageApi.delete(conversationId, messageId);
      commit(types.ADD_MESSAGE, data);
      commit(types.DELETE_CONVERSATION_ATTACHMENTS, data);
    } catch (error) {
      throw new Error(error);
    }
  },

  deleteConversation: async ({ commit, dispatch }, conversationId) => {
    try {
      await ConversationApi.delete(conversationId);
      commit(types.DELETE_CONVERSATION, conversationId);
      dispatch('conversationStats/get', {}, { root: true });
    } catch (error) {
      throw new Error(error);
    }
  },

  addConversation({ commit, state, dispatch }, conversation) {
    const { currentInbox, appliedFilters } = state;
    const {
      inbox_id: inboxId,
      meta: { sender },
    } = conversation;

    if (appliedFilters && appliedFilters.length > 0) {
      return;
    }

    const isMatchingInboxFilter =
      !currentInbox || Number(currentInbox) === inboxId;

    if (isMatchingInboxFilter) {
      commit(types.ADD_CONVERSATION, conversation);
      dispatch('contacts/setContact', sender);
      dispatch('conversationStats/get', {}, { root: true });
    }
  },

  addMentions({ dispatch, rootState }, conversation) {
    if (isOnMentionsView(rootState)) {
      dispatch('updateConversation', conversation);
    }
  },

  addUnattended({ dispatch, rootState }, conversation) {
    if (isOnUnattendedView(rootState)) {
      dispatch('updateConversation', conversation);
    }
  },

  updateConversation({ commit, dispatch }, conversation) {
    const {
      meta: { sender },
    } = conversation;
    commit(types.UPDATE_CONVERSATION, conversation);

    dispatch('conversationLabels/setConversationLabel', {
      id: conversation.id,
      data: conversation.labels,
    });

    dispatch('contacts/setContact', sender);
  },

  updateConversationLastActivity(
    { commit },
    { conversationId, lastActivityAt }
  ) {
    commit(types.UPDATE_CONVERSATION_LAST_ACTIVITY, {
      lastActivityAt,
      conversationId,
    });
  },

  setChatStatusFilter({ commit }, data) {
    commit(types.CHANGE_CHAT_STATUS_FILTER, data);
  },

  setChatSortFilter({ commit }, data) {
    commit(types.CHANGE_CHAT_SORT_FILTER, data);
  },

  updateAssignee({ commit }, data) {
    commit(types.UPDATE_ASSIGNEE, data);
  },

  updateConversationContact({ commit }, data) {
    if (data.id) {
      commit(`contacts/${types.SET_CONTACT_ITEM}`, data);
    }
    commit(types.UPDATE_CONVERSATION_CONTACT, data);
  },

  updateContactInConversations({ state, commit }, contact) {
    state.allConversations.forEach(conversation => {
      if (conversation.meta?.sender?.id === contact.id) {
        commit(types.UPDATE_CONVERSATION_CONTACT, {
          conversationId: conversation.id,
          ...conversation.meta.sender,
          ...contact,
        });
      }
    });
  },

  setActiveInbox({ commit }, inboxId) {
    commit(types.SET_ACTIVE_INBOX, inboxId);
  },

  blockContact: async ({ commit, state }, { conversationId, duration }) => {
    try {
      await ConversationApi.blockContact(conversationId, duration);
      const chat = state.allConversations.find(c => c.id === conversationId);
      if (chat) {
        const sender = chat.meta?.sender || {};
        const blockedUntil = new Date(
          Date.now() + duration * 60 * 1000
        ).toISOString();
        commit(types.UPDATE_CONVERSATION_CONTACT, {
          conversationId,
          ...sender,
          blocked_until: blockedUntil,
        });
      }
    } catch (error) {
      throw new Error(error);
    }
  },

  unblockContact: async ({ commit, state }, conversationId) => {
    try {
      await ConversationApi.unblockContact(conversationId);
      const chat = state.allConversations.find(c => c.id === conversationId);
      if (chat) {
        const sender = chat.meta?.sender || {};
        commit(types.UPDATE_CONVERSATION_CONTACT, {
          conversationId,
          ...sender,
          blocked_until: null,
        });
      }
    } catch (error) {
      throw new Error(error);
    }
  },

  muteConversation: async ({ commit }, conversationId) => {
    try {
      await ConversationApi.mute(conversationId);
      commit(types.MUTE_CONVERSATION);
    } catch (error) {
      //
    }
  },

  unmuteConversation: async ({ commit }, conversationId) => {
    try {
      await ConversationApi.unmute(conversationId);
      commit(types.UNMUTE_CONVERSATION);
    } catch (error) {
      //
    }
  },

  sendEmailTranscript: async (_, { conversationId, email }) => {
    try {
      await ConversationApi.sendEmailTranscript({ conversationId, email });
    } catch (error) {
      throw new Error(error);
    }
  },

  updateCustomAttributes: async (
    { commit },
    { conversationId, customAttributes }
  ) => {
    try {
      const response = await ConversationApi.updateCustomAttributes({
        conversationId,
        customAttributes,
      });
      const { custom_attributes } = response.data;
      commit(types.UPDATE_CONVERSATION_CUSTOM_ATTRIBUTES, custom_attributes);
    } catch (error) {
      // Handle error
    }
  },

  setConversationFilters({ commit }, data) {
    commit(types.SET_CONVERSATION_FILTERS, data);
  },

  clearConversationFilters({ commit }) {
    commit(types.CLEAR_CONVERSATION_FILTERS);
  },

  setChatListFilters({ commit }, data) {
    commit(types.SET_CHAT_LIST_FILTERS, data);
  },

  updateChatListFilters({ commit }, data) {
    commit(types.UPDATE_CHAT_LIST_FILTERS, data);
  },

  assignPriority: async ({ dispatch }, { conversationId, priority }) => {
    try {
      await ConversationApi.togglePriority({
        conversationId,
        priority,
      });

      dispatch('setCurrentChatPriority', {
        priority,
        conversationId,
      });
    } catch (error) {
      // Handle error
    }
  },

  setCurrentChatPriority({ commit }, { priority, conversationId }) {
    commit(types.ASSIGN_PRIORITY, { priority, conversationId });
  },

  setContextMenuChatId({ commit }, chatId) {
    commit(types.SET_CONTEXT_MENU_CHAT_ID, chatId);
  },

  getInboxCaptainAssistantById: async ({ commit }, conversationId) => {
    try {
      const response = await ConversationApi.getInboxAssistant(conversationId);
      commit(types.SET_INBOX_CAPTAIN_ASSISTANT, response.data);
    } catch (error) {
      // Handle error
    }
  },

  markConversationAsReadForOperator: async (
    { commit, rootGetters },
    conversationId
  ) => {
    const operatorId = rootGetters.getCurrentUser?.id;
    if (!operatorId) return;

    try {
      commit(types.SET_OPERATOR_NOTIFICATION_COUNT, {
        conversationId,
        unreadCount: 0,
      });

      await ChatwootExtraAPI.markConversationAsRead(conversationId, operatorId);
    } catch (error) {
      // eslint-disable-next-line no-console
      console.error('[OperatorNotifications] Failed to mark as read', error);
    }
  },

  markConversationAsUnreadForOperator: ({ commit }, conversationId) => {
    commit(types.SET_OPERATOR_NOTIFICATION_COUNT, {
      conversationId,
      unreadCount: 1,
    });
  },

  ...messageReadActions,
};

export default actions;
