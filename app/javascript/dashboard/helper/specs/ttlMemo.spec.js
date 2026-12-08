import { createTtlMemo, FIVE_MINUTES_MS } from '../ttlMemo';

describe('createTtlMemo', () => {
  let clock;
  let memo;

  beforeEach(() => {
    clock = 1000;
    memo = createTtlMemo(FIVE_MINUTES_MS, () => clock);
  });

  it('is not fresh before mark', () => {
    expect(memo.isFresh('a')).toBe(false);
  });

  it('fresh right after mark', () => {
    memo.mark('a');
    expect(memo.isFresh('a')).toBe(true);
    clock += FIVE_MINUTES_MS - 1;
    expect(memo.isFresh('a')).toBe(true);
  });

  it('stale at exactly 300000 ms', () => {
    memo.mark('a');
    clock += 300000;
    expect(memo.isFresh('a')).toBe(false);
  });

  it('forget and clear', () => {
    memo.mark('a');
    memo.mark('b');
    memo.forget('a');
    expect(memo.isFresh('a')).toBe(false);
    expect(memo.isFresh('b')).toBe(true);
    memo.clear();
    expect(memo.isFresh('b')).toBe(false);
  });

  it('keys are independent', () => {
    memo.mark('a');
    expect(memo.isFresh('b')).toBe(false);
  });
});
