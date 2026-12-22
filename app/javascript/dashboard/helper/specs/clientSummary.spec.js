import { firstDepositText } from '../clientSummary';

const deposit = values => ({
  at: '2025-02-25T00:30:00+02:00',
  amount: 1000,
  currency: 'UAH',
  usd: 24.12,
  ...values,
});
const textOf = value => firstDepositText(value).replace(/\s/g, ' ');

describe('firstDepositText', () => {
  it('writes the Kyiv date, the amount and its USD value', () => {
    expect(textOf(deposit())).toBe('25.02.2025, 1 000 UAH (≈ 24,12 USD)');
  });

  it('does not repeat USD for a USD deposit or without a USD value', () => {
    expect(textOf(deposit({ currency: 'USD', amount: 50.5, usd: 50.5 }))).toBe(
      '25.02.2025, 50,5 USD'
    );
    expect(textOf(deposit({ usd: null }))).toBe('25.02.2025, 1 000 UAH');
  });

  it('keeps only the date when the amount is unknown', () => {
    expect(textOf(deposit({ amount: null }))).toBe('25.02.2025');
  });

  it('is empty without a successful deposit', () => {
    expect(firstDepositText(null)).toBe('');
    expect(firstDepositText(undefined)).toBe('');
  });
});
