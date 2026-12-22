<script setup>
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useAlert } from 'dashboard/composables';
import { afterSwitchPaint } from 'dashboard/helper/afterSwitchPaint';
import { firstDepositView } from 'dashboard/helper/clientSummary';
import { copyTextToClipboard } from 'shared/helpers/clipboard';
import ClientSummaryAPI from 'dashboard/api/clientSummary';

const props = defineProps({
  conversationId: {
    type: [Number, String],
    default: null,
  },
});

const { t } = useI18n();
const summary = ref({});
const inviterId = computed(() => summary.value.inviter_id);
const firstDeposit = computed(() =>
  firstDepositView(summary.value.first_deposit)
);
let cancelPendingFetch = null;

/**
 * Loads who invited the player of the conversation and the player's first successful deposit. An answer for a
 * conversation the agent has already left is dropped. A failed lookup leaves both lines hidden, as for a player who has
 * neither; the server logs the reason.
 */
const fetchSummary = async conversationId => {
  try {
    const { data } = await ClientSummaryAPI.get(conversationId);
    if (conversationId === props.conversationId) summary.value = data;
  } catch {
    if (conversationId === props.conversationId) summary.value = {};
  }
};

const copyInviterId = async () => {
  await copyTextToClipboard(inviterId.value);
  useAlert(t('CONTACT_PANEL.COPY_SUCCESSFUL'));
};

watch(
  () => props.conversationId,
  conversationId => {
    cancelPendingFetch?.();
    summary.value = {};
    if (!conversationId) return;
    cancelPendingFetch = afterSwitchPaint(() => fetchSummary(conversationId));
  },
  { immediate: true }
);

onBeforeUnmount(() => {
  cancelPendingFetch?.();
});
</script>

<template>
  <div
    v-if="inviterId"
    class="flex flex-wrap items-center gap-x-2 text-sm text-n-slate-11"
    data-testid="contact-inviter"
  >
    <span class="text-n-slate-10">{{ $t('CONTACT_PANEL.LABEL_INVITER') }}</span>
    <span class="flex items-center gap-2 whitespace-nowrap">
      <span
        v-tooltip.left="$t('CONTACT_PANEL.COPY_INVITER')"
        class="cursor-pointer hover:text-n-slate-12"
        @click="copyInviterId"
      >
        {{ inviterId }}
      </span>
      <button
        v-tooltip.left="$t('CONTACT_PANEL.COPY_INVITER')"
        class="i-lucide-copy text-xs text-n-slate-10 hover:text-n-slate-12 cursor-pointer"
        @click="copyInviterId"
      />
    </span>
  </div>
  <div
    v-if="firstDeposit"
    class="flex flex-col gap-0.5 text-sm"
    data-testid="contact-first-deposit"
  >
    <div class="flex flex-wrap items-baseline gap-x-2">
      <span class="text-n-slate-10">{{
        $t('CONTACT_PANEL.LABEL_FIRST_DEPOSIT')
      }}</span>
      <span class="font-medium text-n-slate-12">{{ firstDeposit.main }}</span>
    </div>
    <span v-if="firstDeposit.details" class="text-xs text-n-slate-11">
      {{ firstDeposit.details }}
    </span>
  </div>
</template>
