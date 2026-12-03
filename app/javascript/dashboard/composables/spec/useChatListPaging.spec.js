import { ref, nextTick } from 'vue';
import { mount } from '@vue/test-utils';
import {
  useChatListPaging,
  PREFETCH_ROOT_MARGIN,
} from 'dashboard/composables/chatlist/useChatListPaging';
import IntersectionObserverSentinel from 'dashboard/components/IntersectionObserver.vue';

const deferred = () => {
  let resolve;
  const promise = new Promise(res => {
    resolve = res;
  });
  return { promise, resolve };
};

const setup = (overrides = {}) => {
  const state = {
    scrollerRef: ref(null),
    generation: ref(1),
    hasEndReached: ref(false),
    isListLoading: ref(false),
    hasLoadError: ref(false),
    ...overrides,
  };
  return { state, paging: useChatListPaging(state) };
};

describe('useChatListPaging', () => {
  describe('early prefetch trigger', () => {
    let observers;

    beforeEach(() => {
      observers = [];
      window.IntersectionObserver = class {
        constructor(callback, options) {
          this.callback = callback;
          this.options = options;
          this.observe = vi.fn();
          this.disconnect = vi.fn();
          observers.push(this);
        }
      };
    });

    afterEach(() => {
      delete window.IntersectionObserver;
    });

    it('observes against the scroll container with one list height of bottom margin', () => {
      const el = document.createElement('div');
      const { paging } = setup({ scrollerRef: ref({ $el: el }) });
      expect(paging.prefetchObserverOptions.value).toEqual({
        root: el,
        rootMargin: '0px 0px 100% 0px',
      });
      expect(PREFETCH_ROOT_MARGIN).toBe('0px 0px 100% 0px');
    });

    it('asks for the next page as soon as the sentinel enters the extended area', async () => {
      const el = document.createElement('div');
      const { paging } = setup({ scrollerRef: ref({ $el: el }) });
      const wrapper = mount(IntersectionObserverSentinel, {
        props: { options: paging.prefetchObserverOptions.value },
      });
      await nextTick();

      const [observer] = observers;
      expect(observer.options).toMatchObject({
        root: el,
        rootMargin: '0px 0px 100% 0px',
      });

      observer.callback([{ isIntersecting: false }]);
      expect(wrapper.emitted('observed')).toBeUndefined();
      observer.callback([{ isIntersecting: true }]);
      expect(wrapper.emitted('observed')).toHaveLength(1);
    });
  });

  describe('single in-flight page request', () => {
    it('ignores triggers while a page request is pending', async () => {
      const { paging } = setup();
      const request = deferred();
      const fetchNextPage = vi.fn(() => request.promise);

      const first = paging.loadNextPage(fetchNextPage);
      paging.loadNextPage(fetchNextPage);
      paging.loadNextPage(fetchNextPage);
      expect(fetchNextPage).toHaveBeenCalledTimes(1);
      expect(paging.isPageRequestInFlight.value).toBe(true);

      request.resolve();
      await first;
      expect(paging.isPageRequestInFlight.value).toBe(false);
      paging.loadNextPage(fetchNextPage);
      expect(fetchNextPage).toHaveBeenCalledTimes(2);
    });

    it('counts a tracked first page request as in flight', async () => {
      const { paging } = setup();
      const request = deferred();
      const fetchNextPage = vi.fn();

      const tracked = paging.trackPageRequest(request.promise);
      paging.loadNextPage(fetchNextPage);
      expect(fetchNextPage).not.toHaveBeenCalled();

      request.resolve();
      await tracked;
      paging.loadNextPage(fetchNextPage);
      expect(fetchNextPage).toHaveBeenCalledTimes(1);
    });

    it('does not let a request of the previous list block the new one', async () => {
      const { state, paging } = setup();
      const oldRequest = deferred();
      const newRequest = deferred();

      const old = paging.loadNextPage(() => oldRequest.promise);
      state.generation.value = 2;
      const fetchNextPage = vi.fn(() => newRequest.promise);
      paging.loadNextPage(fetchNextPage);
      expect(fetchNextPage).toHaveBeenCalledTimes(1);

      oldRequest.resolve();
      await old;
      expect(paging.isPageRequestInFlight.value).toBe(true);
      paging.loadNextPage(fetchNextPage);
      expect(fetchNextPage).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['the list ended', { hasEndReached: ref(true) }],
      ['a list request is loading', { isListLoading: ref(true) }],
      ['the last page failed', { hasLoadError: ref(true) }],
    ])('does not request a page when %s', (_, overrides) => {
      const { paging } = setup(overrides);
      const fetchNextPage = vi.fn();
      paging.loadNextPage(fetchNextPage);
      expect(fetchNextPage).not.toHaveBeenCalled();
    });

    it('requests the failed page again on an explicit retry', () => {
      const { paging } = setup({ hasLoadError: ref(true) });
      const fetchNextPage = vi.fn();
      paging.loadNextPage(fetchNextPage, true);
      expect(fetchNextPage).toHaveBeenCalledWith(true);
    });
  });

  it('scrolls the list back to the first row', () => {
    const scrollToItem = vi.fn();
    const { paging } = setup({ scrollerRef: ref({ scrollToItem }) });
    paging.scrollToTop();
    expect(scrollToItem).toHaveBeenCalledWith(0);
  });
});
