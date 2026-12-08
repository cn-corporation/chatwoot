import { computed, onBeforeUnmount, onMounted, watch } from 'vue';
import { useMapGetter, useStore } from 'dashboard/composables/store';
import { selectIdlePreloadCandidates } from 'dashboard/store/modules/conversations/threadWindow';

const HOVER_DWELL_MS = 150;

/**
 * Tells whether a press started on a control inside the card, such as the
 * selection checkbox or the show-labels button. Such a press does not open
 * the chat, so it must not preload it.
 *
 * @param {PointerEvent} event - pointerdown on the card root
 * @returns {boolean}
 */
const isPressOnCardControl = event => {
  const control = event.target?.closest?.('button, label, input');
  return !!control && !!event.currentTarget?.contains(control);
};

/**
 * Pointer handlers of a conversation card that preload its thread (spec B3),
 * with instant switch only.
 *
 * - `onPointerDown`: a primary mouse press without Ctrl/Cmd on a chat that is
 *   not open preloads at once (`press`). A touch or pen press preloads within
 *   the budget (`hover`), since it may start a scroll. A press on a control
 *   inside the card (checkbox, button) preloads nothing.
 * - `onPointerEnter`: a mouse resting 150 ms on the card preloads the chat it
 *   entered (`hover`). The id is read when the pointer enters, so the dwell
 *   always preloads the chat that was entered.
 * - `onPointerLeave`, and unmount, cancel the pending dwell.
 *
 * @param {Object} options
 * @param {() => number} options.chatId - id of the chat the card shows
 * @param {() => boolean} options.isActive - whether that chat is open
 * @returns {{onPointerDown: (event: PointerEvent) => void, onPointerEnter: (event: PointerEvent) => void, onPointerLeave: () => void}}
 */
export function useThreadPreload({ chatId, isActive }) {
  const store = useStore();
  const isInstantSwitchEnabled = useMapGetter('isInstantSwitchEnabled');
  let dwellTimer = null;

  const preload = (id, reason) =>
    store.dispatch('preloadThread', { id, reason });

  const onPointerLeave = () => {
    clearTimeout(dwellTimer);
    dwellTimer = null;
  };

  const onPointerDown = event => {
    if (
      !isInstantSwitchEnabled.value ||
      event.button !== 0 ||
      event.ctrlKey ||
      event.metaKey ||
      isActive() ||
      isPressOnCardControl(event)
    ) {
      return;
    }
    preload(chatId(), event.pointerType === 'mouse' ? 'press' : 'hover');
  };

  const onPointerEnter = event => {
    if (!isInstantSwitchEnabled.value || event.pointerType !== 'mouse') return;
    onPointerLeave();
    const id = chatId();
    dwellTimer = setTimeout(() => {
      dwellTimer = null;
      preload(id, 'hover');
    }, HOVER_DWELL_MS);
  };

  onBeforeUnmount(onPointerLeave);

  return { onPointerDown, onPointerEnter, onPointerLeave };
}

/**
 * Queues the idle preload of a list's top unread or waiting rows (spec B3c),
 * with instant switch only: once its first page is confirmed, whenever those
 * rows change (for example a top row gets an incoming message), and when the
 * document becomes visible again, since a hidden document drops the queue.
 * See selectIdlePreloadCandidates.
 *
 * @param {Object} options
 * @param {import('vue').Ref<Array<Object>>} options.rows - rows of the list, in display order
 * @param {import('vue').Ref<boolean>} options.isConfirmed - a page of the list has loaded
 */
export function useIdleThreadPreload({ rows, isConfirmed }) {
  const store = useStore();
  const isInstantSwitchEnabled = useMapGetter('isInstantSwitchEnabled');
  const selectedChat = useMapGetter('getSelectedChat');

  const candidateKey = computed(() =>
    isInstantSwitchEnabled.value && isConfirmed.value
      ? selectIdlePreloadCandidates(rows.value, selectedChat.value.id).join(',')
      : ''
  );

  const queue = key => {
    if (!key) return;
    store.dispatch('queueIdlePreload', key.split(',').map(Number));
  };

  const onVisibilityChange = () => {
    if (document.visibilityState === 'visible') {
      queue(candidateKey.value);
    }
  };

  watch(candidateKey, queue, { immediate: true });

  onMounted(() => {
    document.addEventListener('visibilitychange', onVisibilityChange);
  });

  onBeforeUnmount(() => {
    document.removeEventListener('visibilitychange', onVisibilityChange);
  });
}
