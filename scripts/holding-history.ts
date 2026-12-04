// Holding history: view one holding's recorded changes and move a change to a
// different date.
//
// The tracker never stored trades — it stores one snapshot per day per
// (report, account), and a "change" is any day whose share count differs from
// the previous recorded day. That makes the snapshot series enough to
// reconstruct a holding's history (date, buy/sell, shares, that day's price,
// running average cost, realized gain), and enough to repair it when a trade
// was recorded late: moving a change's date rewrites the share count on every
// snapshot between the new and old dates, recomputing each day's value from
// the price already stored in that day. Prices are never borrowed from a
// neighbouring day — on a volatile stock one day off is a materially wrong
// value. The one case that needs an outside price is a day whose snapshot has
// no usable price for the holding (it wasn't in the snapshot yet, or the row
// holds the ticker at 0 shares, which the quote fetch skips): then Yahoo's
// close for that exact date is used, and if Yahoo has no close for that date
// the whole move aborts rather than substituting another day's price.
//
// Cash is deliberately untouched — only the holding's own rows change, plus
// the per-day weights and account totals that are arithmetic on them.
//
// Usage:
//   npx tsx scripts/holding-history.ts <report> <account> <ticker>
//   npx tsx scripts/holding-history.ts <report> <account> <ticker> move <recordedDate> <newDate> [--apply]
//
// <report> is the report name ("Report A") or slug ("report-a"). Without
// --apply, a move is a dry run: it prints exactly what would change and
// writes nothing. With --apply, the database is backed up first
// (data/portfolio.db.backup-<timestamp>) and then the rows are rewritten.
import initSqlJs from 'sql.js';
import { readFileSync, writeFileSync, copyFileSync, existsSync } from 'fs';
import { join } from 'path';
import YahooFinance from 'yahoo-finance2';
import { insertSnapshot, reportSlug } from '../src/db.js';

const yf = new YahooFinance({ suppressNotices: ['yahooSurvey'] });
const DB_PATH = join(process.cwd(), 'data', 'portfolio.db');

interface DayRow {
  date: string;
  timestamp: string;
  accountCurrency: string;
  portfolioTotalCad: number;
  dailyChange: number;
  dailyChangePercent: number;
  holdings: any[];
}

interface ChangeEvent {
  date: string;
  delta: number;
  before: number;
  after: number;
  price: number | null; // in account currency, as stored (or Yahoo's close for that date)
  priceNote: string | null;
  opening: boolean; // first appearance in the recorded history
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function addDays(dateStr: string, days: number): string {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function convertToYahooTicker(ticker: string): string {
  if (ticker.startsWith('TSE:')) return ticker.replace('TSE:', '') + '.TO';
  if (ticker.startsWith('NASDAQ:') || ticker.startsWith('NYSE:')) return ticker.split(':')[1].toUpperCase();
  return ticker.toUpperCase();
}

async function fetchHistoricalCloses(yahooSymbol: string, period1: string, period2: string) {
  const maxRetries = 3;
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      const result = await yf.chart(yahooSymbol, { period1, period2, interval: '1d' });
      const byDate = new Map<string, number>();
      for (const q of result.quotes) {
        if (typeof q.close === 'number') byDate.set(q.date.toISOString().slice(0, 10), q.close);
      }
      return { currency: result.meta.currency as string, byDate };
    } catch (e: any) {
      if (attempt === maxRetries - 1) {
        console.warn(`  ⚠ ${yahooSymbol}: failed after ${maxRetries} attempts (${e.message})`);
        return null;
      }
      await delay(1000 * (attempt + 1));
    }
  }
  return null;
}

