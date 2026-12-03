import { ref, computed } from 'vue';

export const PREFETCH_ROOT_MARGIN = '0px 0px 100% 0px';

/**
 * Paging of the conversation list. The next page is requested while about one
 * list height of rows is still below the viewport, and at most one page
 * request of the current list generation is in flight. A list reset (tab,
 * filter or view switch) bumps the generation, so a request left over from the
 * previous list never blocks the new one.
 *
 * @param {Object} options
 * @param {import('vue').Ref} options.scrollerRef - DynamicScroller ref, its element is the scroll container
 * @param {import('vue').Ref<number>} options.generation - conversationPage generation
 * @param {import('vue').Ref<boolean>} options.hasEndReached - the list has no more pages
 * @param {import('vue').Ref<boolean>} options.isListLoading - a list request is loading
 * @param {import('vue').Ref<boolean>} options.hasLoadError - the last page request failed
 * @returns {Object} prefetchObserverOptions, isPageRequestInFlight, trackPageRequest, loadNextPage, scrollToTop
 */
export function useChatListPaging({
  scrollerRef,
  generation,
  hasEndReached,
  isListLoading,
  hasLoadError,
}) {
  const requestGeneration = ref(null);

  const isPageRequestInFlight = computed(
    () =>
      requestGeneration.value !== null &&
      requestGeneration.value === generation.value
  );

  const prefetchObserverOptions = computed(() => ({
    root: scrollerRef.value?.$el,
    rootMargin: PREFETCH_ROOT_MARGIN,
  }));

  /**
   * Marks a page request of the current generation as in flight until it settles.
   *
   * @param {Promise|undefined} request
   * @returns {Promise}
   */
  const trackPageRequest = request => {
    const startedIn = generation.value;
    requestGeneration.value = startedIn;
    return Promise.resolve(request).finally(() => {
      if (requestGeneration.value === startedIn) {
        requestGeneration.value = null;
      }
    });
  };

  /**
   * Requests the next page unless the list ended, is loading, already has a
   * page request in flight, or failed (an explicit retry passes the failure).
   *
   * @param {Function} fetchNextPage - retry => Promise
   * @param {boolean} [retry=false]
   * @returns {Promise|undefined}
   */
  const loadNextPage = (fetchNextPage, retry = false) => {
    if (
      hasEndReached.value ||
      isListLoading.value ||
      isPageRequestInFlight.value ||
      (hasLoadError.value && !retry)
    ) {
      return undefined;
    }
    return trackPageRequest(fetchNextPage(retry));
  };

  /**
   * Scrolls the list back to its first row.
   */
  const scrollToTop = () => {
    scrollerRef.value?.scrollToItem(0);
  };

  return {
    prefetchObserverOptions,
    isPageRequestInFlight,
    trackPageRequest,
    loadNextPage,
    scrollToTop,
  };
}
