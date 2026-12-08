<!-- eslint-disable no-continue -->
<script>
import { ref, provide } from 'vue';
// composable
import { useConfig } from 'dashboard/composables/useConfig';
import { useKeyboardEvents } from 'dashboard/composables/useKeyboardEvents';
import { useAI } from 'dashboard/composables/useAI';
import {
  useAISuggestions,
  findMessageAwaitingReply,
  isCustomerSpamming,
  isSuggestionFor,
  suggestionFiles,
} from 'dashboard/composables/useAISuggestions';
import { useSnakeCase } from 'dashboard/composables/useTransformKeys';
import { useSourceChannelColors } from 'dashboard/composables/useSourceChannelColors';

// components
import ReplyBox from './ReplyBox.vue';
import MessageList from 'next/message/MessageList.vue';
import ConversationLabelSuggestion from './conversation/LabelSuggestion.vue';
import AISuggestionBanner from './AISuggestionBanner.vue';
import AISuggestionCommentDialog from './AISuggestionCommentDialog.vue';
import Banner from 'dashboard/components/ui/Banner.vue';
import Spinner from 'dashboard/components-next/spinner/Spinner.vue';

// stores and apis
import { mapGetters } from 'vuex';
import ChatwootExtraAPI from 'dashboard/api/chatwootExtra';

// mixins
import inboxMixin, { INBOX_FEATURES } from 'shared/mixins/inboxMixin';

// utils
import { emitter } from 'shared/helpers/mitt';
import { getTypingUsersText } from '../../../helper/commons';
import { calculateScrollTop } from './helpers/scrollTopCalculationHelper';
import { LocalStorage } from 'shared/helpers/localStorage';
import { afterSwitchPaint } from 'dashboard/helper/afterSwitchPaint';
import {
  initialRenderFromId,
  nextRenderFromId,
} from 'dashboard/helper/renderCap';
import { oldestConfirmedId } from 'dashboard/store/modules/conversations/threadWindow';
import {
  filterDuplicateSourceMessages,
  getReadMessages,
  getUnreadMessages,
} from 'dashboard/helper/conversationHelper';

// constants
import { BUS_EVENTS } from 'shared/constants/busEvents';
import { REPLY_POLICY } from 'shared/constants/links';
import wootConstants from 'dashboard/constants/globals';
import { LOCAL_STORAGE_KEYS } from 'dashboard/constants/localStorage';
import { INBOX_TYPES } from 'dashboard/helper/inbox';

const OLDER_PAGE_RETRY_FIRST_MS = 5000;
const OLDER_PAGE_RETRY_MAX_MS = 60000;

