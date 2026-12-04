import { mount } from '@vue/test-utils';
import { defineComponent, h, nextTick, ref } from 'vue';
import ImageBubble from '../bubbles/Image.vue';
import { provideMessageContext } from '../provider.js';

vi.mock('../bubbles/Base.vue', async () => {
  const { h: render } = await import('vue');
  return {
    default: {
      render() {
        return render('div', this.$slots.default());
      },
    },
  };
});

vi.mock(
  'dashboard/components/widgets/conversation/components/GalleryView.vue',
  () => ({ default: { render: () => null } })
);

const store = { getters: { getSelectedChatAttachments: [] } };

const dataUrl = '/rails/active_storage/blobs/redirect/signed-id/photo.jpg';

const mountBubble = () =>
  mount(
    defineComponent({
      setup() {
        provideMessageContext({
          attachments: ref([
            { id: 1, fileType: 'image', dataUrl, width: 90, height: 67 },
          ]),
        });
        return () => h(ImageBubble);
      },
    }),
    {
      global: {
        plugins: [
          {
            install(app) {
              app.config.globalProperties.$store = store;
            },
          },
        ],
      },
    }
  );

const unavailableText = 'This image is no longer available.';

const failImageLoad = async wrapper => {
  await wrapper.find('img').trigger('error');
};

describe('ImageBubble', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reloads a failed image after 0.5s and 1.5s before showing it as unavailable', async () => {
    const wrapper = mountBubble();
    const firstImage = wrapper.find('img').element;

    await failImageLoad(wrapper);
    await vi.advanceTimersByTimeAsync(499);
    expect(wrapper.find('img').element).toBe(firstImage);
    await vi.advanceTimersByTimeAsync(1);
    const secondImage = wrapper.find('img').element;
    expect(secondImage).not.toBe(firstImage);
    expect(wrapper.find('img').attributes('src')).toBe(dataUrl);
    expect(wrapper.text()).not.toContain(unavailableText);

    await failImageLoad(wrapper);
    await vi.advanceTimersByTimeAsync(1499);
    expect(wrapper.find('img').element).toBe(secondImage);
    await vi.advanceTimersByTimeAsync(1);
    expect(wrapper.find('img').element).not.toBe(secondImage);
    expect(wrapper.text()).not.toContain(unavailableText);

    await failImageLoad(wrapper);
    await nextTick();
    expect(wrapper.find('img').exists()).toBe(false);
    expect(wrapper.text()).toContain(unavailableText);
    expect(wrapper.findComponent(ImageBubble).emitted('error')).toHaveLength(1);
  });

  it('keeps showing the image when a reload succeeds', async () => {
    const wrapper = mountBubble();

    await failImageLoad(wrapper);
    await vi.advanceTimersByTimeAsync(500);
    await wrapper.find('img').trigger('load');
    await vi.runAllTimersAsync();

    expect(wrapper.find('img').attributes('src')).toBe(dataUrl);
    expect(wrapper.text()).not.toContain(unavailableText);
    expect(wrapper.findComponent(ImageBubble).emitted('error')).toBeUndefined();
  });
});
