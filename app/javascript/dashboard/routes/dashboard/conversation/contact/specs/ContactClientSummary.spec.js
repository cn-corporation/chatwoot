import { flushPromises, mount } from '@vue/test-utils';
import ClientSummaryAPI from 'dashboard/api/clientSummary';
import ContactClientSummary from '../ContactClientSummary.vue';

vi.mock('dashboard/api/clientSummary', () => ({ default: { get: vi.fn() } }));
vi.mock('dashboard/composables', () => ({ useAlert: vi.fn() }));
vi.mock('dashboard/helper/afterSwitchPaint', () => ({
  afterSwitchPaint: fn => {
    fn();
    return () => {};
  },
}));

const line = wrapper => wrapper.find('[data-testid="contact-inviter"]');
const deposit = wrapper =>
  wrapper.find('[data-testid="contact-first-deposit"]');
const FIRST_DEPOSIT = {
  at: '2025-02-25T12:00:00+02:00',
  amount: 1000,
  currency: 'UAH',
  usd: 24.12,
};

const mountSummary = async conversationId => {
  const wrapper = mount(ContactClientSummary, { props: { conversationId } });
  await flushPromises();
  return wrapper;
};

describe('ContactClientSummary', () => {
  beforeEach(() => {
    ClientSummaryAPI.get.mockReset();
  });

  it('shows the inviter and copies the id on click', async () => {
    const writeText = vi.fn().mockResolvedValue();
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    ClientSummaryAPI.get.mockResolvedValue({
      data: { inviter_id: '1111-2222' },
    });

    const wrapper = await mountSummary(7);
    expect(ClientSummaryAPI.get).toHaveBeenCalledWith(7);
    expect(line(wrapper).text()).toContain('1111-2222');

    await line(wrapper).find('button').trigger('click');
    expect(writeText).toHaveBeenCalledWith('1111-2222');
    vi.unstubAllGlobals();
  });

  it('shows the first deposit even when nobody invited the player', async () => {
    ClientSummaryAPI.get.mockResolvedValue({
      data: { inviter_id: null, first_deposit: FIRST_DEPOSIT },
    });

    const wrapper = await mountSummary(7);
    expect(line(wrapper).exists()).toBe(false);
    expect(deposit(wrapper).text()).toContain('25.02.2025');
    expect(deposit(wrapper).text()).toContain('UAH');

    await wrapper.setProps({ conversationId: null });
    expect(deposit(wrapper).exists()).toBe(false);
  });

  it('shows no deposit line without a successful deposit', async () => {
    ClientSummaryAPI.get.mockResolvedValue({
      data: { inviter_id: '1111-2222', first_deposit: null },
    });
    expect(deposit(await mountSummary(7)).exists()).toBe(false);
  });

  it('shows no line without an inviter, on an error or without a conversation', async () => {
    ClientSummaryAPI.get.mockResolvedValue({ data: { inviter_id: null } });
    expect(line(await mountSummary(7)).exists()).toBe(false);

    ClientSummaryAPI.get.mockRejectedValue(new Error('502'));
    expect(line(await mountSummary(7)).exists()).toBe(false);

    ClientSummaryAPI.get.mockClear();
    expect(line(await mountSummary(null)).exists()).toBe(false);
    expect(ClientSummaryAPI.get).not.toHaveBeenCalled();
  });

  it('drops a late answer for the conversation the agent has left', async () => {
    let answerFirst;
    ClientSummaryAPI.get
      .mockReturnValueOnce(
        new Promise(resolve => {
          answerFirst = resolve;
        })
      )
      .mockResolvedValueOnce({ data: { inviter_id: '2222-2222' } });

    const wrapper = await mountSummary(7);
    await wrapper.setProps({ conversationId: 8 });
    await flushPromises();
    answerFirst({ data: { inviter_id: '1111-1111' } });
    await flushPromises();

    expect(line(wrapper).text()).toContain('2222-2222');
  });
});
