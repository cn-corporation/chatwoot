import { watch } from 'vue';
import { useStore } from 'dashboard/composables/store';
import { useAccount } from 'dashboard/composables/useAccount';
import { FEATURE_FLAGS } from 'dashboard/featureFlags';
import types from 'dashboard/store/mutation-types';

/**
 * Mirrors the `instant_switch` account feature into `conversations.instantSwitch`.
 * The watcher is synchronous so mutations and the first router-view render
 * read the flag before the next tick.
 */
export function useInstantSwitchFlag() {
  const store = useStore();
  const { accountId } = useAccount();

  watch(
    () =>
      store.getters['accounts/isFeatureEnabledonAccount'](
        accountId.value,
        FEATURE_FLAGS.INSTANT_SWITCH
      ),
    enabled => {
      store.commit(types.SET_INSTANT_SWITCH, Boolean(enabled));
    },
    { immediate: true, flush: 'sync' }
  );
}
