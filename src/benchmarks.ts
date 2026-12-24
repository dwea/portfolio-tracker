import YahooFinance from 'yahoo-finance2';

// Benchmark overlays for the interactive charts, so an account's total line
// can be read against the market instead of in isolation.
//
// These are CAD-listed ETF proxies, not the raw indices, on purpose:
// - adjusted close includes reinvested distributions, so a dividend-heavy
//   portfolio is not compared against a price-only index;
// - CAD pricing means the US benchmarks carry the same currency effect
//   Dave's CAD accounts already show for US holdings.
export interface BenchmarkDef {
  symbol: string;
  label: string;
  proxy: string;
}

export const BENCHMARKS: BenchmarkDef[] = [
  { symbol: 'VFV.TO', label: 'S&P 500', proxy: 'VFV.TO' },
  { symbol: 'XIC.TO', label: 'TSX Composite', proxy: 'XIC.TO' },
  { symbol: 'QQC.TO', label: 'Nasdaq-100', proxy: 'QQC.TO' },
  { symbol: 'XEQT.TO', label: 'Global equity', proxy: 'XEQT.TO' },
];

export interface BenchmarkPoint {
  date: string; // YYYY-MM-DD, market date
  close: number;
}

export interface BenchmarkSeries extends BenchmarkDef {
  points: BenchmarkPoint[];
}

const yf = new YahooFinance({ suppressNotices: ['yahooSurvey'] });

// In-memory cache per symbol. Chart views are frequent and benchmark history
// only changes once a day, so refetch at most every 6 hours, or when a wider
// range than the cached one is asked for (7D -> All).
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const cache = new Map<string, { fetchedAt: number; from: string; points: BenchmarkPoint[] }>();

function toDateString(date: Date): string {
  return date.toISOString().slice(0, 10);
}

async function fetchBenchmark(def: BenchmarkDef, from: string, to: string): Promise<BenchmarkSeries> {
  const cached = cache.get(def.symbol);
  const fresh = cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS;
  if (cached && fresh && cached.from <= from) {
    return { ...def, points: cached.points.filter(p => p.date <= to) };
  }

  // Start a few days early so the first chart date always has a close on or
  // before it to anchor the comparison, even after a holiday weekend.
  const period1 = new Date(`${from}T00:00:00Z`);
  period1.setUTCDate(period1.getUTCDate() - 7);
  const period2 = new Date(`${to}T00:00:00Z`);
  period2.setUTCDate(period2.getUTCDate() + 1);

  const result: any = await yf.chart(def.symbol, {
    period1,
    period2,
    interval: '1d',
    events: 'div|split',
  } as any);

  const points: BenchmarkPoint[] = (result?.quotes || [])
    .map((q: any) => ({
      date: q.date instanceof Date ? toDateString(q.date) : String(q.date).slice(0, 10),
      close: typeof q.adjclose === 'number' ? q.adjclose : q.close,
    }))
    .filter((p: BenchmarkPoint) => p.date && typeof p.close === 'number' && p.close > 0)
    .sort((a: BenchmarkPoint, b: BenchmarkPoint) => a.date.localeCompare(b.date));

  if (points.length === 0) throw new Error(`No benchmark history for ${def.symbol}`);

  cache.set(def.symbol, { fetchedAt: Date.now(), from, points });
  return { ...def, points };
}

// Fetch every benchmark for a chart window. A benchmark that fails is
// dropped rather than failing the whole chart view.
export async function getBenchmarkHistory(from: string, to: string): Promise<BenchmarkSeries[]> {
  const results = await Promise.allSettled(BENCHMARKS.map(def => fetchBenchmark(def, from, to)));
  const series: BenchmarkSeries[] = [];
  results.forEach((result, i) => {
    if (result.status === 'fulfilled') {
      series.push(result.value);
    } else {
      console.error(`Benchmark ${BENCHMARKS[i].symbol} unavailable:`, result.reason?.message || result.reason);
    }
  });
  return series;
}
