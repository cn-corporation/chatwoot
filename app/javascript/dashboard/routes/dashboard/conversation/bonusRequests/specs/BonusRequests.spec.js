import { flushPromises, mount } from '@vue/test-utils';
import BonusRequestsAPI from 'dashboard/api/bonusRequests';
import BonusRequests from '../BonusRequests.vue';

vi.mock('dashboard/api/bonusRequests', () => ({
  default: { get: vi.fn(), create: vi.fn() },
}));
vi.mock('dashboard/composables', () => ({ useAlert: vi.fn() }));

const listResponse = (payload = []) => ({
  data: { player_id: '8011-4264', telegram_id: 123456789, payload },
});

const mountPanel = async (conversationId = 7) => {
  const wrapper = mount(BonusRequests, { props: { conversationId } });
  await flushPromises();
  return wrapper;
};

const openForm = async wrapper => {
  const button = wrapper
    .findAll('button')
    .find(node => node.text().includes('Request a bonus'));
  await button.trigger('click');
};

const submitForm = async wrapper => {
  await wrapper.find('form').trigger('submit');
  await flushPromises();
};

const sentKeys = () =>
  BonusRequestsAPI.create.mock.calls.map(([, body]) => body.requestKey);

describe('BonusRequests', () => {
  beforeEach(() => {
    BonusRequestsAPI.get.mockResolvedValue(listResponse());
  });

  it('does not ask for the list before the conversation id is known', async () => {
    const wrapper = mount(BonusRequests, {
      props: { conversationId: undefined },
    });
    await flushPromises();
    expect(BonusRequestsAPI.get).not.toHaveBeenCalled();
    expect(wrapper.text()).not.toContain('No bonus requests');
    const newButton = wrapper
      .findAll('button')
      .find(node => node.text().includes('Request a bonus'));
    expect(newButton.attributes('disabled')).toBeDefined();

    await wrapper.setProps({ conversationId: 7 });
    await flushPromises();
    expect(BonusRequestsAPI.get).toHaveBeenCalledTimes(1);
    expect(BonusRequestsAPI.get).toHaveBeenCalledWith(7);
  });

  it("prefills the conversation's player id and sends the trimmed form", async () => {
    BonusRequestsAPI.create.mockResolvedValue({
      data: {
        duplicate: false,
        payload: {
          id: 42,
          status: 'pending',
          comment: 'weekend promo',
          sent_by: 'Anna (Chatwoot #7)',
          player_id: '8011-4264',
          created_at: '2026-12-09T15:10:00',
        },
      },
    });
    const wrapper = await mountPanel();
    await openForm(wrapper);

    expect(wrapper.find('input').element.value).toBe('8011-4264');
    await wrapper.find('textarea').setValue('  weekend promo  ');
    await submitForm(wrapper);

    expect(BonusRequestsAPI.create).toHaveBeenCalledWith(7, {
      playerId: '8011-4264',
      comment: 'weekend promo',
      requestKey: sentKeys()[0],
    });
    expect(sentKeys()[0]).toMatch(/^[A-Za-z0-9-]{16,64}$/);
    expect(wrapper.find('form').exists()).toBe(false);
    expect(wrapper.text()).toContain('weekend promo');
    expect(wrapper.text()).toContain('Pending');
    expect(BonusRequestsAPI.get).toHaveBeenCalledTimes(1);
  });

  it('sends the same request key again when the unchanged form is retried', async () => {
    BonusRequestsAPI.create
      .mockRejectedValueOnce({
        response: { status: 504, data: { code: 'cms_timeout' } },
      })
      .mockResolvedValueOnce({
        data: { duplicate: true, payload: { id: 42 } },
      });
    const wrapper = await mountPanel();
    await openForm(wrapper);
    await wrapper.find('textarea').setValue('weekend promo');

    await submitForm(wrapper);
    await submitForm(wrapper);

    expect(sentKeys()).toHaveLength(2);
    expect(sentKeys()[1]).toBe(sentKeys()[0]);
  });

  it('uses a new request key once the form was changed', async () => {
    BonusRequestsAPI.create.mockRejectedValue({
      response: {
        status: 409,
        data: { code: 'cms_rejected', error: 'key used' },
      },
    });
    const wrapper = await mountPanel();
    await openForm(wrapper);
    await wrapper.find('textarea').setValue('weekend promo');
    await submitForm(wrapper);

    await wrapper.find('textarea').setValue('weekend promo, 2 days');
    await submitForm(wrapper);

    expect(sentKeys()).toHaveLength(2);
    expect(sentKeys()[1]).not.toBe(sentKeys()[0]);
  });

  it('does not send an invalid player id', async () => {
    const wrapper = await mountPanel();
    await openForm(wrapper);
    await wrapper.find('input').setValue('0000-0000');
    await wrapper.find('textarea').setValue('weekend promo');

    await submitForm(wrapper);

    expect(BonusRequestsAPI.create).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain('Player ID must look like 1234-5678');
  });

  it('drops the list of a conversation the agent has already left', async () => {
    let resolveFirst;
    BonusRequestsAPI.get
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveFirst = resolve;
          })
      )
      .mockResolvedValueOnce(listResponse());
    const wrapper = mount(BonusRequests, { props: { conversationId: 7 } });

    await wrapper.setProps({ conversationId: 8 });
    await flushPromises();
    resolveFirst(
      listResponse([
        {
          id: 1,
          status: 'rejected',
          comment: 'request of the previous player',
          sent_by: 'Anna',
          player_id: '1111-2222',
          created_at: '2026-12-09T15:10:00',
        },
      ])
    );
    await flushPromises();

    expect(BonusRequestsAPI.get).toHaveBeenLastCalledWith(8);
    expect(wrapper.text()).not.toContain('request of the previous player');
    expect(wrapper.text()).toContain('No bonus requests for this player yet');
  });
});
