<script setup>
import { ref, computed, watch, onBeforeUnmount } from 'vue';
import { useI18n } from 'vue-i18n';
import { useAlert } from 'dashboard/composables';
import BonusRequestsAPI from 'dashboard/api/bonusRequests';
import Button from 'dashboard/components-next/button/Button.vue';
import Input from 'dashboard/components-next/input/Input.vue';
import TextArea from 'dashboard/components-next/textarea/TextArea.vue';
import Spinner from 'dashboard/components-next/spinner/Spinner.vue';
import {
  MAX_BONUS_COMMENT_LENGTH,
  isRealPlayerId,
  formatCmsTime,
  statusTone,
  chipStatusBadge,
  hasActiveBonusRequests,
  bonusRequestError,
} from 'dashboard/helper/bonusRequests';

const props = defineProps({
  conversationId: {
    type: [Number, String],
    required: true,
  },
});

const REFRESH_INTERVAL_MS = 30000;
const TONE_CLASSES = {
  amber: 'bg-n-amber-3 text-n-amber-11',
  teal: 'bg-n-teal-3 text-n-teal-11',
  ruby: 'bg-n-ruby-3 text-n-ruby-11',
  slate: 'bg-n-slate-3 text-n-slate-11',
};

const { t } = useI18n();

const statusLabels = computed(() => ({
  pending: t('CONVERSATION_SIDEBAR.BONUS_REQUESTS.STATUS.PENDING'),
  approving: t('CONVERSATION_SIDEBAR.BONUS_REQUESTS.STATUS.APPROVING'),
  approved: t('CONVERSATION_SIDEBAR.BONUS_REQUESTS.STATUS.APPROVED'),
  rejected: t('CONVERSATION_SIDEBAR.BONUS_REQUESTS.STATUS.REJECTED'),
}));
const chipLabels = computed(() => ({
  pending: t('CONVERSATION_SIDEBAR.BONUS_REQUESTS.CHIP_STATUS.PENDING'),
  in_progress: t('CONVERSATION_SIDEBAR.BONUS_REQUESTS.CHIP_STATUS.IN_PROGRESS'),
  completed: t('CONVERSATION_SIDEBAR.BONUS_REQUESTS.CHIP_STATUS.COMPLETED'),
  rejected: t('CONVERSATION_SIDEBAR.BONUS_REQUESTS.CHIP_STATUS.REJECTED'),
  failed: t('CONVERSATION_SIDEBAR.BONUS_REQUESTS.CHIP_STATUS.FAILED'),
  other: t('CONVERSATION_SIDEBAR.BONUS_REQUESTS.CHIP_STATUS.OTHER'),
}));
const errorLabels = computed(() => ({
  invalid_player_id: t(
    'CONVERSATION_SIDEBAR.BONUS_REQUESTS.ERRORS.INVALID_PLAYER_ID'
  ),
  invalid_comment: t(
    'CONVERSATION_SIDEBAR.BONUS_REQUESTS.ERRORS.INVALID_COMMENT'
  ),
  invalid_request_key: t(
    'CONVERSATION_SIDEBAR.BONUS_REQUESTS.ERRORS.INVALID_REQUEST_KEY'
  ),
  rate_limited: t('CONVERSATION_SIDEBAR.BONUS_REQUESTS.ERRORS.RATE_LIMITED'),
  not_configured: t(
    'CONVERSATION_SIDEBAR.BONUS_REQUESTS.ERRORS.NOT_CONFIGURED'
  ),
  cms_timeout: t('CONVERSATION_SIDEBAR.BONUS_REQUESTS.ERRORS.CMS_TIMEOUT'),
  cms_unavailable: t(
    'CONVERSATION_SIDEBAR.BONUS_REQUESTS.ERRORS.CMS_UNAVAILABLE'
  ),
  generic: t('CONVERSATION_SIDEBAR.BONUS_REQUESTS.ERRORS.GENERIC'),
}));

const items = ref([]);
const playerId = ref(null);
const telegramId = ref(null);
const isLoading = ref(false);
const hasLoaded = ref(false);
const loadError = ref('');
const isFormOpen = ref(false);
const isSending = ref(false);
const form = ref({ playerId: '', comment: '' });

let requestKey = null;
let fetchSequence = 0;
let refreshTimer = null;

const trimmedPlayerId = computed(() => form.value.playerId.trim());
const playerIdError = computed(() =>
  trimmedPlayerId.value && !isRealPlayerId(trimmedPlayerId.value)
    ? errorLabels.value.invalid_player_id
    : ''
);
const canSubmit = computed(
  () =>
    isRealPlayerId(trimmedPlayerId.value) &&
    form.value.comment.trim().length > 0 &&
    !isSending.value
);
const playerSummary = computed(() =>
  t('CONVERSATION_SIDEBAR.BONUS_REQUESTS.PLAYER', {
    playerId: playerId.value || '—',
    telegramId: telegramId.value || '—',
  })
);

