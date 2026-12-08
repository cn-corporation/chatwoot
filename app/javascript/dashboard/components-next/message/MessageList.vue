<script setup>
import { computed, reactive, watch, onBeforeUnmount } from 'vue';
import Message from './Message.vue';
import MessageListItem from './MessageListItem.vue';
import LinkedConversationSeparator from './LinkedConversationSeparator.vue';
import { MESSAGE_TYPES } from './constants.js';
import { useCamelCase } from 'dashboard/composables/useTransformKeys';
import { useMapGetter } from 'dashboard/composables/store.js';
import MessageApi from 'dashboard/api/inbox/message.js';

const props = defineProps({
  currentUserId: {
    type: Number,
    required: true,
  },
  firstUnreadId: {
    type: Number,
    default: null,
  },
  isAnEmailChannel: {
    type: Boolean,
    default: false,
  },
  inboxSupportsReplyTo: {
    type: Object,
    default: () => ({ incoming: false, outgoing: false }),
  },
  messages: {
    type: Array,
    default: () => [],
  },
  uncompletedTaskMessageIds: {
    type: Set,
    default: () => new Set(),
  },
  pendingTaskMessages: {
    type: Array,
    default: () => [],
  },
});

const emit = defineEmits(['retry']);

const isInstantSwitchEnabled = useMapGetter('isInstantSwitchEnabled');

/**
 * Reads a key of a message's nested attributes, whether the message and the
 * attributes use camelCase or snake_case keys.
 * @param {Object|undefined} attributes - The message's nested attributes
 * @param {String} camelKey - The key in camelCase
 * @param {String} snakeKey - The key in snake_case
 * @returns {*} - The value, or undefined when absent
 */
const nestedAttribute = (attributes, camelKey, snakeKey) =>
  attributes?.[camelKey] ?? attributes?.[snakeKey];

/**
 * Reads a top-level key of a message by its presence: the camelCase key when
 * the message has it, null included, otherwise the snake_case key.
 * @param {Object} message - A camelCase or snake_case message
 * @param {String} camelKey - The key in camelCase
 * @param {String} snakeKey - The key in snake_case
 * @returns {*} - The value
 */
const topLevelValue = (message, camelKey, snakeKey) =>
  camelKey in message ? message[camelKey] : message[snakeKey];

/**
 * Gets the id of the message a private note was written about.
 * @param {Object} message - A camelCase or snake_case message
 * @returns {Number|undefined} - The original message id
 */
const originalMessageIdOf = message =>
  nestedAttribute(
    message.additionalAttributes ?? message.additional_attributes,
    'originalMessageId',
    'original_message_id'
  );

/**
 * Gets the id of the task a message belongs to.
 * @param {Object} message - A camelCase or snake_case message
 * @returns {Number|String|undefined} - The task id
 */
const taskIdOf = message =>
  nestedAttribute(
    message.contentAttributes ?? message.content_attributes,
    'taskId',
    'task_id'
  );

/**
 * Gets the id of the message a message replies to.
 * @param {Object} message - A camelCase or snake_case message
 * @returns {Number|undefined} - The quoted message id
 */
const inReplyToIdOf = message =>
  nestedAttribute(
    message.contentAttributes ?? message.content_attributes,
    'inReplyTo',
    'in_reply_to'
  );

/**
 * Orders messages for display: private notes go right before the message
 * they were written about, and messages of uncompleted tasks are pinned to
 * the bottom. Reads camelCase and snake_case messages alike and returns the
 * same objects.
 * @param {Array} list - The messages in loaded order
 * @param {Function} isPinned - Tells whether a message id belongs to an
 * uncompleted task; asked only for task messages
 * @returns {Array} - The messages in display order
 */
const orderMessages = (list, isPinned) => {
  const notesByOriginalId = new Map();
  const otherMessages = [];

  list.forEach(message => {
    const origId = message.private && originalMessageIdOf(message);
    if (origId) {
      if (!notesByOriginalId.has(origId)) {
        notesByOriginalId.set(origId, []);
      }
      notesByOriginalId.get(origId).push(message);
    } else {
      otherMessages.push(message);
    }
  });

  let ordered;
  if (notesByOriginalId.size === 0) {
    ordered = otherMessages;
  } else {
    ordered = [];
    otherMessages.forEach(message => {
      const relatedNotes = notesByOriginalId.get(message.id);
      if (relatedNotes) {
        ordered.push(...relatedNotes);
      }
      ordered.push(message);
    });
  }

  const regularMessages = [];
  const uncompletedTasks = [];

  ordered.forEach(message => {
    const taskId = taskIdOf(message);
    if (taskId && isPinned(message.id)) {
      uncompletedTasks.push(message);
    } else {
      regularMessages.push(message);
    }
  });

  return [...regularMessages, ...uncompletedTasks];
};

