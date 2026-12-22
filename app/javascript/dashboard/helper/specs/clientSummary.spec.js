import { firstDepositView } from '../clientSummary';

const deposit = values => ({
  at: '2025-02-25T00:30:00+02:00',
  amount: 1000,
  currency: 'UAH',
  usd: 24.12,
  ...values,
});

describe('firstDepositView', () => {
  it('puts the amount first and the Kyiv date with the USD value under it', () => {
    expect(firstDepositView(deposit())).toEqual({
      main: '1\u00A0000\u00A0UAH',
      details: '25.02.2025 · ≈\u00A024,12\u00A0USD',
    });
  });

  it('does not repeat USD for a USD deposit or without a USD value', () => {
    expect(
      firstDepositView(deposit({ currency: 'USD', amount: 50.5, usd: 50.5 }))
    ).toEqual({ main: '50,5\u00A0USD', details: '25.02.2025' });
    expect(firstDepositView(deposit({ usd: null })).details).toBe('25.02.2025');
  });

  it('shows the date alone when the amount is unknown', () => {
    expect(firstDepositView(deposit({ amount: null }))).toEqual({
      main: '25.02.2025',
      details: '',
    });
  });

  it('is empty without a successful deposit', () => {
    expect(firstDepositView(null)).toBeNull();
    expect(firstDepositView(undefined)).toBeNull();
  });
});