const toneClass = tone => TONE_CLASSES[tone];
const statusLabel = status => statusLabels.value[status] || status;
const errorText = error => {
  const { text, code } = bonusRequestError(error);
  return text || errorLabels.value[code];
};

const stopRefresh = () => {
  clearTimeout(refreshTimer);
  refreshTimer = null;
};

const scheduleRefresh = fetchList => {
  stopRefresh();
  if (!hasActiveBonusRequests(items.value)) return;
  refreshTimer = setTimeout(
    () => fetchList({ silent: true }),
    REFRESH_INTERVAL_MS
  );
};

/**
 * Loads the player's requests for the current conversation. A response for a conversation the agent has already
 * left is dropped, and the list refreshes itself while a decision or a chip transfer is pending.
 */
const fetchRequests = async ({ silent = false } = {}) => {
  fetchSequence += 1;
  const sequence = fetchSequence;
  stopRefresh();
  if (!silent) isLoading.value = true;
  try {
    const { data } = await BonusRequestsAPI.get(props.conversationId);
    if (sequence !== fetchSequence) return;
    items.value = data.payload;
    playerId.value = data.player_id;
    telegramId.value = data.telegram_id;
    loadError.value = '';
    hasLoaded.value = true;
    scheduleRefresh(fetchRequests);
  } catch (error) {
    if (sequence === fetchSequence) {
      loadError.value = errorText(error);
    }
  } finally {
    if (sequence === fetchSequence) isLoading.value = false;
  }
};

const openForm = () => {
  form.value = { playerId: playerId.value || '', comment: '' };
  isFormOpen.value = true;
};

const closeForm = () => {
  isFormOpen.value = false;
  form.value = { playerId: '', comment: '' };
};

/**
 * Puts the request the CMS returned at the top of the list. The list is not fetched again: the dashboard's axios
 * wrapper answers a GET repeated within 3 s from its cache, which would bring back the list without this request.
 * A fetch still in flight is dropped, as it was started before the request existed.
 */
const showCreatedRequest = item => {
  fetchSequence += 1;
  isLoading.value = false;
  hasLoaded.value = true;
  loadError.value = '';
  items.value = [item, ...items.value.filter(row => row.id !== item.id)];
  scheduleRefresh(fetchRequests);
};

/**
 * Sends the form. The request key stays the same until the form changes, so a retry after a timeout or a double
 * click returns the request already stored instead of creating a second one.
 */
const submit = async () => {
  if (!canSubmit.value) return;
  const conversationId = props.conversationId;
  if (!requestKey) requestKey = window.crypto.randomUUID();
  isSending.value = true;
  try {
    const { data } = await BonusRequestsAPI.create(conversationId, {
      playerId: trimmedPlayerId.value,
      comment: form.value.comment.trim(),
      requestKey,
    });
    const sentMessage = data.duplicate
      ? t('CONVERSATION_SIDEBAR.BONUS_REQUESTS.SENT_DUPLICATE', {
          id: data.payload.id,
        })
      : t('CONVERSATION_SIDEBAR.BONUS_REQUESTS.SENT', { id: data.payload.id });
    useAlert(sentMessage);
    if (conversationId !== props.conversationId) return;
    closeForm();
    showCreatedRequest(data.payload);
  } catch (error) {
    useAlert(errorText(error));
  } finally {
    isSending.value = false;
  }
};

watch(
  form,
  () => {
    requestKey = null;
  },
  { deep: true }
);

watch(
  () => props.conversationId,
  () => {
    items.value = [];
    playerId.value = null;
    telegramId.value = null;
    loadError.value = '';
    hasLoaded.value = false;
    fetchSequence += 1;
    closeForm();
    stopRefresh();
    if (props.conversationId) fetchRequests();
  },
  { immediate: true }
);

onBeforeUnmount(() => {
  fetchSequence += 1;
  stopRefresh();
});
</script>

