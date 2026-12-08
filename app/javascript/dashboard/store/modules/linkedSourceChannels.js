import LinkedSourceChannelsAPI from '../../api/linkedSourceChannels';
import MessageApi from '../../api/inbox/message';
import ChatwootExtraAPI from '../../api/chatwootExtra';
import { linkedChannelsMemo } from '../../helper/ttlMemo';

const state = {
  linkedChannels: {},
  linkedMessages: {},
  loadingStatus: {},
};

export const getters = {
  getLinkedChannels: $state => conversationId => {
    return $state.linkedChannels[conversationId] || [];
  },
  getLinkedContactName: $state => conversationId => {
    const channels = $state.linkedChannels[conversationId] || [];
    return channels.length > 0 ? channels[0].contact_name : null;
  },
  getLinkedConversationLabels: $state => conversationId => {
    const channels = $state.linkedChannels[conversationId] || [];
    if (channels.length === 0) return [];
    const labelList = channels[0].cached_label_list;
    if (!labelList) return [];
    return labelList
      .split(',')
      .map(l => l.trim())
      .filter(Boolean);
  },
  hasLinkedSourceChannels: $state => conversationId => {
    const channels = $state.linkedChannels[conversationId] || [];
    return channels.length > 0;
  },
  getLinkedMessages: $state => conversationId => {
    return $state.linkedMessages[conversationId] || [];
  },
  isLoadingLinkedChannels: $state => conversationId => {
    return $state.loadingStatus[conversationId] || false;
  },
};

const sourceChannelReads = new Map();

/**
 * `getSourceChannel` shared per inbox for the session.
 * A rejected read is forgotten, so the next call retries it.
 * @param {number} inboxId
 * @returns {Promise<Object>}
 */
const getSessionSourceChannel = inboxId => {
  if (!sourceChannelReads.has(inboxId)) {
    const read = ChatwootExtraAPI.getSourceChannel(inboxId);
    read.catch(() => sourceChannelReads.delete(inboxId));
    sourceChannelReads.set(inboxId, read);
  }
  return sourceChannelReads.get(inboxId);
};

/**
 * Keeps the linked channels whose source channel is in the current inbox's club.
 * Every linked channel is kept when the current inbox's source cannot be read;
 * a linked channel whose source cannot be read is dropped.
 * With `parallel` every source read starts at once. Otherwise each read starts
 * after the previous one settled, and none starts once the current source
 * decides the result.
 * @param {Array} linkedChannels
 * @param {number} currentInboxId
 * @param {{ getSource: (inboxId: number) => Promise<Object>, parallel: boolean }} options
 * @returns {Promise<{ channels: Array, isComplete: boolean }>}
 *   `isComplete` is false when a source read failed.
 */
const validateClubIds = async (
  linkedChannels,
  currentInboxId,
  { getSource, parallel }
) => {
  const readClubId = inboxId =>
    getSource(inboxId).then(
      source => ({ clubId: source?.data?.clubId }),
      () => ({ failed: true })
    );
  const linkedInboxIds = linkedChannels.map(channel => channel.inbox_id);
  const currentRead = readClubId(currentInboxId);
  const parallelLinkedReads = parallel
    ? Promise.all(linkedInboxIds.map(readClubId))
    : null;

  const current = await currentRead;
  if (current.failed) return { channels: linkedChannels, isComplete: false };
  if (!current.clubId) return { channels: [], isComplete: true };

  const linkedReads = await (parallelLinkedReads ||
    linkedInboxIds.reduce(
      async (previousReads, inboxId) => [
        ...(await previousReads),
        await readClubId(inboxId),
      ],
      Promise.resolve([])
    ));
  return {
    channels: linkedChannels.filter(
      (_, index) => linkedReads[index].clubId === current.clubId
    ),
    isComplete: linkedReads.every(read => !read.failed),
  };
};

export const actions = {
  /**
   * Loads the conversation's linked channels and keeps those of the current
   * inbox's club. With `cached`, the current inbox is the conversation's own,
   * a stored result younger than 5 minutes is reused, source reads are shared
   * per inbox and run in parallel, and only a result without failed reads is
   * remembered.
   */
  async fetchLinkedSourceChannels(
    { commit, rootGetters, state: $state },
    { conversationId, cached = false }
  ) {
    if (
      cached &&
      linkedChannelsMemo.isFresh(conversationId) &&
      $state.linkedChannels[conversationId] !== undefined
    ) {
      return $state.linkedChannels[conversationId];
    }
    commit('SET_LOADING_STATUS', { conversationId, status: true });
    try {
      const response = await LinkedSourceChannelsAPI.get(conversationId);
      const linkedChannels = response.data?.linked_channels || [];

      const currentChat = cached
        ? rootGetters.getConversationById(conversationId)
        : rootGetters.getSelectedChat;
      const currentInboxId = currentChat?.inbox_id;

      if (!currentInboxId || linkedChannels.length === 0) {
        commit('SET_LINKED_CHANNELS', { conversationId, channels: [] });
        if (cached && currentInboxId) linkedChannelsMemo.mark(conversationId);
        return [];
      }

      const { channels: validatedChannels, isComplete } = await validateClubIds(
        linkedChannels,
        currentInboxId,
        cached
          ? { getSource: getSessionSourceChannel, parallel: true }
          : {
              getSource: inboxId => ChatwootExtraAPI.getSourceChannel(inboxId),
              parallel: false,
            }
      );
      commit('SET_LINKED_CHANNELS', {
        conversationId,
        channels: validatedChannels,
      });
      if (cached && isComplete) linkedChannelsMemo.mark(conversationId);
      return validatedChannels;
    } catch (error) {
      commit('SET_LINKED_CHANNELS', { conversationId, channels: [] });
      return [];
    } finally {
      commit('SET_LOADING_STATUS', { conversationId, status: false });
    }
  },

  async fetchLinkedConversationMessages(
    { commit, state: $state },
    { conversationId, linkedConversationId, before }
  ) {
    try {
      const params = { conversationId: linkedConversationId };
      if (before) {
        params.before = before;
      }
      const response = await MessageApi.getPreviousMessages(params);
      const messages = response.data?.payload || [];

      const existingMessages = $state.linkedMessages[conversationId] || [];
      const newMessages = [...messages, ...existingMessages];

      commit('SET_LINKED_MESSAGES', { conversationId, messages: newMessages });
      return messages;
    } catch (error) {
      return [];
    }
  },

  clearLinkedMessages({ commit }, { conversationId }) {
    commit('SET_LINKED_MESSAGES', { conversationId, messages: [] });
  },

  clearLinkedChannels({ commit }, { conversationId }) {
    commit('SET_LINKED_CHANNELS', { conversationId, channels: [] });
    commit('SET_LINKED_MESSAGES', { conversationId, messages: [] });
  },
};

export const mutations = {
  SET_LINKED_CHANNELS($state, { conversationId, channels }) {
    $state.linkedChannels = {
      ...$state.linkedChannels,
      [conversationId]: channels,
    };
  },
  SET_LINKED_MESSAGES($state, { conversationId, messages }) {
    $state.linkedMessages = {
      ...$state.linkedMessages,
      [conversationId]: messages,
    };
  },
  SET_LOADING_STATUS($state, { conversationId, status }) {
    $state.loadingStatus = {
      ...$state.loadingStatus,
      [conversationId]: status,
    };
  },
};

export default {
  namespaced: true,
  state,
  getters,
  actions,
  mutations,
};
