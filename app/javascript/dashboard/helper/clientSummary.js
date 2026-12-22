const amountFormat = new Intl.NumberFormat('uk-UA', {
  maximumFractionDigits: 2,
});

const moneyText = (amount, currency) =>
  [amountFormat.format(amount), currency].filter(Boolean).join(' ');

/**
 * The player's first deposit as the backoffice writes it: «25.02.2025, 1 000 UAH (≈ 24,12 USD)». The date is taken from
 * the ISO string as is, since mono-crm sends Kyiv time, so it does not depend on the agent's time zone.
 * @param {{ at: string, amount: ?number, currency: ?string, usd: ?number } | null} deposit
 * @returns {string} Empty when there was no successful deposit.
 */
export const firstDepositText = deposit => {
  if (!deposit?.at) return '';
  const { at, amount, currency, usd } = deposit;
  const date = at.slice(0, 10).split('-').reverse().join('.');
  if (amount === null || amount === undefined) return date;
  const hasUsd = usd !== null && usd !== undefined && currency !== 'USD';
  const approximateUsd = hasUsd ? ` (≈ ${moneyText(usd, 'USD')})` : '';
  return `${date}, ${moneyText(amount, currency)}${approximateUsd}`;
};