<template>
  <div class="flex flex-col gap-3 px-4 py-3 text-n-slate-12">
    <div class="flex items-center justify-between gap-2">
      <span class="text-xs truncate text-n-slate-11">{{ playerSummary }}</span>
      <Button
        v-tooltip.left="$t('CONVERSATION_SIDEBAR.BONUS_REQUESTS.REFRESH')"
        xs
        ghost
        slate
        icon="i-lucide-refresh-cw"
        :is-loading="isLoading"
        :disabled="!conversationId"
        @click="fetchRequests()"
      />
    </div>

    <form
      v-if="isFormOpen"
      class="flex flex-col gap-2"
      @submit.prevent="submit"
    >
      <Input
        v-model="form.playerId"
        size="sm"
        :label="$t('CONVERSATION_SIDEBAR.BONUS_REQUESTS.FORM.PLAYER_ID')"
        :placeholder="
          $t('CONVERSATION_SIDEBAR.BONUS_REQUESTS.FORM.PLAYER_ID_PLACEHOLDER')
        "
        :message="playerIdError"
        :message-type="playerIdError ? 'error' : 'info'"
        :disabled="isSending"
      />
      <TextArea
        v-model="form.comment"
        :label="$t('CONVERSATION_SIDEBAR.BONUS_REQUESTS.FORM.COMMENT')"
        :placeholder="
          $t('CONVERSATION_SIDEBAR.BONUS_REQUESTS.FORM.COMMENT_PLACEHOLDER')
        "
        :max-length="MAX_BONUS_COMMENT_LENGTH"
        :disabled="isSending"
        show-character-count
        auto-height
      />
      <p class="m-0 text-xs text-n-slate-11">
        {{ $t('CONVERSATION_SIDEBAR.BONUS_REQUESTS.FORM.HINT') }}
      </p>
      <div class="flex justify-end gap-2">
        <Button
          type="button"
          sm
          faded
          slate
          :label="$t('CONVERSATION_SIDEBAR.BONUS_REQUESTS.FORM.CANCEL')"
          :disabled="isSending"
          @click="closeForm"
        />
        <Button
          type="submit"
          sm
          :label="$t('CONVERSATION_SIDEBAR.BONUS_REQUESTS.FORM.SUBMIT')"
          :is-loading="isSending"
          :disabled="!canSubmit"
        />
      </div>
    </form>
    <Button
      v-else
      sm
      faded
      icon="i-lucide-gift"
      :label="$t('CONVERSATION_SIDEBAR.BONUS_REQUESTS.NEW')"
      :disabled="!hasLoaded && !loadError"
      @click="openForm"
    />

    <div v-if="!hasLoaded && !loadError" class="flex justify-center p-2">
      <Spinner :size="20" class="text-n-brand" />
    </div>
    <p v-else-if="loadError" class="m-0 text-sm text-n-ruby-11">
      {{ loadError }}
    </p>
    <p v-else-if="!items.length" class="m-0 text-sm text-n-slate-11">
      {{ $t('CONVERSATION_SIDEBAR.BONUS_REQUESTS.EMPTY') }}
    </p>
    <ul v-else class="flex flex-col gap-2 p-0 m-0 list-none">
      <li
        v-for="item in items"
        :key="item.id"
        class="flex flex-col gap-1 p-2 rounded-lg outline outline-1 outline-n-weak"
      >
        <div class="flex items-center justify-between gap-2 text-xs">
          <span class="text-n-slate-11">
            {{
              $t('CONVERSATION_SIDEBAR.BONUS_REQUESTS.ITEM_TITLE', {
                id: item.id,
                time: formatCmsTime(item.created_at),
              })
            }}
          </span>
          <span
            class="px-1.5 py-0.5 rounded-md"
            :class="toneClass(statusTone(item.status))"
          >
            {{ statusLabel(item.status) }}
          </span>
        </div>
        <p class="m-0 text-sm break-words whitespace-pre-wrap line-clamp-4">
          {{ item.comment }}
        </p>
        <span class="text-xs text-n-slate-11">
          {{
            $t('CONVERSATION_SIDEBAR.BONUS_REQUESTS.SENT_BY', {
              name: item.sent_by,
              playerId: item.player_id,
            })
          }}
        </span>
        <div
          v-if="item.approved_amount != null || item.chip_task_status"
          class="flex flex-wrap items-center gap-2 text-xs"
        >
          <span v-if="item.approved_amount != null">
            {{
              $t('CONVERSATION_SIDEBAR.BONUS_REQUESTS.APPROVED_AMOUNT', {
                amount: item.approved_amount,
              })
            }}
          </span>
          <span
            v-if="chipStatusBadge(item.chip_task_status)"
            class="px-1.5 py-0.5 rounded-md"
            :class="toneClass(chipStatusBadge(item.chip_task_status).tone)"
          >
            {{ chipLabels[chipStatusBadge(item.chip_task_status).status] }}
          </span>
        </div>
        <span
          v-if="item.resolution_comment || item.resolved_by"
          class="text-xs break-words text-n-slate-11"
        >
          {{
            $t('CONVERSATION_SIDEBAR.BONUS_REQUESTS.RESOLUTION', {
              name: item.resolved_by || '—',
              comment: item.resolution_comment || '—',
            })
          }}
        </span>
      </li>
    </ul>
  </div>
</template>