// Fetches exact-date closes (converted into the account currency) for one
// ticker across the given dates. Any date Yahoo has no close for is simply
// absent from the result — callers treat that as "cannot price this day".
async function fetchConvertedCloses(
  displayTicker: string,
  accountCurrency: string,
  dates: string[]
): Promise<Map<string, { price: number; convFactor: number }>> {
  const out = new Map<string, { price: number; convFactor: number }>();
  if (dates.length === 0) return out;
  const sorted = [...dates].sort();
  const from = addDays(sorted[0], -3);
  const to = addDays(sorted[sorted.length - 1], 1);
  const yahooSymbol = convertToYahooTicker(displayTicker);
  const hist = await fetchHistoricalCloses(yahooSymbol, from, to);
  if (!hist) return out;
  let fxByDate: Map<string, number> | null = null;
  if (
    (hist.currency === 'USD' && accountCurrency === 'CAD') ||
    (hist.currency === 'CAD' && accountCurrency === 'USD')
  ) {
    const fx = await fetchHistoricalCloses('CADUSD=X', from, to);
    fxByDate = fx?.byDate ?? null;
  }
  for (const date of dates) {
    const nativeClose = hist.byDate.get(date);
    if (typeof nativeClose !== 'number') continue;
    let convFactor = 1;
    if (hist.currency === 'USD' && accountCurrency === 'CAD') {
      const cadusd = fxByDate?.get(date);
      if (!cadusd) continue; // no FX rate for that exact date — cannot price it
      convFactor = 1 / cadusd;
    } else if (hist.currency === 'CAD' && accountCurrency === 'USD') {
      const cadusd = fxByDate?.get(date);
      if (!cadusd) continue;
      convFactor = cadusd;
    }
    out.set(date, { price: nativeClose * convFactor, convFactor });
  }
  return out;
}

function findHolding(holdings: any[], ticker: string): any | undefined {
  const wanted = ticker.toUpperCase();
  return holdings.find(
    (h) => (h.ticker || '').toUpperCase() === wanted || (h.displayTicker || '').toUpperCase() === wanted
  );
}

function sharesOf(holdings: any[], ticker: string): number {
  const h = findHolding(holdings, ticker);
  return h ? h.shares || 0 : 0;
}

function storedPriceOf(holdings: any[], ticker: string): number | null {
  const h = findHolding(holdings, ticker);
  return h && typeof h.price === 'number' ? h.price : null;
}

// Derive the change list from the snapshot series alone (no Yahoo): a change
// is any recorded day whose share count differs from the previous recorded
// day. Prices come from the snapshots; an event day whose snapshot carries no
// price (typical for the day a position reaches 0 — the quote fetch skips
// 0-share tickers) falls back to the previous day's stored price and says so.
function deriveEvents(rows: DayRow[], ticker: string): ChangeEvent[] {
  const events: ChangeEvent[] = [];
  let prevShares: number | null = null;
  let prevPrice: number | null = null;
  for (const row of rows) {
    const shares = sharesOf(row.holdings, ticker);
    const price = storedPriceOf(row.holdings, ticker);
    if (prevShares === null) {
      if (shares > 0) {
        events.push({ date: row.date, delta: shares, before: 0, after: shares, price, priceNote: null, opening: true });
      }
    } else if (shares !== prevShares) {
      let eventPrice = price;
      let note: string | null = null;
      if (eventPrice === null && prevPrice !== null) {
        eventPrice = prevPrice;
        note = 'priced at the previous recorded close — the snapshot for this day carries no price';
      }
      events.push({ date: row.date, delta: shares - prevShares, before: prevShares, after: shares, price: eventPrice, priceNote: note, opening: false });
    }
    prevShares = shares;
    if (price !== null) prevPrice = price;
  }
  return events;
}

function fmtMoney(n: number): string {
  return '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function fmtShares(n: number): string {
  return n.toLocaleString('en-US');
}

function fmtSignedShares(n: number): string {
  return (n > 0 ? '+' : '') + n.toLocaleString('en-US');
}

