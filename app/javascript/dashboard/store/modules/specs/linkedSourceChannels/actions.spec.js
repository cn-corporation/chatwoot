import { reactive } from 'vue';
import { createStore } from 'vuex';
import { flushPromises } from '@vue/test-utils';

vi.mock('dashboard/api/linkedSourceChannels', () => ({
  default: { get: vi.fn() },
}));
vi.mock('dashboard/api/chatwootExtra', () => ({
  default: { getSourceChannel: vi.fn() },
}));

const CURRENT_INBOX = 1;

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const linkedChannel = inboxId => ({
  conversation_id: 900 + inboxId,
  inbox_id: inboxId,
  contact_name: `Contact ${inboxId}`,
});

const sourceOf = clubId => ({ success: true, data: { clubId } });

describe('linkedSourceChannels/fetchLinkedSourceChannels', () => {
  let LinkedSourceChannelsAPI;
  let ChatwootExtraAPI;
  let linkedChannelsMemo;
  let store;
  let linkedInboxes;
  let clubs;
  let root;

  const fetchLinked = (conversationId, options = {}) =>
    store.dispatch('linkedSourceChannels/fetchLinkedSourceChannels', {
      conversationId,
      ...options,
    });
  const channelsOf = conversationId =>
    store.getters['linkedSourceChannels/getLinkedChannels'](conversationId);
  const readInboxIds = () =>
    ChatwootExtraAPI.getSourceChannel.mock.calls.map(([inboxId]) => inboxId);

  beforeEach(async () => {
    vi.resetModules();
    LinkedSourceChannelsAPI = (
      await import('dashboard/api/linkedSourceChannels')
    ).default;
    ChatwootExtraAPI = (await import('dashboard/api/chatwootExtra')).default;
    ({ linkedChannelsMemo } = await import('dashboard/helper/ttlMemo'));
    const { default: linkedSourceChannels } = await import(
      'dashboard/store/modules/linkedSourceChannels'
    );
    root = reactive({
      selectedChat: { id: 2, inbox_id: CURRENT_INBOX },
      conversations: {
        2: { id: 2, inbox_id: CURRENT_INBOX },
        3: { id: 3, inbox_id: CURRENT_INBOX },
      },
    });
    store = createStore({
      getters: {
        getSelectedChat: () => root.selectedChat,
        getConversationById: () => id => root.conversations[id],
      },
      modules: {
        linkedSourceChannels: {
          ...linkedSourceChannels,
          state: () => ({
            linkedChannels: {},
            linkedMessages: {},
            loadingStatus: {},
          }),
        },
      },
    });

    linkedInboxes = [7];
    clubs = { [CURRENT_INBOX]: 'club-a', 7: 'club-a' };
    LinkedSourceChannelsAPI.get.mockImplementation(async () => ({
      data: { linked_channels: linkedInboxes.map(linkedChannel) },
    }));
    ChatwootExtraAPI.getSourceChannel.mockImplementation(
      async function getSourceChannel(inboxId) {
        if (this !== ChatwootExtraAPI) throw new Error('called unbound');
        if (clubs[inboxId] instanceof Error) throw clubs[inboxId];
        return sourceOf(clubs[inboxId]);
      }
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('cached: a second call within 5 min makes no API call', async () => {
    await fetchLinked(2, { cached: true });
    await fetchLinked(2, { cached: true });

    expect(LinkedSourceChannelsAPI.get).toHaveBeenCalledTimes(1);
    expect(ChatwootExtraAPI.getSourceChannel).toHaveBeenCalledTimes(2);
    expect(channelsOf(2)).toEqual([linkedChannel(7)]);
  });

  it('cached: a fresh memo without stored channels still fetches', async () => {
    linkedChannelsMemo.mark(2);

    await fetchLinked(2, { cached: true });

    expect(LinkedSourceChannelsAPI.get).toHaveBeenCalledTimes(1);
    expect(channelsOf(2)).toEqual([linkedChannel(7)]);
  });

  it('cached: a call after 5 min fetches again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-04T10:00:00Z'));
    await fetchLinked(2, { cached: true });

    vi.setSystemTime(new Date('2026-12-04T10:05:00Z'));
    await fetchLinked(2, { cached: true });

    expect(LinkedSourceChannelsAPI.get).toHaveBeenCalledTimes(2);
  });

  it('cached: getSourceChannel runs once per inbox across conversations', async () => {
    await fetchLinked(2, { cached: true });
    await fetchLinked(3, { cached: true });

    expect(LinkedSourceChannelsAPI.get).toHaveBeenCalledTimes(2);
    expect(readInboxIds().sort()).toEqual([CURRENT_INBOX, 7]);
    expect(channelsOf(3)).toEqual([linkedChannel(7)]);
  });

  it('cached: both getSourceChannel calls start before either resolves', async () => {
    const reads = {};
    ChatwootExtraAPI.getSourceChannel.mockImplementation(inboxId => {
      reads[inboxId] = deferred();
      return reads[inboxId].promise;
    });

    const request = fetchLinked(2, { cached: true });
    await flushPromises();

    expect(readInboxIds()).toEqual([CURRENT_INBOX, 7]);

    reads[7].resolve(sourceOf('club-a'));
    reads[CURRENT_INBOX].resolve(sourceOf('club-a'));
    await request;

    expect(channelsOf(2)).toEqual([linkedChannel(7)]);
  });

  it('flag off (cached false): the second getSourceChannel starts only after the first resolves, and repeats call the API', async () => {
    const reads = [];
    ChatwootExtraAPI.getSourceChannel.mockImplementation(inboxId => {
      const read = deferred();
      reads.push({ inboxId, ...read });
      return read.promise;
    });

    const request = fetchLinked(2);
    await flushPromises();
    expect(reads.map(read => read.inboxId)).toEqual([CURRENT_INBOX]);

    reads[0].resolve(sourceOf('club-a'));
    await flushPromises();
    expect(reads.map(read => read.inboxId)).toEqual([CURRENT_INBOX, 7]);

    reads[1].resolve(sourceOf('club-a'));
    await request;
    expect(channelsOf(2)).toEqual([linkedChannel(7)]);

    const repeat = fetchLinked(2, { cached: false });
    await flushPromises();
    reads[2].resolve(sourceOf('club-a'));
    await flushPromises();
    reads[3].resolve(sourceOf('club-a'));
    await repeat;

    expect(LinkedSourceChannelsAPI.get).toHaveBeenCalledTimes(2);
    expect(readInboxIds()).toEqual([CURRENT_INBOX, 7, CURRENT_INBOX, 7]);
  });

  it('flag off (cached false): no linked source is read when the current inbox has no club', async () => {
    clubs[CURRENT_INBOX] = undefined;

    await fetchLinked(2);

    expect(readInboxIds()).toEqual([CURRENT_INBOX]);
    expect(channelsOf(2)).toEqual([]);
  });

  describe.each([
    ['flag off (cached false)', false, [CURRENT_INBOX]],
    ['cached', true, [CURRENT_INBOX, 7, 8]],
  ])('%s', (_, cached, readsAfterCurrentFailure) => {
    it('keeps linked channels of the same club and drops other clubs and unreadable sources', async () => {
      linkedInboxes = [7, 8, 9, 10];
      clubs = {
        [CURRENT_INBOX]: 'club-a',
        7: 'club-a',
        8: new Error('down'),
        9: 'club-a',
        10: 'club-b',
      };

      await fetchLinked(2, { cached });

      expect(readInboxIds()).toEqual([CURRENT_INBOX, 7, 8, 9, 10]);
      expect(channelsOf(2)).toEqual([linkedChannel(7), linkedChannel(9)]);
    });

    it('keeps every linked channel when the current source cannot be read', async () => {
      linkedInboxes = [7, 8];
      clubs[CURRENT_INBOX] = new Error('down');

      await fetchLinked(2, { cached });

      expect(readInboxIds()).toEqual(readsAfterCurrentFailure);
      expect(channelsOf(2)).toEqual([linkedChannel(7), linkedChannel(8)]);
    });

    it('stores no channel when the linked-channels request fails', async () => {
      LinkedSourceChannelsAPI.get.mockRejectedValue(new Error('down'));

      await fetchLinked(2, { cached });

      expect(channelsOf(2)).toEqual([]);
    });
  });

  it('cached: a switch during the request still validates against the conversation inbox', async () => {
    clubs[5] = 'club-b';
    root.selectedChat = { id: 3, inbox_id: 5 };

    await fetchLinked(2, { cached: true });

    expect(readInboxIds()).toEqual([CURRENT_INBOX, 7]);
    expect(channelsOf(2)).toEqual([linkedChannel(7)]);
  });

  it('flag off (cached false): validates against the inbox selected when the response arrives', async () => {
    clubs[5] = 'club-b';
    root.selectedChat = { id: 3, inbox_id: 5 };

    await fetchLinked(2);

    expect(readInboxIds()).toEqual([5, 7]);
    expect(channelsOf(2)).toEqual([]);
  });

  it('cached: a conversation missing from the list is not remembered', async () => {
    delete root.conversations[2];
    await fetchLinked(2, { cached: true });
    expect(channelsOf(2)).toEqual([]);

    root.conversations[2] = { id: 2, inbox_id: CURRENT_INBOX };
    await fetchLinked(2, { cached: true });

    expect(LinkedSourceChannelsAPI.get).toHaveBeenCalledTimes(2);
    expect(channelsOf(2)).toEqual([linkedChannel(7)]);
  });

  it('cached: a failed current source read leaves the conversation stale and is retried', async () => {
    clubs[CURRENT_INBOX] = new Error('down');
    await fetchLinked(2, { cached: true });

    clubs[CURRENT_INBOX] = 'club-a';
    await fetchLinked(2, { cached: true });

    expect(LinkedSourceChannelsAPI.get).toHaveBeenCalledTimes(2);
    expect(readInboxIds()).toEqual([CURRENT_INBOX, 7, CURRENT_INBOX]);
    expect(channelsOf(2)).toEqual([linkedChannel(7)]);
  });

  it('cached: a failed linked source read leaves the conversation stale', async () => {
    clubs[7] = new Error('down');
    await fetchLinked(2, { cached: true });
    expect(channelsOf(2)).toEqual([]);

    clubs[7] = 'club-a';
    await fetchLinked(2, { cached: true });

    expect(LinkedSourceChannelsAPI.get).toHaveBeenCalledTimes(2);
    expect(channelsOf(2)).toEqual([linkedChannel(7)]);
  });

  it('cached: a failed linked-channels request leaves the conversation stale', async () => {
    LinkedSourceChannelsAPI.get.mockRejectedValueOnce(new Error('down'));
    await fetchLinked(2, { cached: true });

    await fetchLinked(2, { cached: true });

    expect(LinkedSourceChannelsAPI.get).toHaveBeenCalledTimes(2);
    expect(channelsOf(2)).toEqual([linkedChannel(7)]);
  });
});
