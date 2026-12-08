import {
  IDLE_PRELOAD_LIMIT,
  LATEST_PAGE_SIZE,
  RECONCILE_FRESH_MS,
  TRIM_WINDOW_TO,
  WINDOW_KEYS,
  carryWindow,
  dropWindow,
  isLocalMessage,
  isNewerVersion,
  isReconcileFresh,
  isWindowInvalidatedBy,
  isWindowlessRowInvalidatedBy,
  mergeLatestPage,
  needsPreload,
  newestConfirmedId,
  oldestConfirmedId,
  pickWindow,
  placeIncomingMessage,
  replaceWithPage,
  selectIdlePreloadCandidates,
  trimWindow,
} from '../threadWindow';

const PENDING_ID = '5d1b5a5e-4c1f-4a4e-9a51-0c4b2f9b6f10';

const message = (id, overrides = {}) => ({
  id,
  conversation_id: 1,
  status: 'sent',
  ...overrides,
});

const pending = (id = PENDING_ID) =>
  message(id, { echo_id: id, status: 'progress' });

const clientFailed = id =>
  message(id, { status: 'failed', meta: { error: 'Network Error' } });

const windowOf = ids => ids.map(id => message(id));

const OTHER_UUID = '9b2c1f4e-7d3a-4b8e-8f0a-2c6d5e4f3a1b';

const at = second => `2026-12-07T10:00:${String(second).padStart(2, '0')}.000Z`;

const idRange = (from, to) =>
  Array.from({ length: to - from + 1 }, (_, index) => from + index);

const confirmed = (id, overrides = {}) =>
  message(id, { content: `message ${id}`, updated_at: at(0), ...overrides });

const confirmedRange = (from, to) => idRange(from, to).map(id => confirmed(id));

const idsOf = messages => messages.map(m => m.id);

const byId = (messages, id) => messages.find(m => m.id === id);

