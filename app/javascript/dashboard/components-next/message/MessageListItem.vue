<script setup>
import { computed } from 'vue';
import Message from './Message.vue';
import { useCamelCase } from 'dashboard/composables/useTransformKeys';

const props = defineProps({
  message: {
    type: Object,
    required: true,
  },
  inReplyTo: {
    type: Object,
    default: null,
  },
  groupWithNext: {
    type: Boolean,
    default: false,
  },
  isEmailInbox: {
    type: Boolean,
    default: false,
  },
  inboxSupportsReplyTo: {
    type: Object,
    required: true,
  },
  currentUserId: {
    type: Number,
    required: true,
  },
});

const emit = defineEmits(['retry']);

const camel = computed(() => useCamelCase(props.message, { deep: true }));

const camelReply = computed(() =>
  props.inReplyTo ? useCamelCase(props.inReplyTo) : null
);
</script>

<template>
  <Message
    v-bind="camel"
    :is-email-inbox="isEmailInbox"
    :in-reply-to="camelReply"
    :group-with-next="groupWithNext"
    :inbox-supports-reply-to="inboxSupportsReplyTo"
    :current-user-id="currentUserId"
    data-clarity-mask="True"
    @retry="emit('retry', camel)"
  />
</template>