export default {
  components: {
    MessageList,
    ReplyBox,
    Banner,
    ConversationLabelSuggestion,
    AISuggestionBanner,
    AISuggestionCommentDialog,
    Spinner,
  },
  mixins: [inboxMixin],
  setup() {
    const isPopOutReplyBox = ref(false);
    const conversationPanelRef = ref(null);
    const { isEnterprise } = useConfig();

    const keyboardEvents = {
      Escape: {
        action: () => {
          isPopOutReplyBox.value = false;
        },
      },
    };

    useKeyboardEvents(keyboardEvents);

    const {
      isAIIntegrationEnabled,
      isLabelSuggestionFeatureEnabled,
      fetchIntegrationsIfRequired,
      fetchLabelSuggestions,
    } = useAI();

    const {
      aiSuggestion,
      isLoadingSuggestion,
      suggestionError,
      hasCheckedSuggestion,
      isAISuggestionsEnabled,
      isAISuggestionsForced,
      isAISuggestionsActive,
      isReplyLocked,
      suggestionDeadline,
      setAISuggestionsEnabled,
      waitForSuggestion,
      refreshSuggestionPolicy,
      refreshSuggestionForMessage,
      clearSuggestion,
      rememberUsedSuggestion,
      reportUsedSuggestion,
      rejectSuggestion,
      getSuggestionRating,
      rateSuggestion,
      getSuggestionComment,
      commentOnSuggestion,
      getSuggestionNeedingComment,
      acceptedSuggestionAttributes,
      reportSentMessage,
    } = useAISuggestions();

    const { getSourceBgColor, getInboxBackgroundStyle } =
      useSourceChannelColors();

    provide('contextMenuElementTarget', conversationPanelRef);

    return {
      isEnterprise,
      isPopOutReplyBox,
      isAIIntegrationEnabled,
      isLabelSuggestionFeatureEnabled,
      fetchIntegrationsIfRequired,
      fetchLabelSuggestions,
      aiSuggestion,
      isLoadingSuggestion,
      suggestionError,
      hasCheckedSuggestion,
      isAISuggestionsEnabled,
      isAISuggestionsForced,
      isAISuggestionsActive,
      isReplyLocked,
      suggestionDeadline,
      setAISuggestionsEnabled,
      waitForSuggestion,
      refreshSuggestionPolicy,
      refreshSuggestionForMessage,
      clearSuggestion,
      rememberUsedSuggestion,
      reportUsedSuggestion,
      rejectSuggestion,
      getSuggestionRating,
      rateSuggestion,
      getSuggestionComment,
      commentOnSuggestion,
      getSuggestionNeedingComment,
      acceptedSuggestionAttributes,
      reportSentMessage,
      conversationPanelRef,
      getSourceBgColor,
      getInboxBackgroundStyle,
    };
  },
  data() {
    return {
      isLoadingPrevious: false,
      heightBeforeLoad: null,
      conversationPanel: null,
      hasUserScrolled: false,
      isProgrammaticScroll: false,
      messageSentSinceOpened: false,
      labelSuggestions: [],
      newMessagesWhileScrolledUp: 0,
      lastTrackedConversationId: null,
      lastMessageId: null,
      linkedConversationPagination: {
        active: false,
        currentIndex: 0,
        conversationId: null,
        allMessagesLoaded: false,
        separatorShown: false,
      },
      initialLoadComplete: false,
      pendingLinkedCheck: false,
      olderPageFailedId: null,
      conversationTasks: [],
      taskStatusMap: new Map(),
      suggestionCommentRequest: null,
      renderFromId: null,
    };
  },

  computed: {
    ...mapGetters({
      currentChat: 'getSelectedChat',
      currentUserId: 'getCurrentUserID',
      listLoadingStatus: 'getAllMessagesLoaded',
      currentAccountId: 'getCurrentAccountId',
      conversationFilters: 'getChatListFilters',
      appliedFilters: 'getAppliedConversationFiltersV2',
      isInstantSwitchEnabled: 'isInstantSwitchEnabled',
    }),
    isAllOperatorsTab() {
      // Check if viewing from all-operators tab (read-only mode for admins)
      return this.conversationFilters?.assigneeType === 'all-operators';
    },
    hasAppliedFilters() {
      return this.appliedFilters && this.appliedFilters.length > 0;
    },
    isReadOnlyMode() {
      // Read-only when viewing all-operators tab only
      // ReplyBox will handle disabling itself for resolved conversations
      return this.isAllOperatorsTab;
    },
    isOpen() {
      return this.currentChat?.status === wootConstants.STATUS_TYPE.OPEN;
    },
    shouldShowLabelSuggestions() {
      return (
        this.isOpen &&
        this.isEnterprise &&
        this.isAIIntegrationEnabled &&
        !this.messageSentSinceOpened
      );
    },
    inboxId() {
      return this.currentChat.inbox_id;
    },
    inbox() {
      return this.$store.getters['inboxes/getInbox'](this.inboxId);
    },
    messagesPanelBgStyle() {
      if (!this.inboxId) return {};
      return this.getInboxBackgroundStyle(this.inboxId);
    },
    typingUsersList() {
      const userList = this.$store.getters[
        'conversationTypingStatus/getUserList'
      ](this.currentChat.id);
      return userList;
    },
    isAnyoneTyping() {
      const userList = this.typingUsersList;
      return userList.length !== 0;
    },
    typingUserNames() {
      const userList = this.typingUsersList;
      if (this.isAnyoneTyping) {
        const [i18nKey, params] = getTypingUsersText(userList);
        return this.$t(i18nKey, params);
      }

      return '';
    },
    linkedChannels() {
      return this.$store.getters['linkedSourceChannels/getLinkedChannels'](
        this.currentChat?.id
      );
    },
    linkedMessages() {
      return this.$store.getters['linkedSourceChannels/getLinkedMessages'](
        this.currentChat?.id
      );
    },
    /**
     * The selected chat's own messages as the list shows them, without the
     * messages of linked conversations.
     */
    windowMessages() {
      const messages = this.currentChat.messages || [];
      let filteredMessages = messages;
      if (this.isAWhatsAppChannel) {
        filteredMessages = filterDuplicateSourceMessages(messages);
      }
      return filteredMessages.filter(
        m =>
          !m.content_attributes?.bot_system_message ||
          m.content_attributes?.bot_break_message ||
          m.content_attributes?.support_engine_auto_reply
      );
    },
    getMessages() {
      if (this.linkedMessages.length > 0) {
        return [...this.linkedMessages, ...this.windowMessages];
      }
      return this.windowMessages;
    },
    /**
     * Instant switch: true while older loaded messages of the selected chat
     * are not rendered yet (C2).
     */
    isRenderCapped() {
      return this.isInstantSwitchEnabled && this.renderFromId !== null;
    },
    /**
     * The messages handed to the list. While the render is capped these are
     * the window messages from `renderFromId` on, by id, so a window that
     * reconcile replaced with newer messages never renders empty. Messages
     * without a numeric id and messages pinned to the bottom as uncompleted
     * tasks are always rendered; linked messages wait for the full render.
     */
    renderedMessages() {
      if (!this.isRenderCapped) return this.getMessages;
      const pinnedIds = this.uncompletedTaskMessageIds;
      return this.windowMessages.filter(
        message =>
          typeof message.id !== 'number' ||
          message.id >= this.renderFromId ||
          pinnedIds.has(message.id)
      );
    },
    readMessages() {
      return getReadMessages(
        this.getMessages,
        this.currentChat.agent_last_seen_at
      );
    },
    unReadMessages() {
      return getUnreadMessages(
        this.getMessages,
        this.currentChat.agent_last_seen_at
      );
    },
    shouldShowSpinner() {
      const dataFetchedUndefined =
        this.currentChat && this.currentChat.dataFetched === undefined;
      const hasMessagesAndAllLoaded =
        (this.getMessages?.length ?? 0) > 0 && this.listLoadingStatus;
      const secondCondition = !this.listLoadingStatus && this.isLoadingPrevious;
      return (
        (dataFetchedUndefined && !hasMessagesAndAllLoaded) || secondCondition
      );
    },
    // Check there is a instagram inbox exists with the same instagram_id
    hasDuplicateInstagramInbox() {
      const instagramId = this.inbox.instagram_id;
      const { additional_attributes: additionalAttributes = {} } = this.inbox;
      const instagramInbox =
        this.$store.getters['inboxes/getInstagramInboxByInstagramId'](
          instagramId
        );

      return (
        this.inbox.channel_type === INBOX_TYPES.FB &&
        additionalAttributes.type === 'instagram_direct_message' &&
        instagramInbox
      );
    },

    replyWindowBannerMessage() {
      if (this.isAWhatsAppChannel) {
        return this.$t('CONVERSATION.TWILIO_WHATSAPP_CAN_REPLY');
      }
      if (this.isAPIInbox) {
        const { additional_attributes: additionalAttributes = {} } = this.inbox;
        if (additionalAttributes) {
          const {
            agent_reply_time_window_message: agentReplyTimeWindowMessage,
            agent_reply_time_window: agentReplyTimeWindow,
          } = additionalAttributes;
          return (
            agentReplyTimeWindowMessage ||
            this.$t('CONVERSATION.API_HOURS_WINDOW', {
              hours: agentReplyTimeWindow,
            })
          );
        }
        return '';
      }
      return this.$t('CONVERSATION.CANNOT_REPLY');
    },
    replyWindowLink() {
      if (this.isAFacebookInbox || this.isAnInstagramChannel) {
        return REPLY_POLICY.FACEBOOK;
      }
      if (this.isAWhatsAppCloudChannel) {
        return REPLY_POLICY.WHATSAPP_CLOUD;
      }
      if (!this.isAPIInbox) {
        return REPLY_POLICY.TWILIO_WHATSAPP;
      }
      return '';
    },
    replyWindowLinkText() {
      if (
        this.isAWhatsAppChannel ||
        this.isAFacebookInbox ||
        this.isAnInstagramChannel
      ) {
        return this.$t('CONVERSATION.24_HOURS_WINDOW');
      }
      if (!this.isAPIInbox) {
        return this.$t('CONVERSATION.TWILIO_WHATSAPP_24_HOURS_WINDOW');
      }
      return '';
    },
    unreadMessageCount() {
      return this.currentChat.unread_count || 0;
    },
    unreadMessageLabel() {
      const count =
        this.unreadMessageCount > 9 ? '9+' : this.unreadMessageCount;
      const label =
        this.unreadMessageCount > 1
          ? 'CONVERSATION.UNREAD_MESSAGES'
          : 'CONVERSATION.UNREAD_MESSAGE';
      return `${count} ${this.$t(label)}`;
    },
    inboxSupportsReplyTo() {
      const incoming = this.inboxHasFeature(INBOX_FEATURES.REPLY_TO);
      const outgoing =
        this.inboxHasFeature(INBOX_FEATURES.REPLY_TO_OUTGOING) &&
        !this.is360DialogWhatsAppChannel;

      return { incoming, outgoing };
    },
    normalizedTasks() {
      return this.conversationTasks.map(t => ({
        id: t.id,
        completed: t.completed ?? false,
        messageId: t.messageId ?? t.message_id ?? null,
        message: t.message ?? '',
        operatorName: t.operatorName ?? t.operator_name ?? '',
        createdAt: t.createdAt ?? t.created_at ?? null,
      }));
    },
    uncompletedTaskMessageIds() {
      const ids = new Set();
      this.taskStatusMap.forEach((status, messageId) => {
        if (!status.completed) {
          ids.add(messageId);
        }
      });
      const uncompletedApiTaskIds = new Set(
        this.normalizedTasks.filter(t => !t.completed).map(t => String(t.id))
      );
      // The tasks store is synced over SSE, so tasks created by other users
      // pin to the bottom immediately, before conversationTasks is refetched.
      this.$store.getters['tasks/getUncompletedTaskIds'](
        this.currentChat?.id
      ).forEach(taskId => uncompletedApiTaskIds.add(taskId));
      const messages = this.currentChat.messages || [];
      messages.forEach(m => {
        const tId =
          m.content_attributes?.task_id || m.content_attributes?.taskId;
        if (tId && uncompletedApiTaskIds.has(String(tId))) {
          ids.add(m.id);
        }
      });
      this.normalizedTasks
        .filter(t => !t.completed && t.messageId)
        .forEach(t => ids.add(t.messageId));
      return ids;
    },
    pendingTaskMessages() {
      const loadedTaskIds = new Set();
      (this.currentChat.messages || []).forEach(m => {
        const tId =
          m.content_attributes?.task_id || m.content_attributes?.taskId;
        if (tId) loadedTaskIds.add(String(tId));
      });
      const loadedMessageIds = new Set(
        this.isInstantSwitchEnabled
          ? (this.currentChat.messages || []).map(m => m.id)
          : []
      );
      return this.normalizedTasks
        .filter(
          t =>
            !t.completed &&
            !loadedTaskIds.has(String(t.id)) &&
            !loadedMessageIds.has(t.messageId)
        )
        .map(task => ({
          id: task.messageId ?? `pending-task-${task.id}`,
          content: task.message,
          private: true,
          message_type: 1,
          content_attributes: { task_id: task.id },
          created_at: task.createdAt
            ? Math.floor(new Date(task.createdAt).getTime() / 1000)
            : 0,
          sender: { name: task.operatorName, type: 'User' },
          status: 'sent',
          content_type: 'text',
          conversation_id: this.currentChat.id,
          attachments: [],
        }));
    },
    shouldShowNewMessagesIndicator() {
      return this.hasUserScrolled && this.newMessagesWhileScrolledUp > 0;
    },
    messageAwaitingReply() {
      return findMessageAwaitingReply(this.currentChat?.messages || []);
    },
    /**
     * Forced mode would keep the reply box locked while the customer keeps writing, so a flooding
     * customer can be answered at once; the agent's reply resets it.
     */
    isFloodUnlocked() {
      return (
        this.isAISuggestionsForced &&
        !!this.messageAwaitingReply &&
        isCustomerSpamming(this.currentChat?.messages || [])
      );
    },
    visibleAISuggestion() {
      const message = this.messageAwaitingReply;
      const suggestion = this.aiSuggestion;
      if (!message || !suggestion) return null;
      if (String(suggestion.conversationId) !== String(this.currentChat.id)) {
        return null;
      }
      return isSuggestionFor(suggestion, message.id) ? suggestion : null;
    },
    visibleAISuggestionRating() {
      return this.getSuggestionRating(this.visibleAISuggestion);
    },
    visibleAISuggestionComment() {
      return this.getSuggestionComment(this.visibleAISuggestion);
    },
    shouldShowAISuggestionBanner() {
      return (
        !this.isReadOnlyMode &&
        this.isAISuggestionsActive &&
        !!this.messageAwaitingReply
      );
    },
    isVisibleAISuggestionCommentRequired() {
      return (
        !!this.visibleAISuggestion &&
        !!this.getSuggestionNeedingComment(
          this.currentChat.id,
          this.messageAwaitingReply.id
        )
      );
    },
  },

  watch: {
    currentChat(newChat, oldChat) {
      if (newChat.id === oldChat.id) {
        return;
      }
      this.taskStatusMap.clear();
      if (this.isInstantSwitchEnabled) {
        this.labelSuggestions = [];
        this.conversationTasks = this.$store.getters[
          'tasks/getUncompletedTasks'
        ](newChat.id);
        this.deferSwitchWork(newChat.id);
      } else {
        this.fetchAllAttachmentsFromCurrentChat();
        this.fetchSuggestions();
        this.fetchConversationTasks();
      }
      this.messageSentSinceOpened = false;
      this.newMessagesWhileScrolledUp = 0;
      this.lastTrackedConversationId = newChat.id;
      const messages = this.getMessages;
      this.lastMessageId =
        messages.length > 0 ? messages[messages.length - 1].id : null;
      this.resetLinkedConversationPagination();
      if (this.isInstantSwitchEnabled) {
        this.startRenderCap();
      } else {
        this.fetchLinkedSourceChannels();
      }
      this.initialLoadComplete = false;
      this.pendingLinkedCheck = false;
      this.resetOlderPageRetry();
      setTimeout(() => {
        this.initialLoadComplete = true;
        this.checkAndTriggerLinkedLoading();
      }, 300);
      // Always scroll to bottom when switching conversations
      this.$nextTick(() => {
        if (this.conversationPanel) {
          this.scrollToBottom();
        }
      });
    },
    'getMessages.length'() {
      const currentConversationId = this.currentChat?.id;
      if (currentConversationId !== this.lastTrackedConversationId) {
        return;
      }

      const messages = this.getMessages;
      if (messages.length === 0) {
        return;
      }

      const lastMessage = messages[messages.length - 1];
      const currentLastMessageId = lastMessage?.id;

      // First time messages populate for this chat (cold cache / late websocket
      // batch). The currentChat watcher's scrollToBottom fired against an empty
      // panel, so re-pin now that we actually have content.
      if (!this.lastMessageId && !this.hasUserScrolled) {
        this.lastMessageId = currentLastMessageId;
        this.$nextTick(() => this.scrollToBottom());
        return;
      }

      if (
        this.lastMessageId &&
        currentLastMessageId &&
        currentLastMessageId > this.lastMessageId &&
        this.hasUserScrolled
      ) {
        let newMessageCount = 0;
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          if (messages[i].id > this.lastMessageId) {
            if (
              messages[i].private &&
              (messages[i].additional_attributes?.original_message_id ||
                messages[i].content_attributes?.original_message_id)
            ) {
              continue;
            }
            newMessageCount += 1;
          } else {
            break;
          }
        }
        this.newMessagesWhileScrolledUp += newMessageCount;
      }

      this.lastMessageId = currentLastMessageId;
    },
    'currentChat.windowReconciledAt'(reconciledAt) {
      if (
        !this.isInstantSwitchEnabled ||
        !reconciledAt ||
        this.$route.query.messageId ||
        this.hasUserScrolled
      ) {
        return;
      }
      this.$nextTick(() => this.scrollToBottom());
    },
    inboxId: {
      immediate: true,
      handler(inboxId) {
        if (inboxId) {
          this.getSourceBgColor(inboxId);
        }
      },
    },
    listLoadingStatus(allLoaded) {
      if (allLoaded) {
        this.$nextTick(() => this.checkAndTriggerLinkedLoading());
      }
    },
    linkedChannels(channels) {
      if (channels.length > 0) {
        this.$nextTick(() => this.checkAndTriggerLinkedLoading());
      }
    },
    messageAwaitingReply: {
      immediate: true,
      handler(message, previousMessage) {
        if (previousMessage && message?.id === previousMessage.id) return;
        this.syncAISuggestion();
      },
    },
    isAISuggestionsEnabled() {
      this.syncAISuggestion();
    },
    isReadOnlyMode() {
      this.syncAISuggestion();
    },
  },

  created() {
    this.resolveSuggestionComment = null;
    this.cancelSwitchWork = () => {};
    this.cancelRenderChunk = () => {};
    this.olderPageRetryTimer = null;
    this.olderPageRetryMs = OLDER_PAGE_RETRY_FIRST_MS;
    if (this.isInstantSwitchEnabled) {
      this.startRenderCap();
    }
    this.handleMessageSent = payload => {
      this.messageSentSinceOpened = true;
      this.reportSentMessage(payload);
    };

    emitter.on(BUS_EVENTS.SCROLL_TO_MESSAGE, this.onScrollToMessage);
    // when a new message comes in, we refetch the label suggestions
    emitter.on(BUS_EVENTS.FETCH_LABEL_SUGGESTIONS, this.fetchSuggestions);
    // when a message is sent we set the flag to true this hides the label suggestions,
    // until the chat is changed and the flag is reset in the watch for currentChat
    emitter.on(BUS_EVENTS.MESSAGE_SENT, this.handleMessageSent);
    emitter.on(BUS_EVENTS.TASK_CREATED, this.handleTaskCreated);
    emitter.on(BUS_EVENTS.TASK_COMPLETED, this.handleTaskCompleted);
    emitter.on(BUS_EVENTS.TASK_STATUS_LOADED, this.handleTaskStatusLoaded);
  },

  mounted() {
    this.addScrollListener();
    if (this.isInstantSwitchEnabled) {
      this.conversationTasks = this.$store.getters['tasks/getUncompletedTasks'](
        this.currentChat?.id
      );
      this.deferSwitchWork(this.currentChat?.id);
    } else {
      this.fetchAllAttachmentsFromCurrentChat();
      this.fetchSuggestions();
      this.fetchConversationTasks();
    }
    this.lastTrackedConversationId = this.currentChat?.id;
    const messages = this.getMessages;
    this.lastMessageId =
      messages.length > 0 ? messages[messages.length - 1].id : null;
    if (!this.isInstantSwitchEnabled) {
      this.fetchLinkedSourceChannels();
    }
    setTimeout(() => {
      this.initialLoadComplete = true;
      this.checkAndTriggerLinkedLoading();
    }, 300);
  },

  unmounted() {
    this.cancelSwitchWork();
    this.cancelRenderChunk();
    clearTimeout(this.olderPageRetryTimer);
    this.removeBusListeners();
    this.removeScrollListener();
  },

  methods: {
    handleTaskStatusLoaded({ taskId, messageId, completed }) {
      if (completed) {
        this.taskStatusMap.delete(messageId);
      } else {
        this.taskStatusMap.set(messageId, { taskId, completed });
      }
    },
    handleTaskCompleted({ messageId, taskId, conversationId }) {
      if (conversationId && conversationId !== this.currentChat?.id) return;
      this.taskStatusMap.delete(messageId);
      // SSE events carry messageId: null, so also clear entries by task id.
      this.taskStatusMap.forEach((status, mappedMessageId) => {
        if (String(status.taskId) === String(taskId)) {
          this.taskStatusMap.delete(mappedMessageId);
        }
      });
      const task = this.conversationTasks.find(
        t =>
          String(t.id) === String(taskId) ||
          (t.messageId ?? t.message_id) === messageId
      );
      if (task) {
        task.completed = true;
      }
      this.fetchConversationTasks();
    },
    handleTaskCreated({ conversationId }) {
      if (conversationId !== this.currentChat?.id) return;
      this.fetchConversationTasks();
    },
    async fetchConversationTasks() {
      if (!this.currentChat?.id) return;
      const conversationId = this.currentChat.id;
      try {
        const tasks = await ChatwootExtraAPI.getTasks(conversationId);
        if (
          this.isInstantSwitchEnabled &&
          this.currentChat?.id !== conversationId
        ) {
          return;
        }
        this.conversationTasks = tasks || [];
      } catch {
        this.conversationTasks = [];
      }
    },
    async fetchSuggestions() {
      // start empty, this ensures that the label suggestions are not shown
      this.labelSuggestions = [];

      if (this.isLabelSuggestionDismissed()) {
        return;
      }

      if (!this.isEnterprise) {
        return;
      }

      // method available in mixin, need to ensure that integrations are present
      await this.fetchIntegrationsIfRequired();

      if (!this.isLabelSuggestionFeatureEnabled) {
        return;
      }

      const conversationId = this.currentChat.id;
      const labelSuggestions = await this.fetchLabelSuggestions({
        conversationId,
      });
      if (
        this.isInstantSwitchEnabled &&
        this.currentChat.id !== conversationId
      ) {
        return;
      }
      this.labelSuggestions = labelSuggestions;

      // once the labels are fetched, we need to scroll to bottom
      // but we need to wait for the DOM to be updated
      // so we use the nextTick method
      this.$nextTick(() => {
        // this param is added to route, telling the UI to navigate to the message
        // it is triggered by the SCROLL_TO_MESSAGE method
        // see setActiveChat on ConversationView.vue for more info
        const { messageId } = this.$route.query;

        // only trigger the scroll to bottom if the user has not scrolled
        // and there's no active messageId that is selected in view
        if (!messageId && !this.hasUserScrolled) {
          this.scrollToBottom();
        }
      });
    },
    syncAISuggestion() {
      if (this.isReadOnlyMode) {
        this.clearSuggestion();
        return;
      }
      this.refreshSuggestionForMessage(
        this.currentChat?.id,
        this.messageAwaitingReply,
        this.currentChat?.inbox_id
      );
    },
    handleUseSuggestion(suggestionContent) {
      emitter.emit(BUS_EVENTS.INSERT_INTO_NORMAL_EDITOR, suggestionContent);
      const files = suggestionFiles(this.visibleAISuggestion);
      if (files.length) emitter.emit(BUS_EVENTS.ATTACH_FILES_TO_EDITOR, files);
      this.rememberUsedSuggestion(
        this.currentChat.id,
        this.visibleAISuggestion
      );
      this.reportUsedSuggestion(this.currentChat.id, this.visibleAISuggestion);
      this.clearSuggestion();
    },
    async handleDismissSuggestion() {
      const suggestion = this.visibleAISuggestion;
      const suggestionNeedingComment =
        await this.findSuggestionNeedingComment();
      if (
        suggestionNeedingComment &&
        !(await this.askForSuggestionComment(
          suggestionNeedingComment,
          'dismiss'
        ))
      ) {
        return;
      }
      this.rejectSuggestion(this.currentChat.id, suggestion);
      if (this.aiSuggestion === suggestion) this.clearSuggestion();
    },
    /**
     * The suggestion forced mode wants a comment on before `text` is sent, or before the shown
     * suggestion is dismissed when `text` is undefined. Forced mode is re-read first, so no comment
     * is demanded once the support engine is unreachable.
     */
    async findSuggestionNeedingComment(text) {
      const conversationId = this.currentChat.id;
      const messageId = this.messageAwaitingReply?.id;
      if (
        !messageId ||
        !this.getSuggestionNeedingComment(conversationId, messageId, text)
      ) {
        return null;
      }
      await this.refreshSuggestionPolicy(
        conversationId,
        this.currentChat.inbox_id
      );
      return this.getSuggestionNeedingComment(conversationId, messageId, text);
    },
    /**
     * Called by the reply box before a public reply is sent: resolves to true when the reply may
     * go out, asking for the comment forced mode requires first.
     */
    async confirmReplyAgainstSuggestion(text) {
      if (this.isFloodUnlocked) return true;
      const suggestion = await this.findSuggestionNeedingComment(text);
      return !suggestion || this.askForSuggestionComment(suggestion, 'send');
    },
    /**
     * Opens the required-comment dialog; resolves to true once the comment is saved, or to false
     * when the agent cancels.
     */
    askForSuggestionComment(suggestion, mode) {
      this.finishSuggestionComment(false);
      this.suggestionCommentRequest = {
        conversationId: this.currentChat.id,
        inboxId: this.currentChat.inbox_id,
        suggestion,
        mode,
        isSending: false,
        hasError: false,
        errorMessage: '',
      };
      this.$nextTick(() => this.$refs.suggestionCommentDialog?.open());
      return new Promise(resolve => {
        this.resolveSuggestionComment = resolve;
      });
    },
    finishSuggestionComment(isDone) {
      const resolve = this.resolveSuggestionComment;
      if (!resolve) return;
      this.resolveSuggestionComment = null;
      this.suggestionCommentRequest = null;
      if (isDone) this.$refs.suggestionCommentDialog?.close();
      resolve(isDone);
    },
    /**
     * Saves the required comment. When it cannot be saved the dialog stays open with an error,
     * unless forced mode no longer applies (the support engine went away), which lets the agent
     * go on without it.
     */
    async submitSuggestionComment(comment) {
      const request = this.suggestionCommentRequest;
      if (!request || request.isSending) return;
      request.isSending = true;
      request.hasError = false;
      request.errorMessage = '';
      const isSaved =
        (await this.commentOnSuggestion(
          request.conversationId,
          request.suggestion,
          comment
        )) ||
        !(await this.refreshSuggestionPolicy(
          request.conversationId,
          request.inboxId
        ));
      if (request !== this.suggestionCommentRequest) return;
      if (isSaved) {
        this.finishSuggestionComment(true);
        return;
      }
      request.isSending = false;
      request.hasError = true;
      request.errorMessage =
        this.getSuggestionComment(request.suggestion)?.error || '';
    },
    handleRateSuggestion(rating) {
      this.rateSuggestion(
        this.currentChat.id,
        this.visibleAISuggestion,
        rating
      );
    },
    handleCommentSuggestion(comment) {
      this.commentOnSuggestion(
        this.currentChat.id,
        this.visibleAISuggestion,
        comment
      );
    },
    handleReloadSuggestion() {
      const message = this.messageAwaitingReply;
      if (!this.currentChat?.id || !message) {
        return;
      }
      this.waitForSuggestion(this.currentChat.id, {
        inboxId: this.currentChat.inbox_id,
        messageId: message.id,
        waitMs: 0,
      });
    },
    handleDisableAISuggestions() {
      if (this.isAISuggestionsForced) return;
      this.setAISuggestionsEnabled(false);
    },
    aiSuggestionAttributesFor(text) {
      return this.acceptedSuggestionAttributes(this.currentChat?.id, text);
    },
    isLabelSuggestionDismissed() {
      return LocalStorage.getFlag(
        LOCAL_STORAGE_KEYS.DISMISSED_LABEL_SUGGESTIONS,
        this.currentAccountId,
        this.currentChat.id
      );
    },
    fetchAllAttachmentsFromCurrentChat() {
      this.$store.dispatch('fetchAllAttachments', this.currentChat.id);
    },
    /**
     * Instant switch: loads attachments (R3), label suggestions (R17), tasks (R9)
     * and linked channels (R4) once the switched-to chat has painted. A newer
     * switch or unmount cancels the pending run; a run for a chat that is no
     * longer selected does nothing.
     */
    deferSwitchWork(conversationId) {
      this.cancelSwitchWork();
      this.cancelSwitchWork = afterSwitchPaint(() => {
        if (this.currentChat.id !== conversationId) return;
        this.$store.dispatch('fetchAllAttachmentsIfMissing', conversationId);
        this.fetchSuggestions();
        this.fetchConversationTasks();
        this.fetchLinkedSourceChannels();
      });
    },
    /**
     * Instant switch (C2): caps the first render of the selected chat at its
     * newest window messages, or at every message from the first unread one
     * on, and schedules the older ones in idle chunks. A deep link to a
     * message renders everything. Linked messages never count.
     */
    startRenderCap() {
      this.cancelRenderChunk();
      const messages = this.windowMessages;
      const [firstUnread] = getUnreadMessages(
        messages,
        this.currentChat.agent_last_seen_at
      );
      this.renderFromId = this.$route.query.messageId
        ? null
        : initialRenderFromId(messages, firstUnread?.id);
      if (this.renderFromId !== null) {
        this.scheduleRenderChunk();
      }
    },
    scheduleRenderChunk() {
      this.cancelRenderChunk = afterSwitchPaint(() => this.renderOlderChunk());
    },
    /**
     * Renders the next older chunk of loaded messages above the rendered
     * ones and keeps the visible messages in place, then schedules the next
     * chunk. Once every loaded message is rendered, older pages and linked
     * messages may load.
     */
    renderOlderChunk() {
      this.cancelRenderChunk();
      this.setScrollParams();
      this.renderFromId = nextRenderFromId(
        this.windowMessages,
        this.renderFromId
      );
      this.$nextTick(() => {
        this.conversationPanel.scrollTop =
          this.scrollTopBeforeLoad +
          (this.conversationPanel.scrollHeight - this.heightBeforeLoad);
        if (this.renderFromId === null) {
          this.checkAndTriggerLinkedLoading();
        } else {
          this.scheduleRenderChunk();
        }
      });
    },
    removeBusListeners() {
      emitter.off(BUS_EVENTS.SCROLL_TO_MESSAGE, this.onScrollToMessage);
      emitter.off(BUS_EVENTS.FETCH_LABEL_SUGGESTIONS, this.fetchSuggestions);
      emitter.off(BUS_EVENTS.MESSAGE_SENT, this.handleMessageSent);
      emitter.off(BUS_EVENTS.TASK_CREATED, this.handleTaskCreated);
      emitter.off(BUS_EVENTS.TASK_COMPLETED, this.handleTaskCompleted);
      emitter.off(BUS_EVENTS.TASK_STATUS_LOADED, this.handleTaskStatusLoaded);
    },
    onScrollToMessage({ messageId = '' } = {}) {
      this.$nextTick(() => {
        const messageElement = document.getElementById('message' + messageId);
        if (messageElement) {
          this.isProgrammaticScroll = true;
          messageElement.scrollIntoView({ behavior: 'smooth' });
          this.fetchPreviousMessages();
        } else if (!this.hasUserScrolled) {
          this.scrollToBottom();
        }
      });
      this.makeMessagesRead();
    },
    addScrollListener() {
      this.conversationPanel = this.$el.querySelector('.conversation-panel');
      this.setScrollParams();
      this.conversationPanel.addEventListener('scroll', this.handleScroll);
      this.$nextTick(() => this.scrollToBottom());
      this.isLoadingPrevious = false;
    },
    removeScrollListener() {
      if (this.conversationPanel) {
        this.conversationPanel.removeEventListener('scroll', this.handleScroll);
        this.conversationPanel = null;
      }
    },
    scrollToBottom() {
      if (!this.conversationPanel) return;

      this.isProgrammaticScroll = true;

      let labelSuggestions =
        this.conversationPanel.querySelector('.label-suggestion');

      // if there are unread messages, anchor on the first unread message so it
      // sits in the viewport instead of pinning to the very bottom
      if (this.unreadMessageCount > 0) {
        const relevantMessages =
          this.conversationPanel.querySelectorAll('.message--unread');
        this.conversationPanel.scrollTop = calculateScrollTop(
          this.conversationPanel.scrollHeight,
          this.$el.scrollHeight,
          relevantMessages
        );
        return;
      }

      if (labelSuggestions) {
        this.conversationPanel.scrollTop = calculateScrollTop(
          this.conversationPanel.scrollHeight,
          this.$el.scrollHeight,
          [labelSuggestions]
        );
        return;
      }

      this.conversationPanel.scrollTop = this.conversationPanel.scrollHeight;
    },
    setScrollParams() {
      this.heightBeforeLoad = this.conversationPanel.scrollHeight;
      this.scrollTopBeforeLoad = this.conversationPanel.scrollTop;
    },

    async fetchPreviousMessages(scrollTop = 0) {
      if (this.isRenderCapped) return;
      this.setScrollParams();
      const shouldLoadMoreMessages =
        this.currentChat.dataFetched === true && !this.isLoadingPrevious;

      const isNearTop = scrollTop < 150;

      if (isNearTop && !this.isLoadingPrevious && shouldLoadMoreMessages) {
        if (this.linkedConversationPagination.active) {
          await this.fetchLinkedMessages();
          return;
        }

        if (this.listLoadingStatus) {
          this.checkAndTriggerLinkedLoading();
          return;
        }
        if (
          this.isInstantSwitchEnabled &&
          this.olderMessagesBefore() === undefined
        ) {
          return;
        }

        const conversationId = this.currentChat.id;
        this.isLoadingPrevious = true;
        try {
          const loaded = await this.$store.dispatch('fetchPreviousMessages', {
            conversationId,
            before: this.olderMessagesBefore(),
          });
          this.noteOlderPageResult(conversationId, loaded);
          const heightDifference =
            this.conversationPanel.scrollHeight - this.heightBeforeLoad;
          this.conversationPanel.scrollTop =
            this.scrollTopBeforeLoad + heightDifference;
          this.setScrollParams();
        } catch (error) {
          // Ignore Error
        } finally {
          this.isLoadingPrevious = false;
          this.$nextTick(() => this.checkAndTriggerLinkedLoading());
        }
      }
    },
    checkAndTriggerLinkedLoading() {
      if (!this.conversationPanel) return;
      if (this.isLoadingPrevious) return;
      if (this.isRenderCapped) return;
      if (this.linkedConversationPagination.allMessagesLoaded) return;

      if (!this.initialLoadComplete) {
        if (!this.pendingLinkedCheck) {
          this.pendingLinkedCheck = true;
          setTimeout(() => {
            this.pendingLinkedCheck = false;
            this.checkAndTriggerLinkedLoading();
          }, 350);
        }
        return;
      }

      const hasNoScrollbar =
        this.conversationPanel.scrollHeight <=
        this.conversationPanel.clientHeight;
      const isNearTop = this.conversationPanel.scrollTop < 150;
      const shouldLoad = hasNoScrollbar || isNearTop;

      if (!shouldLoad) return;

      if (!this.listLoadingStatus) {
        this.triggerCurrentConversationLoad();
        return;
      }

      if (this.linkedChannels.length === 0) return;

      if (!this.linkedConversationPagination.active) {
        this.linkedConversationPagination = {
          active: true,
          currentIndex: 0,
          conversationId: this.linkedChannels[0].conversation_id,
          allMessagesLoaded: false,
          separatorShown: false,
        };
      }

      this.fetchLinkedMessages();
    },
    /**
     * Returns the id of the message older messages are requested before.
     * With instant switch it is the oldest confirmed message of the window:
     * the first message can be a local resend, or not the lowest id, and the
     * store drops a page requested before any other id. It is undefined when
     * the window holds no confirmed message, and then nothing is requested.
     *
     * @returns {number|string|undefined}
     */
    olderMessagesBefore() {
      if (!this.isInstantSwitchEnabled) return this.currentChat.messages[0].id;
      return oldestConfirmedId(this.currentChat.messages);
    },
    /**
     * Records how the last older-page request of the selected conversation
     * ended; a request for a conversation left meanwhile changes nothing.
     * After a failure, such as a 409 while a retention session is active or
     * a network error, older pages stop loading on their own (see
     * triggerCurrentConversationLoad) until one delayed retry: 5 s after the
     * first failure, doubling after each further one up to 60 s. A scroll to
     * the top or reopening the conversation tries at once, and a page that
     * loads resets the delay.
     *
     * @param {number} conversationId
     * @param {boolean} loaded - whether the request succeeded
     */
    noteOlderPageResult(conversationId, loaded) {
      if (conversationId !== this.currentChat?.id) return;
      if (loaded) {
        this.resetOlderPageRetry();
        return;
      }
      this.olderPageFailedId = conversationId;
      this.scheduleOlderPageRetry(conversationId);
    },
    /**
     * Lets older pages of a conversation whose older page failed load on
     * their own again after the current retry delay, then doubles the delay
     * up to OLDER_PAGE_RETRY_MAX_MS. Replaces a retry already scheduled.
     *
     * @param {number} conversationId
     */
    scheduleOlderPageRetry(conversationId) {
      clearTimeout(this.olderPageRetryTimer);
      const delay = this.olderPageRetryMs;
      this.olderPageRetryMs = Math.min(delay * 2, OLDER_PAGE_RETRY_MAX_MS);
      this.olderPageRetryTimer = setTimeout(() => {
        this.olderPageRetryTimer = null;
        if (this.olderPageFailedId !== conversationId) return;
        this.olderPageFailedId = null;
        this.checkAndTriggerLinkedLoading();
      }, delay);
    },
    /**
     * Forgets an older-page failure: cancels its retry and sets the retry
     * delay back to OLDER_PAGE_RETRY_FIRST_MS.
     */
    resetOlderPageRetry() {
      clearTimeout(this.olderPageRetryTimer);
      this.olderPageRetryTimer = null;
      this.olderPageRetryMs = OLDER_PAGE_RETRY_FIRST_MS;
      this.olderPageFailedId = null;
    },
    async triggerCurrentConversationLoad() {
      if (this.isLoadingPrevious || this.listLoadingStatus) return;
      if (!this.currentChat?.messages?.length) return;
      if (this.olderPageFailedId === this.currentChat.id) return;
      if (
        this.isInstantSwitchEnabled &&
        this.olderMessagesBefore() === undefined
      ) {
        return;
      }

      const conversationId = this.currentChat.id;
      this.isLoadingPrevious = true;
      try {
        const loaded = await this.$store.dispatch('fetchPreviousMessages', {
          conversationId,
          before: this.olderMessagesBefore(),
        });
        this.noteOlderPageResult(conversationId, loaded);
      } catch (error) {
        // Ignore
      } finally {
        this.isLoadingPrevious = false;
        this.$nextTick(() => this.checkAndTriggerLinkedLoading());
      }
    },

    handleScroll(e) {
      if (this.isProgrammaticScroll) {
        // Reset the flag
        this.isProgrammaticScroll = false;
        this.hasUserScrolled = false;
        this.newMessagesWhileScrolledUp = 0;
      } else {
        const { scrollTop, scrollHeight, clientHeight } = e.target;
        const isNearBottom = scrollHeight - scrollTop - clientHeight < 50;
        this.hasUserScrolled = !isNearBottom;
        if (isNearBottom) {
          this.newMessagesWhileScrolledUp = 0;
        }
      }
      emitter.emit(BUS_EVENTS.ON_MESSAGE_LIST_SCROLL);
      if (this.isRenderCapped) {
        if (e.target.scrollTop < 150) this.renderOlderChunk();
        return;
      }
      this.fetchPreviousMessages(e.target.scrollTop);
    },

    makeMessagesRead() {
      this.$store.dispatch('markMessagesRead', { id: this.currentChat.id });
    },
    async handleMessageRetry(message) {
      if (!message) return;
      const payload = useSnakeCase(message);
      await this.$store.dispatch('sendMessageWithData', payload);
    },
    onNewMessagesIndicatorClick() {
      this.newMessagesWhileScrolledUp = 0;
      this.scrollToBottom();
    },
    async fetchLinkedSourceChannels() {
      if (!this.currentChat?.id) return;
      await this.$store.dispatch(
        'linkedSourceChannels/fetchLinkedSourceChannels',
        {
          conversationId: this.currentChat.id,
          cached: this.isInstantSwitchEnabled,
        }
      );
    },
    resetLinkedConversationPagination() {
      this.linkedConversationPagination = {
        active: false,
        currentIndex: 0,
        conversationId: null,
        allMessagesLoaded: false,
        separatorShown: false,
      };
      if (this.currentChat?.id) {
        this.$store.dispatch('linkedSourceChannels/clearLinkedMessages', {
          conversationId: this.currentChat.id,
        });
      }
    },
    getEarliestLinkedMessageId() {
      const linkedMessages = this.linkedMessages;
      if (linkedMessages.length === 0) return null;
      const realMessages = linkedMessages.filter(
        msg => !msg.isLinkedConversationSeparator
      );
      if (realMessages.length === 0) return null;
      return realMessages[0].id;
    },
    async fetchLinkedMessages() {
      if (this.linkedConversationPagination.allMessagesLoaded) return;

      this.isLoadingPrevious = true;
      try {
        if (!this.linkedConversationPagination.separatorShown) {
          const currentLinked =
            this.linkedChannels[this.linkedConversationPagination.currentIndex];
          this.insertLinkedConversationSeparator(currentLinked.contact_name);
          this.linkedConversationPagination.separatorShown = true;
        }

        const messages = await this.$store.dispatch(
          'linkedSourceChannels/fetchLinkedConversationMessages',
          {
            conversationId: this.currentChat.id,
            linkedConversationId:
              this.linkedConversationPagination.conversationId,
            before: this.getEarliestLinkedMessageId(),
          }
        );

        if (messages.length === 0) {
          const nextIndex = this.linkedConversationPagination.currentIndex + 1;
          if (nextIndex < this.linkedChannels.length) {
            this.linkedConversationPagination = {
              active: true,
              currentIndex: nextIndex,
              conversationId: this.linkedChannels[nextIndex].conversation_id,
              allMessagesLoaded: false,
              separatorShown: false,
            };
          } else {
            this.linkedConversationPagination.allMessagesLoaded = true;
            this.linkedConversationPagination.active = false;
          }
        }

        const heightDifference =
          this.conversationPanel.scrollHeight - this.heightBeforeLoad;
        this.conversationPanel.scrollTop =
          this.scrollTopBeforeLoad + heightDifference;
        this.setScrollParams();
      } catch (error) {
        // Ignore error
      } finally {
        this.isLoadingPrevious = false;
        this.$nextTick(() => {
          this.checkAndTriggerLinkedLoading();
        });
      }
    },
    insertLinkedConversationSeparator(contactName) {
      const separatorMessage = {
        id: `separator-${Date.now()}`,
        message_type: 'separator',
        content: contactName,
        isLinkedConversationSeparator: true,
        created_at: 0,
      };
      const existingMessages = this.linkedMessages;
      this.$store.commit('linkedSourceChannels/SET_LINKED_MESSAGES', {
        conversationId: this.currentChat.id,
        messages: [separatorMessage, ...existingMessages],
      });
    },
  },
};
</script>