async function printHistory(rows: DayRow[], report: string, account: string, ticker: string): Promise<void> {
  const currency = rows[0]?.accountCurrency || 'CAD';
  const events = deriveEvents(rows, ticker);

  // Events whose day has no stored price and no prior close to fall back on:
  // try Yahoo's close for that exact date before giving up on pricing them.
  const unpriced = events.filter((e) => e.price === null).map((e) => e.date);
  if (unpriced.length > 0) {
    const closes = await fetchConvertedCloses(ticker, currency, unpriced);
    for (const e of events) {
      const c = closes.get(e.date);
      if (e.price === null && c) {
        e.price = c.price;
        e.priceNote = "priced at Yahoo's close for that date — the snapshot carries no price";
      }
    }
  }

  console.log(`\n${ticker} — ${account} (${report}), recorded history from ${rows[0]?.date ?? '—'}`);
  if (events.length === 0) {
    console.log('No changes recorded — the share count never moves in the snapshots we have.');
    return;
  }

  let held = 0;
  let costBasis = 0;
  let realized = 0;
  let totalBought = 0;
  let totalSold = 0;
  let unpricedEvents = 0;

  for (const e of events) {
    const kind = e.opening ? 'open' : e.delta > 0 ? 'buy ' : 'sell';
    const priceStr = e.price !== null ? `@ ${fmtMoney(e.price)}` : '@ price unknown';
    const value = e.price !== null ? e.price * e.after : null;
    let realizedStr = '';
    if (e.price === null) {
      unpricedEvents++;
    } else if (e.delta > 0) {
      costBasis += e.delta * e.price;
      totalBought += e.delta;
    } else {
      const avgCost = held > 0 ? costBasis / held : 0;
      const gain = Math.abs(e.delta) * (e.price - avgCost);
      realized += gain;
      costBasis -= Math.abs(e.delta) * avgCost;
      totalSold += Math.abs(e.delta);
      realizedStr = `   realized ${gain >= 0 ? '+' : ''}${fmtMoney(gain)}`;
    }
    held = e.after;
    if (held === 0) costBasis = 0;
    console.log(
      `${e.date}  ${kind} ${fmtSignedShares(e.delta).padStart(8)}  hold ${fmtShares(e.after).padStart(8)}  ${priceStr.padEnd(14)} value ${value !== null ? fmtMoney(value) : '—'}${realizedStr}`
    );
    if (e.priceNote) console.log(`             (${e.priceNote})`);
  }

  const lastPrice = [...rows].reverse().map((r) => storedPriceOf(r.holdings, ticker)).find((p) => p !== null) ?? null;
  console.log(
    `\nSummary: bought ${fmtShares(totalBought)}, sold ${fmtShares(totalSold)} · realized ${realized >= 0 ? '+' : ''}${fmtMoney(realized)}` +
      (held > 0
        ? ` · still holding ${fmtShares(held)} at avg cost ${fmtMoney(held > 0 ? costBasis / held : 0)}` +
          (lastPrice !== null ? `, unrealized ${fmtMoney(lastPrice * held - costBasis)} at the last recorded price ${fmtMoney(lastPrice)}` : '')
        : ' · position closed')
  );
  console.log(
    'Average cost is reconstructed from recorded changes only — a position already held when the\n' +
      'record begins is costed at its first recorded price, and gains before that are not knowable.'
  );
  if (unpricedEvents > 0) console.log(`${unpricedEvents} change(s) could not be priced and are excluded from the gain figures.`);
}

interface PlannedDay {
  row: DayRow;
  oldShares: number;
  newShares: number;
  newHoldings: any[];
  newTotal: number;
}

