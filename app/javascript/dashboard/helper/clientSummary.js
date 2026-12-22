const NBSP = '\u00A0';
const amountFormat = new Intl.NumberFormat('uk-UA', {
  maximumFractionDigits: 2,
});

const isKnown = value => value !== null && value !== undefined;

const moneyText = (amount, currency) =>
  [amountFormat.format(amount), currency].filter(Boolean).join(NBSP);

/**
 * The player's first deposit in two parts for the narrow contact panel: the amount («1 000 UAH») and, under it, the date
 * with the USD value («25.02.2025 · ≈ 24,12 USD»). Spaces inside an amount do not break, so a line can only wrap between
 * the parts. The date is taken from the ISO string as is, since mono-crm sends Kyiv time, so it does not depend on the
 * agent's time zone. When the amount is unknown, the date takes its place.
 * @param {{ at: string, amount: ?number, currency: ?string, usd: ?number } | null} deposit
 * @returns {{ main: string, details: string } | null} Null when there was no successful deposit.
 */
export const firstDepositView = deposit => {
  if (!deposit?.at) return null;
  const { at, amount, currency, usd } = deposit;
  const date = at.slice(0, 10).split('-').reverse().join('.');
  if (!isKnown(amount)) return { main: date, details: '' };
  const approximateUsd =
    isKnown(usd) && currency !== 'USD' && `≈${NBSP}${moneyText(usd, 'USD')}`;
  return {
    main: moneyText(amount, currency),
    details: [date, approximateUsd].filter(Boolean).join(' · '),
  };
};