describe('threadWindow', () => {
  describe('#isLocalMessage', () => {
    it('a message with a temporary id is local', () => {
      expect(isLocalMessage(pending())).toBe(true);
      expect(isLocalMessage(message(PENDING_ID, { status: 'failed' }))).toBe(
        true
      );
    });

    it('a numeric message being resent is local', () => {
      expect(isLocalMessage(message(12, { status: 'progress' }))).toBe(true);
    });

    it('a numeric message whose send failed in this tab is local', () => {
      expect(isLocalMessage(clientFailed(12))).toBe(true);
    });

    it('a message the server marked failed is confirmed', () => {
      expect(isLocalMessage(message(12, { status: 'failed' }))).toBe(false);
    });

    it('a sent, delivered or read message is confirmed', () => {
      expect(isLocalMessage(message(12))).toBe(false);
      expect(isLocalMessage(message(12, { status: 'delivered' }))).toBe(false);
      expect(isLocalMessage(message(12, { status: 'read' }))).toBe(false);
    });
  });

  describe('#newestConfirmedId and #oldestConfirmedId', () => {
    it('take the max and min id over confirmed messages only', () => {
      const messages = [
        clientFailed(5),
        message(10),
        message(12),
        message(11),
        message(20, { status: 'progress' }),
        pending(),
      ];
      expect(newestConfirmedId(messages)).toBe(12);
      expect(oldestConfirmedId(messages)).toBe(10);
      expect(oldestConfirmedId([message(11), message(10), message(12)])).toBe(
        10
      );
    });

    it('count a message the server marked failed', () => {
      expect(
        newestConfirmedId([message(10), message(12, { status: 'failed' })])
      ).toBe(12);
      expect(
        oldestConfirmedId([message(10, { status: 'failed' }), message(12)])
      ).toBe(10);
    });

    it('are undefined when the window has no confirmed message', () => {
      expect(newestConfirmedId([])).toBeUndefined();
      expect(oldestConfirmedId([])).toBeUndefined();
      expect(newestConfirmedId([pending(), clientFailed(9)])).toBeUndefined();
      expect(oldestConfirmedId([pending(), clientFailed(9)])).toBeUndefined();
    });
  });

  describe('#placeIncomingMessage', () => {
    it('rule 1: appends a non-numeric id, a window without confirmed messages, or an id newer than the newest', () => {
      const messages = windowOf([10, 11, 12]);
      expect(placeIncomingMessage(messages, pending())).toEqual({
        action: 'append',
      });
      expect(placeIncomingMessage([], message(5))).toEqual({
        action: 'append',
      });
      expect(placeIncomingMessage([pending()], message(5))).toEqual({
        action: 'append',
      });
      expect(placeIncomingMessage(messages, message(13))).toEqual({
        action: 'append',
      });
    });

    it('rule 2: ignores an id older than the oldest', () => {
      expect(placeIncomingMessage(windowOf([10, 11, 12]), message(9))).toEqual({
        action: 'ignore',
      });
    });

    it('rule 3: inserts before the first message with a greater numeric id', () => {
      const messages = [message(10), message(12), message(14), pending()];
      expect(placeIncomingMessage(messages, message(11))).toEqual({
        action: 'insert',
        index: 1,
      });
      expect(placeIncomingMessage(messages, message(13))).toEqual({
        action: 'insert',
        index: 2,
      });
    });

    it("an id equal to a local numeric failed message's neighbour inserts after it", () => {
      const messages = [message(10), clientFailed(12), message(14)];
      expect(placeIncomingMessage(messages, message(13))).toEqual({
        action: 'insert',
        index: 2,
      });
      expect(placeIncomingMessage(messages, message(11))).toEqual({
        action: 'insert',
        index: 1,
      });
    });

    it('a local numeric message does not count as the newest or the oldest', () => {
      expect(
        placeIncomingMessage(
          [message(10), message(12), clientFailed(15)],
          message(13)
        )
      ).toEqual({ action: 'append' });
      expect(
        placeIncomingMessage(
          [message(5, { status: 'progress' }), message(10), message(12)],
          message(7)
        )
      ).toEqual({ action: 'ignore' });
    });

    it('a message the server marked failed bounds the window like any confirmed one', () => {
      expect(
        placeIncomingMessage(
          [message(10), message(12, { status: 'failed' })],
          message(11)
        )
      ).toEqual({ action: 'insert', index: 1 });
    });
  });

  describe('B2: constants', () => {
    it('use the values from the spec', () => {
      expect(LATEST_PAGE_SIZE).toBe(20);
      expect(RECONCILE_FRESH_MS).toBe(5000);
      expect(WINDOW_KEYS).toEqual([
        'messages',
        'dataFetched',
        'allMessagesLoaded',
        'windowEpoch',
        'windowReconciledAt',
        'windowStale',
      ]);
    });
  });

  describe('#isNewerVersion', () => {
    it('a later updated_at wins and an earlier one loses', () => {
      expect(
        isNewerVersion(
          confirmed(1, { updated_at: at(5) }),
          confirmed(1, { updated_at: at(4) })
        )
      ).toBe(true);
      expect(
        isNewerVersion(
          confirmed(1, { content: 'changed', updated_at: at(4) }),
          confirmed(1, { updated_at: at(5) })
        )
      ).toBe(false);
    });

    it('an equal updated_at compares content, status, content_attributes and attachment ids', () => {
      const current = confirmed(1, {
        content_attributes: {},
        attachments: [{ id: 1, data_url: 'a' }],
      });
      expect(
        isNewerVersion(
          { ...current, attachments: [{ id: 1, data_url: 'b' }] },
          current
        )
      ).toBe(false);
      expect(isNewerVersion({ ...current, status: 'read' }, current)).toBe(
        true
      );
      expect(isNewerVersion({ ...current, content: 'edited' }, current)).toBe(
        true
      );
      expect(
        isNewerVersion(
          { ...current, content_attributes: { deleted: true } },
          current
        )
      ).toBe(true);
      expect(
        isNewerVersion({ ...current, attachments: [{ id: 2 }] }, current)
      ).toBe(true);
    });

    it('without updated_at on both sides it compares the fingerprint', () => {
      expect(
        isNewerVersion(
          message(1, { content: 'same' }),
          confirmed(1, { content: 'same' })
        )
      ).toBe(false);
      expect(
        isNewerVersion(
          confirmed(1, { content: 'new', updated_at: at(1) }),
          message(1, { content: 'old' })
        )
      ).toBe(true);
    });
  });

  describe('#mergeLatestPage', () => {
    const windowMessages = () => confirmedRange(10, 29);
    const latestPage = () => confirmedRange(12, 31);

    it('replaces a message whose updated_at is newer', () => {
      const page = latestPage();
      page[3] = confirmed(15, { content: 'edited', updated_at: at(5) });

      const { messages, replaced } = mergeLatestPage(windowMessages(), page);

      expect(replaced).toBe(false);
      expect(byId(messages, 15)).toBe(page[3]);
    });

    it('keeps the existing object when unchanged', () => {
      const current = windowMessages();

      const { messages } = mergeLatestPage(current, latestPage());

      current.forEach(m => expect(byId(messages, m.id)).toBe(m));
    });

    it('keeps the current version when the page copy is older', () => {
      const current = windowMessages();
      current[5] = confirmed(15, {
        content: 'websocket edit',
        updated_at: '2026-12-07T10:00:05.000Z',
      });
      const page = latestPage();
      page[3] = confirmed(15, {
        content: 'before the edit',
        updated_at: '2026-12-07T10:00:04.000Z',
      });

      const { messages } = mergeLatestPage(current, page);

      expect(byId(messages, 15)).toBe(current[5]);
    });

    it('adds new ids in order', () => {
      const page = latestPage();

      const { messages } = mergeLatestPage(windowMessages(), page);

      expect(idsOf(messages)).toEqual(idRange(10, 31));
      expect(byId(messages, 31)).toBe(page[19]);
    });

    it('removes a confirmed message inside [min,max] missing from the page', () => {
      const page = [...idRange(12, 19), ...idRange(21, 32)].map(id =>
        confirmed(id)
      );

      const { messages } = mergeLatestPage(windowMessages(), page);

      expect(idsOf(messages)).toEqual([...idRange(10, 19), ...idRange(21, 32)]);
    });

    it('keeps messages below the page min', () => {
      const current = windowMessages();

      const { messages } = mergeLatestPage(current, latestPage());

      expect(messages[0]).toBe(current[0]);
      expect(messages[1]).toBe(current[1]);
    });

    it('keeps a websocket message newer than the page max', () => {
      const live = confirmed(35);

      const { messages } = mergeLatestPage(
        [...windowMessages(), live],
        latestPage()
      );

      expect(idsOf(messages)).toEqual([...idRange(10, 31), 35]);
      expect(messages.at(-1)).toBe(live);
    });

    it('keeps UUID pending/failed messages at the tail', () => {
      const sending = pending();
      const failedHere = message(OTHER_UUID, {
        status: 'failed',
        meta: { error: 'Network Error' },
      });

      const { messages } = mergeLatestPage(
        [...windowMessages(), sending, failedHere],
        latestPage()
      );

      expect(idsOf(messages)).toEqual([
        ...idRange(10, 31),
        PENDING_ID,
        OTHER_UUID,
      ]);
      expect(messages.at(-1)).toBe(failedHere);
    });

    it('keeps a numeric progress message, and a failed one with client meta, in place; a server-failed message is replaced by a newer page copy', () => {
      const current = windowMessages();
      current[5] = confirmed(15, { status: 'progress' });
      current[6] = confirmed(16, {
        status: 'failed',
        meta: { error: 'Network Error' },
      });
      current[7] = confirmed(17, { status: 'failed' });
      const page = latestPage();
      page[3] = confirmed(15, { updated_at: at(5) });
      page[4] = confirmed(16, { updated_at: at(5) });
      page[5] = confirmed(17, {
        status: 'failed',
        content_attributes: { external_error: 'blocked' },
        updated_at: at(5),
      });

      const { messages } = mergeLatestPage(current, page);

      expect(idsOf(messages)).toEqual(idRange(10, 31));
      expect(byId(messages, 15)).toBe(current[5]);
      expect(byId(messages, 16)).toBe(current[6]);
      expect(byId(messages, 17)).toBe(page[5]);
    });

    it('replaces a pending message echoed by the page', () => {
      const page = [
        ...confirmedRange(13, 31),
        confirmed(32, { echo_id: PENDING_ID }),
      ];

      const { messages } = mergeLatestPage(
        [...windowMessages(), pending()],
        page
      );

      expect(idsOf(messages)).toEqual(idRange(10, 32));
      expect(messages.at(-1)).toBe(page[19]);
    });

    it('gap (newest < page min) replaces the window, keeping local messages', () => {
      const failedHere = confirmed(5, {
        status: 'failed',
        meta: { error: 'Network Error' },
      });
      const sending = pending();
      const current = [
        ...confirmedRange(1, 4),
        failedHere,
        ...confirmedRange(6, 9),
        sending,
      ];

      const { messages, replaced } = mergeLatestPage(current, latestPage());

      expect(replaced).toBe(true);
      expect(idsOf(messages)).toEqual([5, ...idRange(12, 31), PENDING_ID]);
      expect(messages[0]).toBe(failedHere);
    });

    it('a short page (<20) removes window messages below its min', () => {
      const { messages, replaced } = mergeLatestPage(
        windowMessages(),
        confirmedRange(25, 34)
      );

      expect(replaced).toBe(false);
      expect(idsOf(messages)).toEqual(idRange(25, 34));
    });

    it('an empty page leaves only local messages', () => {
      const failedHere = confirmed(15, {
        status: 'failed',
        meta: { error: 'Network Error' },
      });
      const sending = pending();
      const current = windowMessages();
      current[5] = failedHere;

      const { messages, replaced } = mergeLatestPage([...current, sending], []);

      expect(replaced).toBe(true);
      expect(messages).toEqual([failedHere, sending]);
    });

    it('an empty page keeps a message delivered live during the request', () => {
      const sending = pending();

      const { messages, replaced } = mergeLatestPage(
        [confirmed(50), sending],
        [],
        { keepIds: new Set([50]) }
      );

      expect(replaced).toBe(true);
      expect(idsOf(messages)).toEqual([50, PENDING_ID]);
    });

    it('a gap page drops a message delivered live below its min, so the window has no hole', () => {
      const current = [...confirmedRange(1, 9), confirmed(10)];

      const { messages, replaced } = mergeLatestPage(current, latestPage(), {
        keepIds: new Set([10]),
      });

      expect(replaced).toBe(true);
      expect(idsOf(messages)).toEqual(idRange(12, 31));
    });

    it('keeps an in-range message whose id is in keepIds although the page lacks it', () => {
      const page = [...idRange(12, 19), ...idRange(21, 32)].map(id =>
        confirmed(id)
      );

      const { messages } = mergeLatestPage(windowMessages(), page, {
        keepIds: new Set([20]),
      });

      expect(idsOf(messages)).toEqual(idRange(10, 32));
    });
  });

  describe('#replaceWithPage', () => {
    it('keeps local messages and messages newer than the page, and drops the rest', () => {
      const failedHere = confirmed(11, {
        status: 'failed',
        meta: { error: 'Network Error' },
      });
      const live = confirmed(45);
      const sending = pending();
      const page = confirmedRange(20, 39);

      const messages = replaceWithPage(
        [
          confirmed(10),
          failedHere,
          confirmed(25),
          confirmed(30),
          live,
          sending,
        ],
        page
      );

      expect(idsOf(messages)).toEqual([11, ...idRange(20, 39), 45, PENDING_ID]);
      expect(byId(messages, 25)).toBe(page[5]);
    });
  });

  describe('#replaceWithPage with keepIds', () => {
    it('keeps a live message missing from the page at or above its min, and drops one below it', () => {
      const page = [...idRange(20, 29), ...idRange(31, 39)].map(id =>
        confirmed(id)
      );

      const messages = replaceWithPage(
        [confirmed(15), confirmed(18), confirmed(30)],
        page,
        { keepIds: new Set([15, 30]) }
      );

      expect(idsOf(messages)).toEqual(idRange(20, 39));
    });

    it('without keepIds it keeps no message missing from the page inside its range', () => {
      const page = [...idRange(20, 29), ...idRange(31, 39)].map(id =>
        confirmed(id)
      );

      const messages = replaceWithPage([confirmed(30)], page);

      expect(idsOf(messages)).toEqual([...idRange(20, 29), ...idRange(31, 39)]);
    });
  });

  describe('#isWindowInvalidatedBy', () => {
    const windowRow = { dataFetched: true, windowEpoch: 2, messages: [] };

    it('an event with another workflow_epoch invalidates the window', () => {
      expect(isWindowInvalidatedBy(windowRow, { workflow_epoch: 3 })).toBe(
        true
      );
      expect(isWindowInvalidatedBy(windowRow, { workflow_epoch: 2 })).toBe(
        false
      );
    });

    it('retention_active invalidates the window', () => {
      expect(
        isWindowInvalidatedBy(windowRow, {
          workflow_epoch: 2,
          retention_active: true,
        })
      ).toBe(true);
    });

    it('an unknown epoch does not invalidate the window', () => {
      expect(isWindowInvalidatedBy(windowRow, {})).toBe(false);
      expect(
        isWindowInvalidatedBy(
          { dataFetched: true, messages: [] },
          { workflow_epoch: 3 }
        )
      ).toBe(false);
    });

    it('a row without a window is never invalidated', () => {
      expect(
        isWindowInvalidatedBy(
          { windowEpoch: 2, messages: [] },
          { workflow_epoch: 3, retention_active: true }
        )
      ).toBe(false);
    });
  });

  describe('#pickWindow', () => {
    it('returns the window keys that are set', () => {
      const messages = [confirmed(1)];

      expect(
        pickWindow({
          id: 1,
          status: 'open',
          messages,
          dataFetched: true,
          allMessagesLoaded: undefined,
          windowEpoch: 2,
          windowReconciledAt: 1000,
        })
      ).toStrictEqual({
        messages,
        dataFetched: true,
        windowEpoch: 2,
        windowReconciledAt: 1000,
      });
    });
  });

  describe('#dropWindow', () => {
    const windowRow = sending => ({
      messages: [...confirmedRange(10, 12), sending],
      dataFetched: true,
      allMessagesLoaded: true,
      windowEpoch: 1,
      windowReconciledAt: 1000,
      windowStale: true,
    });

    it("keeps the event's last messages followed by the pending messages", () => {
      const sending = pending();
      const last = confirmed(50);

      expect(dropWindow(windowRow(sending), [last])).toStrictEqual({
        messages: [last, sending],
        dataFetched: undefined,
        allMessagesLoaded: undefined,
        windowEpoch: undefined,
        windowReconciledAt: undefined,
        windowStale: undefined,
      });
    });

    it('without event messages keeps the last confirmed message followed by the pending messages', () => {
      const sending = pending();
      const row = windowRow(sending);

      const fields = dropWindow(row);

      expect(fields.messages).toEqual([row.messages[2], sending]);
      expect(fields.messages[0]).toBe(row.messages[2]);
      expect(fields.dataFetched).toBeUndefined();
      expect(fields.windowEpoch).toBeUndefined();
    });
  });

  describe('#isReconcileFresh', () => {
    const now = 100000;
    const row = { dataFetched: true, windowReconciledAt: now - 4999 };

    it('is fresh for 5 s after a reconcile', () => {
      expect(isReconcileFresh(row, now)).toBe(true);
      expect(
        isReconcileFresh({ ...row, windowReconciledAt: now - 5000 }, now)
      ).toBe(false);
    });

    it('a stale or unfetched window is never fresh', () => {
      expect(isReconcileFresh({ ...row, windowStale: true }, now)).toBe(false);
      expect(isReconcileFresh({ windowReconciledAt: now - 1 }, now)).toBe(
        false
      );
      expect(isReconcileFresh({ dataFetched: true }, now)).toBe(false);
    });
  });

  describe('B1: constants', () => {
    it('trims a deselected window to 100 messages', () => {
      expect(TRIM_WINDOW_TO).toBe(100);
    });
  });

  describe('#carryWindow', () => {
    const stored = (overrides = {}) => ({
      id: 7,
      status: 'open',
      unread_count: 0,
      messages: confirmedRange(10, 29),
      dataFetched: true,
      allMessagesLoaded: true,
      windowEpoch: 2,
      windowReconciledAt: 1234,
      ...overrides,
    });

    const freshRow = (lastId, overrides = {}) => ({
      id: 7,
      status: 'resolved',
      unread_count: 3,
      messages: [confirmed(lastId, { content: 'from the list' })],
      ...overrides,
    });

    it('puts the window of the stored row on the fresh row', () => {
      const existing = stored();

      const row = carryWindow(freshRow(29), existing);

      expect(row).toStrictEqual({
        id: 7,
        status: 'resolved',
        unread_count: 3,
        messages: existing.messages,
        dataFetched: true,
        allMessagesLoaded: true,
        windowEpoch: 2,
        windowReconciledAt: 1234,
      });
      expect(row.messages).toBe(existing.messages);
    });

    it("marks the window stale when the fresh row's last message is newer, and does not splice it in", () => {
      const existing = stored();

      const row = carryWindow(freshRow(31), existing);

      expect(row.windowStale).toBe(true);
      expect(row.messages).toBe(existing.messages);
      expect(idsOf(row.messages)).toEqual(idRange(10, 29));
    });

    it('a newer last_non_activity_message marks the window stale too', () => {
      const row = carryWindow(
        freshRow(29, { last_non_activity_message: confirmed(31) }),
        stored()
      );

      expect(row.windowStale).toBe(true);
    });

    it('a window holding the fresh last message, or a newer one, is not marked stale', () => {
      expect(carryWindow(freshRow(29), stored()).windowStale).toBeUndefined();
      expect(
        carryWindow(
          freshRow(25, { last_non_activity_message: confirmed(24) }),
          stored()
        ).windowStale
      ).toBeUndefined();
    });

    it('a window already marked stale stays stale', () => {
      expect(
        carryWindow(freshRow(29), stored({ windowStale: true })).windowStale
      ).toBe(true);
    });

    it('local messages do not count as the newest message of the window', () => {
      const existing = stored({
        messages: [...confirmedRange(10, 29), clientFailed(31), pending()],
      });

      expect(carryWindow(freshRow(30), existing).windowStale).toBe(true);
    });

    it('a newest message the server marked failed counts as confirmed, so the same last message on the list row is not newer', () => {
      const existing = stored({
        messages: [
          ...confirmedRange(10, 29),
          confirmed(30, { status: 'failed' }),
        ],
      });

      expect(carryWindow(freshRow(30), existing).windowStale).toBeUndefined();
    });

    it('a row without a window keeps its messages and is never marked stale', () => {
      const existing = { id: 7, messages: [confirmed(12)] };

      const row = carryWindow(freshRow(31), existing);

      expect(row.windowStale).toBeUndefined();
      expect(row.dataFetched).toBeUndefined();
      expect(row.messages).toBe(existing.messages);
    });

    it('a fresh row without messages is not newer', () => {
      expect(
        carryWindow(freshRow(1, { messages: [] }), stored()).windowStale
      ).toBeUndefined();
      expect(
        carryWindow(freshRow(1, { messages: undefined }), stored()).windowStale
      ).toBeUndefined();
    });
  });

  describe('#isWindowlessRowInvalidatedBy', () => {
    const row = { id: 7, messages: [confirmed(12)], workflow_epoch: 1 };

    it('an event entering retention invalidates a row without a window', () => {
      expect(
        isWindowlessRowInvalidatedBy(row, { retention_active: true })
      ).toBe(true);
      expect(
        isWindowlessRowInvalidatedBy(
          { ...row, workflow_epoch: undefined },
          { retention_active: true }
        )
      ).toBe(true);
    });

    it('another workflow epoch than the one the row last saw invalidates it', () => {
      expect(isWindowlessRowInvalidatedBy(row, { workflow_epoch: 2 })).toBe(
        true
      );
      expect(isWindowlessRowInvalidatedBy(row, { workflow_epoch: 1 })).toBe(
        false
      );
    });

    it('an unknown epoch on either side does not count', () => {
      expect(
        isWindowlessRowInvalidatedBy(
          { ...row, workflow_epoch: undefined },
          { workflow_epoch: 2 }
        )
      ).toBe(false);
      expect(isWindowlessRowInvalidatedBy(row, {})).toBe(false);
    });

    it('a row with a window is left to isWindowInvalidatedBy', () => {
      expect(
        isWindowlessRowInvalidatedBy(
          { ...row, dataFetched: true },
          { retention_active: true, workflow_epoch: 2 }
        )
      ).toBe(false);
    });
  });

  describe('#trimWindow', () => {
    it('keeps the newest 100 confirmed messages', () => {
      const { messages, trimmed } = trimWindow(confirmedRange(1, 150));

      expect(idsOf(messages)).toEqual(idRange(51, 150));
      expect(trimmed).toBe(true);
    });

    it('keeps every local message in place', () => {
      const resending = message(20, { status: 'progress' });
      const failedSend = message(OTHER_UUID, {
        status: 'failed',
        meta: { error: 'Network Error' },
      });
      const sending = pending();
      const window = [
        ...confirmedRange(1, 19),
        resending,
        ...confirmedRange(21, 151),
        failedSend,
        sending,
      ];

      const { messages, trimmed } = trimWindow(window);

      expect(messages).toEqual([
        resending,
        ...confirmedRange(52, 151),
        failedSend,
        sending,
      ]);
      expect(trimmed).toBe(true);
    });

    it('counts a message the server marked failed as confirmed', () => {
      const serverFailed = confirmed(3, { status: 'failed' });
      const window = [...confirmedRange(1, 2), serverFailed, confirmed(4)];

      expect(idsOf(trimWindow(window, 2).messages)).toEqual([3, 4]);
    });

    it('returns a window of at most max confirmed messages as it is', () => {
      const window = [...confirmedRange(1, 100), pending()];

      const { messages, trimmed } = trimWindow(window);

      expect(messages).toBe(window);
      expect(trimmed).toBe(false);
    });

    it('takes another maximum', () => {
      expect(idsOf(trimWindow(confirmedRange(1, 10), 3).messages)).toEqual([
        8, 9, 10,
      ]);
    });
  });

  describe('B3: constants', () => {
    it('preloads the top 6 rows at idle', () => {
      expect(IDLE_PRELOAD_LIMIT).toBe(6);
    });
  });

  describe('#needsPreload', () => {
    it('is true for a row without a window', () => {
      expect(needsPreload({ id: 1, messages: [] })).toBe(true);
      expect(needsPreload({ id: 1, dataFetched: false })).toBe(true);
    });

    it('is true for a stale window', () => {
      expect(
        needsPreload({ id: 1, dataFetched: true, windowStale: true })
      ).toBe(true);
    });

    it('is false for a window that is up to date, however long ago it was reconciled', () => {
      expect(
        needsPreload({ id: 1, dataFetched: true, windowReconciledAt: 0 })
      ).toBe(false);
      expect(
        needsPreload({ id: 1, dataFetched: true, windowStale: false })
      ).toBe(false);
    });
  });

  describe('#selectIdlePreloadCandidates', () => {
    const row = (id, overrides = {}) => ({
      id,
      unread_count: 1,
      waiting_since: 0,
      messages: [],
      ...overrides,
    });

    it('takes only rows that are unread or waiting for a reply', () => {
      const rows = [
        row(1),
        row(2, { unread_count: 0 }),
        row(3, { unread_count: 0, waiting_since: 1765100000 }),
        row(4, { unread_count: 0, waiting_since: 0 }),
        row(5, { unread_count: undefined, waiting_since: undefined }),
      ];

      expect(selectIdlePreloadCandidates(rows, null)).toEqual([1, 3]);
    });

    it('skips the selected row', () => {
      const rows = [row(1), row(2), row(3)];

      expect(selectIdlePreloadCandidates(rows, 2)).toEqual([1, 3]);
    });

    it('skips rows whose window is up to date and keeps stale windows', () => {
      const rows = [
        row(1, { dataFetched: true }),
        row(2, { dataFetched: true, windowStale: true }),
        row(3),
      ];

      expect(selectIdlePreloadCandidates(rows, null)).toEqual([2, 3]);
    });

    it('returns at most the first 6, in display order', () => {
      const rows = [9, 3, 7, 1, 8, 2, 6, 4].map(id => row(id));

      expect(selectIdlePreloadCandidates(rows, null)).toEqual([
        9, 3, 7, 1, 8, 2,
      ]);
    });

    it('takes another limit', () => {
      const rows = idRange(1, 5).map(id => row(id));

      expect(selectIdlePreloadCandidates(rows, null, 2)).toEqual([1, 2]);
    });

    it('a row with an up-to-date window keeps its place among the first 6, so a landed preload pulls in no seventh row', () => {
      const rows = idRange(1, 8).map(id => row(id));
      rows[1] = row(2, { dataFetched: true });

      expect(selectIdlePreloadCandidates(rows, null)).toEqual([1, 3, 4, 5, 6]);
    });
  });
});