/**
 * Tells whether a message id belongs to an uncompleted task. The id set is
 * read only when asked, so the list depends on it only while it shows a task
 * message.
 * @param {Number|String} id - A message id
 * @returns {Boolean} - Whether the message is pinned to the bottom
 */
const isPinnedTask = id => props.uncompletedTaskMessageIds.has(id);

const allMessages = computed(() => {
  if (isInstantSwitchEnabled.value) {
    return [
      ...orderMessages(props.messages, isPinnedTask),
      ...props.pendingTaskMessages,
    ];
  }

  const camelCasedMessages = useCamelCase(props.messages, { deep: true });
  const ordered = orderMessages(camelCasedMessages, isPinnedTask);

  const camelCasedPending = useCamelCase(props.pendingTaskMessages, {
    deep: true,
  });

  return [...ordered, ...camelCasedPending];
});

/**
 * Instant switch: the listed messages by id, so a reply finds the message it
 * quotes without a scan and gets the same object on every render.
 */
const messageById = computed(
  () => new Map(props.messages.map(message => [message.id, message]))
);

const currentChat = useMapGetter('getSelectedChat');

// Cache for fetched reply messages to avoid duplicate API calls
// Limited to 100 entries to prevent unbounded memory growth
const MAX_CACHE_SIZE = 100;
const fetchedReplyMessages = reactive(new Map());

// Clear cache when conversation changes to prevent memory accumulation
watch(
  () => currentChat.value?.id,
  () => {
    fetchedReplyMessages.clear();
  }
);

// Clear cache on component unmount
onBeforeUnmount(() => {
  fetchedReplyMessages.clear();
});

/**
 * Fetches a specific message from the API by trying to get messages around it
 * @param {number} messageId - The ID of the message to fetch
 * @param {number} conversationId - The ID of the conversation
 * @returns {Promise<Object|null>} - The fetched message or null if not found/error
 */
const fetchReplyMessage = async (messageId, conversationId) => {
  // Return cached result if already fetched
  if (fetchedReplyMessages.has(messageId)) {
    return fetchedReplyMessages.get(messageId);
  }

  try {
    const response = await MessageApi.getPreviousMessages({
      conversationId,
      before: messageId + 100,
      after: messageId - 100,
    });

    const messages = response.data?.payload || [];
    const targetMessage = messages.find(msg => msg.id === messageId);

    if (targetMessage) {
      const camelCaseMessage = useCamelCase(targetMessage);

      // Implement LRU eviction: remove oldest entry if cache is full
      if (fetchedReplyMessages.size >= MAX_CACHE_SIZE) {
        const firstKey = fetchedReplyMessages.keys().next().value;
        fetchedReplyMessages.delete(firstKey);
      }

      fetchedReplyMessages.set(messageId, camelCaseMessage);
      return camelCaseMessage;
    }

    // Cache null result to avoid repeated API calls
    if (fetchedReplyMessages.size >= MAX_CACHE_SIZE) {
      const firstKey = fetchedReplyMessages.keys().next().value;
      fetchedReplyMessages.delete(firstKey);
    }
    fetchedReplyMessages.set(messageId, null);
    return null;
  } catch (error) {
    if (fetchedReplyMessages.size >= MAX_CACHE_SIZE) {
      const firstKey = fetchedReplyMessages.keys().next().value;
      fetchedReplyMessages.delete(firstKey);
    }
    fetchedReplyMessages.set(messageId, null);
    return null;
  }
};

/**
 * Determines if a message should be grouped with the next message. Reads
 * camelCase and snake_case messages alike.
 * @param {Number} index - Index of the current message
 * @param {Array} searchList - Array of messages to check
 * @returns {Boolean} - Whether the message should be grouped with next
 */
