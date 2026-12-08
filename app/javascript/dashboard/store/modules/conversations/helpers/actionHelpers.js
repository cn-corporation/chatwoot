import types from '../../../mutation-types';
import { getConversationListKey } from '../helpers';

export const setPageFilter = ({ dispatch, filter, page, markEndReached }) => {
  dispatch('conversationPage/setCurrentPage', { filter, page }, { root: true });
  dispatch('conversationPage/clearLoadError', { filter }, { root: true });
  if (markEndReached) {
    dispatch('conversationPage/setEndReached', { filter }, { root: true });
  }
};

export const setContacts = (commit, chatList) => {
  commit(
    `contacts/${types.SET_CONTACTS}`,
    chatList.map(chat => chat.meta.sender)
  );
};

export const isOnMentionsView = ({ route: { name: routeName } }) => {
  const MENTION_ROUTES = [
    'conversation_mentions',
    'conversation_through_mentions',
  ];
  return MENTION_ROUTES.includes(routeName);
};

export const isOnUnattendedView = ({ route: { name: routeName } }) => {
  const UNATTENDED_ROUTES = [
    'conversation_unattended',
    'conversation_through_unattended',
  ];
  return UNATTENDED_ROUTES.includes(routeName);
};

export const isOnFoldersView = ({ route: { name: routeName } }) => {
  const FOLDER_ROUTES = [
    'folder_conversations',
    'conversations_through_folders',
  ];
  return FOLDER_ROUTES.includes(routeName);
};

/**
 * Tells whether the selected conversation's window is marked stale.
 *
 * @param {Object} state - conversations module state
 * @returns {boolean}
 */
const isSelectedWindowStale = state =>
  state.allConversations.find(c => c.id === state.selectedChatId)
    ?.windowStale === true;

/**
 * Stores a page of the conversation list. The first page replaces the rows of
 * its list (only the rows matched by `replaceScope` when one is given) and
 * records when the list was last refreshed, later pages are merged. A request
 * without a page (the reconnect delta sync) only merges and leaves the paging
 * state untouched. With instant switch, a selected window left stale by the
 * page is reconciled at once; a reconcile already in flight is joined, and
 * one that failed is retried.
 *
 * @param {Object} context - commit and dispatch, and the module state
 * @param {Object} requestPayload - the request params, `page` included
 * @param {Object} responseData - { payload, meta } from the API
 * @param {string} filterType - paging key of the list
 * @param {Function} [replaceScope] - conversation => boolean, see getConversationListScope
 */
export const buildConversationList = (
  context,
  requestPayload,
  responseData,
  filterType,
  replaceScope
) => {
  const { payload: conversationList, meta: metaData } = responseData;
  const isFirstPage = requestPayload.page === 1;
  context.commit(types.SET_ALL_CONVERSATION, {
    conversations: conversationList,
    replace: isFirstPage,
    replaceScope,
  });
  if (context.state?.instantSwitch && isSelectedWindowStale(context.state)) {
    context.dispatch('reconcileThread', { id: context.state.selectedChatId });
  }
  context.dispatch('conversationStats/set', metaData);
  context.dispatch(
    'conversationLabels/setBulkConversationLabels',
    conversationList
  );
  context.commit(types.CLEAR_LIST_LOADING_STATUS);
  setContacts(context.commit, conversationList);
  if (!requestPayload.page) {
    context.dispatch(
      'conversationPage/clearLoadError',
      { filter: filterType },
      { root: true }
    );
    return;
  }
  if (isFirstPage) {
    context.dispatch(
      'conversationPage/markListRefreshed',
      getConversationListKey(requestPayload),
      { root: true }
    );
  }
  setPageFilter({
    dispatch: context.dispatch,
    filter: filterType,
    page: requestPayload.page,
    markEndReached: !conversationList.length,
  });
};