async function planMove(
  rows: DayRow[],
  ticker: string,
  recordedDate: string,
  newDate: string
): Promise<{ plan: PlannedDay[]; event: ChangeEvent; warnings: string[] }> {
  const events = deriveEvents(rows, ticker);
  const idx = events.findIndex((e) => e.date === recordedDate);
  if (idx === -1) {
    const dates = events.map((e) => e.date).join(', ') || '(none)';
    throw new Error(`No change is recorded on ${recordedDate}. Recorded changes: ${dates}`);
  }
  const event = events[idx];
  const prevEvent = events[idx - 1];
  const nextEvent = events[idx + 1];
  const warnings: string[] = [];

  if (newDate === recordedDate) throw new Error('The new date is the recorded date — nothing to move.');
  let targetDays: DayRow[];
  let targetShares: number;
  if (newDate < recordedDate) {
    if (prevEvent && newDate <= prevEvent.date)
      throw new Error(`Moving to ${newDate} would cross the previous change on ${prevEvent.date}. Move that one first, or pick a date after it.`);
    if (newDate < rows[0].date)
      throw new Error(`${newDate} predates the first snapshot (${rows[0].date}) — there is no recorded day to move the change onto.`);
    targetDays = rows.filter((r) => r.date >= newDate && r.date < recordedDate);
    targetShares = event.after;
  } else {
    if (nextEvent && newDate >= nextEvent.date)
      throw new Error(`Moving to ${newDate} would cross the next change on ${nextEvent.date}. Move that one first, or pick a date before it.`);
    if (newDate > rows[rows.length - 1].date)
      throw new Error(`${newDate} is beyond the last snapshot (${rows[rows.length - 1].date}) — there is no recorded day to move the change onto.`);
    targetDays = rows.filter((r) => r.date >= recordedDate && r.date < newDate);
    targetShares = event.before;
  }
  if (targetDays.length === 0) throw new Error('No snapshots fall between those dates — nothing would change.');

  if (!rows.some((r) => r.date === newDate)) {
    const firstVisible = (newDate < recordedDate ? targetDays[0] : rows.find((r) => r.date >= newDate))?.date;
    warnings.push(
      `No snapshot exists on ${newDate} itself, so the change will show from ${firstVisible}, the nearest recorded day. ` +
        'If the day itself matters, restore it first with scripts/restore-missing-days.ts, then move the change.'
    );
  }

  // Price any day that needs one from Yahoo — exact date only. Collect the
  // needs first so a single fetch covers the whole move, and abort the move
  // (before anything is written) if any day cannot be priced.
  const currency = rows[0].accountCurrency || 'CAD';
  const needsPrice: string[] = [];
  for (const row of targetDays) {
    const h = findHolding(row.holdings, ticker);
    if (targetShares > 0 && (!h || typeof h.price !== 'number')) needsPrice.push(row.date);
  }
  const closes = needsPrice.length > 0 ? await fetchConvertedCloses(ticker, currency, needsPrice) : new Map();
  for (const date of needsPrice) {
    if (!closes.has(date)) {
      throw new Error(
        `Cannot price ${ticker} on ${date} — no stored price and no Yahoo close for that exact date. ` +
          'The move is aborted; no days were changed. (A neighbouring day\'s price is never substituted.)'
      );
    }
  }

  const plan: PlannedDay[] = [];
  for (const row of targetDays) {
    const holdings = JSON.parse(JSON.stringify(row.holdings)); // deep copy
    const oldShares = sharesOf(holdings, ticker);
    let h = findHolding(holdings, ticker);
    if (!h) {
      const c = closes.get(row.date)!;
      h = {
        ticker,
        displayTicker: ticker,
        price: c.price,
        ...(c.convFactor !== 1 ? { convFactor: c.convFactor } : {}),
        value: 0,
        change: 0,
        changePercent: 0,
        weight: 0,
        shares: 0,
        triggered: false,
        manualPriceUsed: false,
      };
      const cashIdx = holdings.findIndex((x: any) => x.displayTicker === 'Cash' || x.ticker === 'CASH');
      if (cashIdx === -1) holdings.push(h);
      else holdings.splice(cashIdx, 0, h);
    }
    if (targetShares > 0 && typeof h.price !== 'number') {
      const c = closes.get(row.date)!;
      h.price = c.price;
      if (c.convFactor !== 1) h.convFactor = c.convFactor;
      else delete h.convFactor;
      delete h.lookupFailed;
    }
    h.shares = targetShares;
    h.value = typeof h.price === 'number' ? h.price * targetShares : 0;
    if (typeof h.change === 'number') {
      h.change = oldShares > 0 ? (h.change * targetShares) / oldShares : 0;
    }
    const total = holdings.reduce((sum: number, x: any) => sum + (x.value || 0), 0);
    for (const x of holdings) x.weight = total > 0 ? (x.value / total) * 100 : 0;
    plan.push({ row, oldShares, newShares: targetShares, newHoldings: holdings, newTotal: total });
  }
  return { plan, event, warnings };
}

