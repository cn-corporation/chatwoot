import { createStore } from 'vuex';
import { shallowMount } from '@vue/test-utils';
import ContactInfo from '../ContactInfo.vue';

vi.mock('dashboard/composables/useAdmin', () => ({
  useAdmin: () => ({ isAdmin: true }),
}));

const buildHarness = ({ instantSwitch }) => {
  const fetchContactableInbox = vi.fn();
  const store = createStore({
    getters: {
      getSelectedChat: () => ({ id: 1, inbox_id: 1 }),
      isInstantSwitchEnabled: () => instantSwitch,
      'agents/getAgents': () => [],
      'accounts/getAccount': () => () => ({}),
      'linkedSourceChannels/getLinkedContactName': () => () => null,
    },
    modules: {
      contacts: {
        namespaced: true,
        getters: { getUIFlags: () => ({}) },
        actions: { fetchContactableInbox },
      },
    },
  });
  shallowMount(ContactInfo, {
    props: { contact: { id: 7, name: 'Alice' }, channelType: 'Channel::Api' },
    global: {
      plugins: [store],
      mocks: { $route: { params: { accountId: '1' } } },
    },
  });
  return { fetchContactableInbox };
};

describe('ContactInfo', () => {
  it('flag off: contact.id dispatches contacts/fetchContactableInbox', () => {
    const { fetchContactableInbox } = buildHarness({ instantSwitch: false });
    expect(fetchContactableInbox).toHaveBeenCalledTimes(1);
    expect(fetchContactableInbox.mock.calls[0][1]).toBe(7);
  });

  it('flag on: it does not', () => {
    const { fetchContactableInbox } = buildHarness({ instantSwitch: true });
    expect(fetchContactableInbox).not.toHaveBeenCalled();
  });
});
