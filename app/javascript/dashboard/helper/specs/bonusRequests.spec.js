import {
  isRealPlayerId,
  formatCmsTime,
  statusTone,
  chipStatusBadge,
  hasActiveBonusRequests,
  bonusRequestError,
} from '../bonusRequests';

describe('bonusRequests helper', () => {
  it('accepts only real xxxx-xxxx player ids', () => {
    expect(isRealPlayerId('8011-4264')).toBe(true);
    expect(isRealPlayerId('0000-0000')).toBe(false);
    expect(isRealPlayerId('80114264')).toBe(false);
    expect(isRealPlayerId(' 8011-4264')).toBe(false);
    expect(isRealPlayerId('')).toBe(false);
  });

  it('formats CMS Kyiv time without a time zone shift', () => {
    expect(formatCmsTime('2026-12-09T15:10:00')).toBe('09.12.2026 15:10');
    expect(formatCmsTime('2026-12-09T23:59:59.123456')).toBe(
      '09.12.2026 23:59'
    );
    expect(formatCmsTime(null)).toBe('');
  });

  it('maps statuses and chip statuses to tones', () => {
    expect(statusTone('pending')).toBe('amber');
    expect(statusTone('approved')).toBe('teal');
    expect(statusTone('rejected')).toBe('ruby');
    expect(statusTone('unknown')).toBe('slate');
    expect(chipStatusBadge(null)).toBeNull();
    expect(chipStatusBadge('completed')).toEqual({
      status: 'completed',
      tone: 'teal',
    });
    expect(chipStatusBadge('in_progress')).toEqual({
      status: 'in_progress',
      tone: 'amber',
    });
    expect(chipStatusBadge('weird')).toEqual({
      status: 'other',
      tone: 'slate',
    });
  });

  it('keeps refreshing while a decision or a chip transfer is pending', () => {
    expect(hasActiveBonusRequests([{ status: 'pending' }])).toBe(true);
    expect(
      hasActiveBonusRequests([
        { status: 'approved', chip_task_status: 'pending' },
      ])
    ).toBe(true);
    expect(
      hasActiveBonusRequests([
        { status: 'approved', chip_task_status: 'completed' },
        { status: 'rejected', chip_task_status: null },
      ])
    ).toBe(false);
  });

  it("returns the CMS's explanation, else the server's error code", () => {
    const failure = data => ({ response: { data } });

    expect(
      bonusRequestError(
        failure({ code: 'cms_rejected', error: 'Укажите комментарий' })
      )
    ).toEqual({ text: 'Укажите комментарий' });
    expect(bonusRequestError(failure({ code: 'rate_limited' }))).toEqual({
      code: 'rate_limited',
    });
    expect(bonusRequestError(failure({ error: 'boom' }))).toEqual({
      code: 'generic',
    });
    expect(bonusRequestError(new Error('network'))).toEqual({
      code: 'generic',
    });
  });
});