const shouldGroupWithNext = (index, searchList) => {
  if (index === searchList.length - 1) return false;

  const current = searchList[index];
  const next = searchList[index + 1];

  if (next.status === 'failed') return false;

  const nextSenderId =
    topLevelValue(next, 'senderId', 'sender_id') ?? next.sender?.id;
  const currentSenderId =
    topLevelValue(current, 'senderId', 'sender_id') ?? current.sender?.id;
  const hasSameSender = nextSenderId === currentSenderId;

  const nextMessageType = topLevelValue(next, 'messageType', 'message_type');
  const currentMessageType = topLevelValue(
    current,
    'messageType',
    'message_type'
  );

  const areBothTemplates =
    nextMessageType === MESSAGE_TYPES.TEMPLATE &&
    currentMessageType === MESSAGE_TYPES.TEMPLATE;

  if (!hasSameSender || areBothTemplates) return false;

  if (currentMessageType !== nextMessageType) return false;

  const nextCreatedAt = topLevelValue(next, 'createdAt', 'created_at');
  const currentCreatedAt = topLevelValue(current, 'createdAt', 'created_at');

  // Check if messages are in the same minute by rounding down to nearest minute
  return Math.floor(nextCreatedAt / 60) === Math.floor(currentCreatedAt / 60);
};

/**
 * Finds the message a reply quotes: among the listed messages, then among the
 * selected chat's loaded messages (a quoted message can be loaded but not
 * rendered yet), then in the fetch cache. Starts a fetch and returns null when
 * none has it. The found object is returned as is, so with instant switch on
 * an unchanged reply gets the same reference on every render.
 * @param {Object} parentMessage - The message containing the reply reference
 * @returns {Object|null} - The message being replied to, or null if not found
 */
const replyFor = parentMessage => {
  if (!parentMessage) return null;

  const inReplyToMessageId = inReplyToIdOf(parentMessage);

  if (!inReplyToMessageId) return null;

  // Try to find in current messages first
  let replyMessage = isInstantSwitchEnabled.value
    ? messageById.value.get(inReplyToMessageId)
    : props.messages?.find(msg => msg.id === inReplyToMessageId);

  // Then try store messages
  if (!replyMessage && currentChat.value?.messages) {
    replyMessage = currentChat.value.messages.find(
      msg => msg.id === inReplyToMessageId
    );
  }

  // Then check fetch cache
  if (!replyMessage && fetchedReplyMessages.has(inReplyToMessageId)) {
    replyMessage = fetchedReplyMessages.get(inReplyToMessageId);
  }

  // If still not found and we have conversation context, fetch it
  if (!replyMessage && currentChat.value?.id) {
    fetchReplyMessage(inReplyToMessageId, currentChat.value.id);
    return null; // Let UI handle loading state
  }

  return replyMessage || null;
};

/**
 * Gets the message that was replied to
 * @param {Object} parentMessage - The message containing the reply reference
 * @returns {Object|null} - The message being replied to, or null if not found
 */
const getInReplyToMessage = parentMessage => {
  const replyMessage = replyFor(parentMessage);
  return replyMessage ? useCamelCase(replyMessage) : null;
};
</script>

<template>
  <ul class="px-4 bg-n-background">
    <slot name="beforeAll" />
    <template v-for="(message, index) in allMessages" :key="message.id">
      <slot
        v-if="firstUnreadId && message.id === firstUnreadId"
        name="unreadBadge"
      />
      <LinkedConversationSeparator
        v-if="message.isLinkedConversationSeparator"
        :contact-name="message.content"
      />
      <MessageListItem
        v-else-if="isInstantSwitchEnabled"
        :message="message"
        :in-reply-to="replyFor(message)"
        :group-with-next="shouldGroupWithNext(index, allMessages)"
        :is-email-inbox="isAnEmailChannel"
        :inbox-supports-reply-to="inboxSupportsReplyTo"
        :current-user-id="currentUserId"
        @retry="emit('retry', $event)"
      />
      <Message
        v-else
        v-bind="message"
        :is-email-inbox="isAnEmailChannel"
        :in-reply-to="getInReplyToMessage(message)"
        :group-with-next="shouldGroupWithNext(index, allMessages)"
        :inbox-supports-reply-to="inboxSupportsReplyTo"
        :current-user-id="currentUserId"
        data-clarity-mask="True"
        @retry="emit('retry', message)"
      />
    </template>
    <slot name="after" />
  </ul>
</template>
