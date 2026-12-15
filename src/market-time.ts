// Market-time helpers. Report schedules and snapshot dates are expressed in
// America/Toronto (ET) so a snapshot taken Saturday evening in BC is still
// Saturday's point, not Sunday's UTC date. Keep in sync with server.js and
// the market-status pill in public/index.html.
export const MARKET_TIMEZONE = 'America/Toronto';

const marketDateFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: MARKET_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

export function marketDateString(date: Date = new Date()): string {
  const parts: Record<string, string> = {};
  for (const part of marketDateFmt.formatToParts(date)) {
    parts[part.type] = part.value;
  }
  return `${parts.year}-${parts.month}-${parts.day}`;
}