<template>
  <div
    class="flex flex-col justify-between flex-grow h-full min-w-0 m-0 relative"
  >
    <Banner
      v-if="!currentChat.can_reply"
      color-scheme="alert"
      class="mx-2 mt-2 overflow-hidden rounded-lg"
      :banner-message="replyWindowBannerMessage"
      :href-link="replyWindowLink"
      :href-link-text="replyWindowLinkText"
    />
    <Banner
      v-else-if="hasDuplicateInstagramInbox"
      color-scheme="alert"
      class="mx-2 mt-2 overflow-hidden rounded-lg"
      :banner-message="$t('CONVERSATION.OLD_INSTAGRAM_INBOX_REPLY_BANNER')"
    />
    <MessageList
      ref="conversationPanelRef"
      class="conversation-panel flex-shrink flex-grow basis-px flex flex-col overflow-y-auto relative h-full m-0 pb-4"
      :style="messagesPanelBgStyle"
      :current-user-id="currentUserId"
      :first-unread-id="unReadMessages[0]?.id"
      :is-an-email-channel="isAnEmailChannel"
      :inbox-supports-reply-to="inboxSupportsReplyTo"
      :messages="renderedMessages"
      :uncompleted-task-message-ids="uncompletedTaskMessageIds"
      :pending-task-messages="pendingTaskMessages"
      @retry="handleMessageRetry"
    >
      <template #beforeAll>
        <transition name="slide-up">
          <!-- eslint-disable-next-line vue/require-toggle-inside-transition -->
          <li
            class="min-h-[4rem] flex flex-shrink-0 flex-grow-0 items-center flex-auto justify-center max-w-full mt-0 mr-0 mb-1 ml-0 relative first:mt-auto last:mb-0"
          >
            <Spinner v-if="shouldShowSpinner" class="text-n-brand" />
          </li>
        </transition>
      </template>
      <template #unreadBadge>
        <li
          v-show="unreadMessageCount != 0"
          class="list-none flex justify-center items-center"
        >
          <span
            class="shadow-lg rounded-full bg-n-brand text-white text-xs font-medium my-2.5 mx-auto px-2.5 py-1.5"
          >
            {{ unreadMessageLabel }}
          </span>
        </li>
      </template>
      <template #after>
        <ConversationLabelSuggestion
          v-if="shouldShowLabelSuggestions"
          :suggested-labels="labelSuggestions"
          :chat-labels="currentChat.labels"
          :conversation-id="currentChat.id"
        />
      </template>
    </MessageList>
    <!-- New messages indicator -->
    <transition name="slide-up">
      <button
        v-if="shouldShowNewMessagesIndicator"
        type="button"
        class="absolute bottom-72 left-1/2 -translate-x-1/2 z-10 flex items-center gap-2 px-4 py-2.5 bg-n-brand hover:bg-n-brand-hover text-white text-sm font-medium rounded-full shadow-lg transition-all cursor-pointer"
        @click="onNewMessagesIndicatorClick"
      >
        <svg
          class="w-4 h-4"
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
        >
          <path
            stroke-linecap="round"
            stroke-linejoin="round"
            stroke-width="2"
            d="M19 14l-7 7m0 0l-7-7m7 7V3"
          />
        </svg>
        <span>
          {{
            newMessagesWhileScrolledUp === 1
              ? $t('CONVERSATION.NEW_MESSAGE')
              : $t('CONVERSATION.NEW_MESSAGES', {
                  count: newMessagesWhileScrolledUp,
                })
          }}
        </span>
        <span
          class="flex items-center justify-center min-w-[1.25rem] h-5 px-1.5 bg-white text-n-brand text-xs font-bold rounded-full"
        >
          {{ newMessagesWhileScrolledUp }}
        </span>
      </button>
    </transition>
    <div
      class="flex relative flex-col"
      :class="{
        'modal-mask': isPopOutReplyBox,
        'bg-n-background': !isPopOutReplyBox,
      }"
    >
      <div
        v-if="isAnyoneTyping"
        class="absolute flex items-center w-full h-0 -top-7"
      >
        <div
          class="flex py-2 pr-4 pl-5 shadow-md rounded-full bg-white dark:bg-n-solid-3 text-n-slate-11 text-xs font-semibold my-2.5 mx-auto"
        >
          {{ typingUserNames }}
          <img
            class="w-6 ltr:ml-2 rtl:mr-2"
            src="assets/images/typing.gif"
            alt="Someone is typing"
          />
        </div>
      </div>
      <div v-if="shouldShowAISuggestionBanner" class="px-4">
        <AISuggestionBanner
          :suggestion="visibleAISuggestion"
          :is-loading="isLoadingSuggestion"
          :error="suggestionError"
          :is-empty="hasCheckedSuggestion && !visibleAISuggestion"
          :rating="visibleAISuggestionRating"
          :comment="visibleAISuggestionComment"
          :is-forced="isAISuggestionsForced"
          :locked-until="
            isReplyLocked && !isFloodUnlocked ? suggestionDeadline : 0
          "
          :is-flooding="isFloodUnlocked"
          :is-comment-required="
            isVisibleAISuggestionCommentRequired && !isFloodUnlocked
          "
          @use-suggestion="handleUseSuggestion"
          @dismiss="handleDismissSuggestion"
          @reload="handleReloadSuggestion"
          @disable="handleDisableAISuggestions"
          @rate="handleRateSuggestion"
          @comment="handleCommentSuggestion"
        />
      </div>
      <ReplyBox
        v-if="!isReadOnlyMode"
        :pop-out-reply-box="isPopOutReplyBox"
        :is-locked-by-ai-suggestion="isReplyLocked && !isFloodUnlocked"
        :is-flood-unlocked="isFloodUnlocked"
        :before-send-reply="confirmReplyAgainstSuggestion"
        :ai-suggestion-attributes="aiSuggestionAttributesFor"
        @update:pop-out-reply-box="isPopOutReplyBox = $event"
      />
      <AISuggestionCommentDialog
        ref="suggestionCommentDialog"
        :suggestion="suggestionCommentRequest?.suggestion"
        :mode="suggestionCommentRequest?.mode"
        :is-sending="!!suggestionCommentRequest?.isSending"
        :has-error="!!suggestionCommentRequest?.hasError"
        :error-message="suggestionCommentRequest?.errorMessage || ''"
        @submit="submitSuggestionComment"
        @cancel="finishSuggestionComment(false)"
      />
    </div>
  </div>
</template>

<style scoped lang="scss">
.modal-mask {
  @apply fixed;

  &::v-deep {
    .ProseMirror-woot-style {
      @apply max-h-[25rem];
    }

    .reply-box {
      @apply border border-n-weak max-w-[75rem] w-[70%];

      &.is-private {
        @apply dark:border-n-amber-3/30 border-n-amber-12/5;
      }
    }

    .reply-box .reply-box__top {
      @apply relative min-h-[27.5rem];
    }

    .reply-box__top .input {
      @apply min-h-[27.5rem];
    }

    .emoji-dialog {
      @apply absolute ltr:left-auto rtl:right-auto bottom-1;
    }
  }
}
</style>