async function main() {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const positional = args.filter((a) => a !== '--apply');
  const [reportArg, account, tickerArg, ...rest] = positional;
  if (!reportArg || !account || !tickerArg) {
    console.error('Usage: npx tsx scripts/holding-history.ts <report> <account> <ticker> [move <recordedDate> <newDate>] [--apply]');
    process.exit(1);
  }
  const ticker = tickerArg.toUpperCase();

  if (!existsSync(DB_PATH)) throw new Error('No database found at ' + DB_PATH);
  const SQL = await initSqlJs();
  const db = new SQL.Database(readFileSync(DB_PATH));

  // Resolve the report: accept the name ("Report A") or the slug ("report-a").
  const reportRows = db.exec(`SELECT DISTINCT report FROM daily_snapshots`);
  const knownReports = (reportRows[0]?.values.map((r: any[]) => r[0] as string) ?? []).filter(Boolean);
  const report = knownReports.find((r) => r === reportSlug(reportArg) || r === reportArg.toLowerCase());
  if (!report) {
    console.error(`No snapshots for report "${reportArg}". Reports in the database: ${knownReports.join(', ') || '(none)'}`);
    process.exit(1);
  }

  const esc = (s: string) => s.replace(/'/g, "''");
  const res = db.exec(
    `SELECT date, timestamp, account_currency, account_total, portfolio_total_cad, daily_change, daily_change_percent, snapshot
     FROM daily_snapshots WHERE report = '${esc(report)}' AND account_name = '${esc(account)}' ORDER BY date ASC, id ASC`
  );
  if (res.length === 0 || res[0].values.length === 0) {
    const accts = db.exec(`SELECT DISTINCT account_name FROM daily_snapshots WHERE report = '${esc(report)}'`);
    console.error(
      `No snapshots for ${report} / ${account}. Accounts in this report: ${(accts[0]?.values.map((r: any[]) => r[0]) ?? []).join(', ') || '(none)'}`
    );
    process.exit(1);
  }
  const rows: DayRow[] = res[0].values.map((v: any[]) => ({
    date: v[0],
    timestamp: v[1],
    accountCurrency: v[2] || 'CAD',
    portfolioTotalCad: v[4] ?? 0,
    dailyChange: v[5] ?? 0,
    dailyChangePercent: v[6] ?? 0,
    holdings: JSON.parse(v[7] || '[]'),
  }));

  if (!rows.some((r) => findHolding(r.holdings, ticker))) {
    const tickers = new Set<string>();
    rows.forEach((r) => r.holdings.forEach((h: any) => h.displayTicker && h.displayTicker !== 'Cash' && tickers.add(h.displayTicker)));
    console.error(`${ticker} never appears in ${report} / ${account}. Holdings there: ${[...tickers].sort().join(', ')}`);
    process.exit(1);
  }

  if (rest.length === 0) {
    await printHistory(rows, report, account, ticker);
    return;
  }

  if (rest[0] !== 'move' || rest.length !== 3) {
    console.error('Usage: ... <ticker> move <recordedDate> <newDate> [--apply]');
    process.exit(1);
  }
  const [, recordedDate, newDate] = rest;
  for (const d of [recordedDate, newDate]) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) {
      console.error(`Bad date "${d}" — use YYYY-MM-DD.`);
      process.exit(1);
    }
  }

  const { plan, event, warnings } = await planMove(rows, ticker, recordedDate, newDate);
  console.log(
    `\nMove the ${event.delta > 0 ? 'buy' : 'sell'} of ${fmtShares(Math.abs(event.delta))} ${ticker} (${account}, ${report}) from ${recordedDate} to ${newDate}:`
  );
  for (const p of plan) {
    const h = findHolding(p.newHoldings, ticker);
    console.log(
      `  ${p.row.date}: shares ${fmtShares(p.oldShares)} → ${fmtShares(p.newShares)}, value ${fmtMoney(findHolding(p.row.holdings, ticker)?.value ?? 0)} → ${fmtMoney(h?.value ?? 0)}, account total → ${fmtMoney(p.newTotal)}`
    );
  }
  warnings.forEach((w) => console.log(`  ⚠ ${w}`));

  if (!apply) {
    console.log('\nDry run — nothing written. Re-run with --apply to make this change.');
    return;
  }

  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
  const backupPath = `${DB_PATH}.backup-${stamp}`;
  copyFileSync(DB_PATH, backupPath);
  console.log(`\nBacked up the database to ${backupPath}`);
  for (const p of plan) {
    await insertSnapshot(
      p.row.date,
      p.row.timestamp,
      account,
      report,
      p.row.accountCurrency,
      p.newTotal,
      p.row.portfolioTotalCad,
      p.row.dailyChange,
      p.row.dailyChangePercent,
      JSON.stringify(p.newHoldings)
    );
    console.log(`  ✓ ${p.row.date} rewritten`);
  }
  console.log(`\nDone. ${plan.length} day(s) rewritten. The change now shows on ${newDate}.`);
}

main().catch((e) => {
  console.error('Failed:', e.message || e);
  process.exit(1);
});
