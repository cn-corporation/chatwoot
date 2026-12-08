import {
  RENDER_CAP,
  initialRenderFromId,
  nextRenderFromId,
} from '../renderCap';

const withIds = ids => ids.map(id => ({ id }));
const range = (from, to) =>
  Array.from({ length: to - from + 1 }, (_, index) => from + index);
const pending = key => ({ id: `5d1b5a5e-4c1f-4a4e-9a51-${key}` });

describe('renderCap', () => {
  it('caps the first render at 40 messages', () => {
    expect(RENDER_CAP).toBe(40);
  });

  describe('#initialRenderFromId', () => {
    it('null for 40 or fewer', () => {
      expect(initialRenderFromId(withIds(range(1, 40)), undefined)).toBeNull();
      expect(initialRenderFromId([], undefined)).toBeNull();
    });

    it('the 61st id for 100 messages', () => {
      expect(initialRenderFromId(withIds(range(1, 100)), undefined)).toBe(61);
    });

    it('the first unread id when more than 40 are unread', () => {
      const messages = withIds(range(1, 100));

      expect(initialRenderFromId(messages, messages[30].id)).toBe(31);
    });

    it('the newest 40 when fewer than 40 are unread', () => {
      expect(initialRenderFromId(withIds(range(1, 100)), 81)).toBe(61);
    });

    it('null when every message is unread', () => {
      expect(initialRenderFromId(withIds(range(1, 100)), 1)).toBeNull();
    });

    it('the newest 40 when the first unread message is not in the window', () => {
      expect(initialRenderFromId(withIds(range(1, 100)), 5000)).toBe(61);
    });

    it('ignores non-numeric ids', () => {
      const interleave = ids =>
        ids.flatMap((id, index) =>
          index % 10 === 0 ? [pending(index), { id }] : [{ id }]
        );

      expect(
        initialRenderFromId(interleave(range(1, 40)), undefined)
      ).toBeNull();
      expect(initialRenderFromId(interleave(range(1, 50)), undefined)).toBe(11);
      expect(
        initialRenderFromId(interleave(range(1, 50)), pending(10).id)
      ).toBe(11);
    });

    it('starts low enough to render every message from that position on when ids are out of order', () => {
      const ids = [...range(1, 60), 100, ...range(61, 99)];

      expect(initialRenderFromId(withIds(ids), undefined)).toBe(61);
    });

    it('takes a custom cap', () => {
      expect(initialRenderFromId(withIds(range(1, 10)), undefined, 4)).toBe(7);
    });
  });

  describe('#nextRenderFromId', () => {
    it('next chunk moves 40 back, then null', () => {
      const messages = withIds(range(1, 100));

      expect(nextRenderFromId(messages, 61)).toBe(21);
      expect(nextRenderFromId(messages, 21)).toBeNull();
    });

    it('null when the chunk reaches the first message exactly', () => {
      expect(nextRenderFromId(withIds(range(1, 80)), 41)).toBeNull();
    });

    it('counts from the first message at or above fromId when fromId has left the window', () => {
      const messages = withIds(range(1, 100).filter(id => id !== 61));

      expect(nextRenderFromId(messages, 61)).toBe(21);
    });

    it('null when the window was replaced by newer messages only', () => {
      expect(nextRenderFromId(withIds(range(111, 130)), 61)).toBeNull();
    });

    it('moves back from the end when every message is older than fromId', () => {
      expect(nextRenderFromId(withIds(range(1, 100)), 500)).toBe(61);
    });

    it('ignores non-numeric ids', () => {
      const messages = [
        pending(1),
        ...withIds(range(1, 50)),
        pending(2),
        ...withIds(range(51, 100)),
        pending(3),
      ];

      expect(nextRenderFromId(messages, 61)).toBe(21);
    });

    it('starts low enough to render every message from that position on when ids are out of order', () => {
      const ids = [...range(1, 20), 25, ...range(21, 24), ...range(26, 100)];

      expect(nextRenderFromId(withIds(ids), 61)).toBe(21);
    });

    it('takes a custom chunk', () => {
      expect(nextRenderFromId(withIds(range(1, 10)), 7, 4)).toBe(3);
    });
  });
});
