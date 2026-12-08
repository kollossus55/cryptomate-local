// GENERATED FILE — DO NOT EDIT.
// Copied from /shared/trading by scripts/sync-shared.mjs.
// Edit the source in /shared/trading and re-run: npm run sync:functions
/**
 * V7 price history for the strategy workbench (docs/rebuild/v7-plan.md).
 *
 * Closed candles per venue, symbol and timeframe, fetched from the venue's public
 * API and cached under data/v7/bars/<venue>/<tf>/<SYMBOL>.json. Each refresh only
 * asks for bars after the last cached one.
 *
 * Separate from the V6 research store (v6Bars.js) on purpose: that store carries the
 * holdout lock and the frozen research data. Nothing here reads or writes it.
 *
 * Bars are objects { t, o, h, l, c, v, qv }: t is the open time in ms, qv the quote volume.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const V7_TIMEFRAMES = Object.freeze(['5m', '15m', '1h', '4h', '1d']);
export const TF_MS = Object.freeze({ '5m': 300000, '15m': 900000, '1h': 3600000, '4h': 14400000, '1d': 86400000 });
/** Bars per year, for annualising: crypto trades every hour of every day. */
export const PERIODS_PER_YEAR = Object.freeze(Object.fromEntries(
  Object.entries(TF_MS).map(([tf, ms]) => [tf, Math.round((365 * 86400000) / ms)]),
));
/** How far back a first fetch goes, per timeframe. Enough for a useful backtest, small enough to cache. */
export const DEFAULT_HISTORY_DAYS = Object.freeze({ '5m': 365, '15m': 730, '1h': 1460, '4h': 2190, '1d': 2920 });

export const BAR_VENUES = Object.freeze(['binance', 'okx']);

let dirOverride = null;

/** Points every V7 data file at another folder (tests use a temp dir). */
export function configureV7Bars({ dir = null } = {}) {
  dirOverride = dir;
}

/**
 * The V7 data folder, data/v7 in the app root (the folder holding package.json).
 * Walks up rather than using a fixed depth: sync-shared.mjs copies this file.
 */
export function v7DataRoot() {
  if (dirOverride) return dirOverride;
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (;;) {
    if (existsSync(path.join(dir, 'package.json')) && existsSync(path.join(dir, 'data'))) return path.join(dir, 'data', 'v7');
    const up = path.dirname(dir);
    if (up === dir) return path.join(process.cwd(), 'data', 'v7');
    dir = up;
  }
}

const cacheRoot = () => path.join(v7DataRoot(), 'bars');

export function assertTimeframe(tf) {
  if (!TF_MS[tf]) throw new Error(`Unsupported timeframe ${tf}: use one of ${V7_TIMEFRAMES.join(', ')}`);
}

const SYMBOL_RE = /^[A-Z0-9]{2,20}USDT$/;
export function assertSymbol(symbol) {
  if (!SYMBOL_RE.test(symbol || '')) throw new Error(`Unsupported symbol ${symbol}: use a USDT pair such as BTCUSDT`);
}

function filePath(venue, tf, symbol) {
  return path.join(cacheRoot(), venue, tf, `${symbol}.json`);
}

/**
 * The cache file: bars oldest first, and historyStart, the earliest time already asked
 * for (the venue had nothing older), so a longer request does not re-download.
 */
function readCache(symbol, tf, venue) {
  const f = filePath(venue, tf, symbol);
  if (!existsSync(f)) return { bars: [], historyStart: null };
  try {
    const j = JSON.parse(readFileSync(f, 'utf8'));
    const bars = (j.bars || []).map(([t, o, h, l, c, v, qv]) => ({ t, o, h, l, c, v, qv }));
    return { bars, historyStart: Number.isFinite(j.historyStart) ? j.historyStart : bars[0]?.t ?? null };
  } catch {
    return { bars: [], historyStart: null };
  }
}

/** Cached bars, oldest first, or [] when none are cached. */
export function readCachedBars(symbol, tf, { venue = 'binance' } = {}) {
  assertSymbol(symbol);
  assertTimeframe(tf);
  return readCache(symbol, tf, venue).bars;
}

function writeCache(symbol, tf, venue, bars, historyStart) {
  const f = filePath(venue, tf, symbol);
  mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.tmp`;
  writeFileSync(tmp, JSON.stringify({ venue, symbol, tf, updated: Date.now(), historyStart, bars: bars.map((b) => [b.t, b.o, b.h, b.l, b.c, b.v, b.qv]) }));
  renameSync(tmp, f);
}

// ---------- venue fetchers (public, unsigned) ----------

async function getJson(fetchFn, url) {
  const res = await fetchFn(url, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return res.json();
}

const BINANCE_TF = { '5m': '5m', '15m': '15m', '1h': '1h', '4h': '4h', '1d': '1d' };
const OKX_TF = { '5m': '5m', '15m': '15m', '1h': '1H', '4h': '4Hutc', '1d': '1Dutc' };

/** Binance spot klines from `start`, oldest first, 1000 per page. */
async function fetchBinance(symbol, tf, start, now, fetchFn) {
  const out = [];
  let from = start;
  for (let page = 0; page < 500 && from < now; page++) {
    const rows = await getJson(fetchFn, `https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=${BINANCE_TF[tf]}&startTime=${from}&limit=1000`);
    if (!Array.isArray(rows) || !rows.length) break;
    for (const k of rows) {
      if (Number(k[0]) <= now) out.push({ t: Number(k[0]), o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5], qv: +k[7] });
    }
    const next = Number(rows.at(-1)[0]) + TF_MS[tf];
    if (next <= from || next > now || rows.length < 1000) break;
    from = next;
  }
  return out;
}

/** OKX spot candles from `start`, newest first in pages of 100, returned oldest first. */
async function fetchOkx(symbol, tf, start, now, fetchFn) {
  const inst = `${symbol.slice(0, -4)}-USDT`;
  const out = [];
  let after = now;
  for (let page = 0; page < 2000 && after > start; page++) {
    const data = await getJson(fetchFn, `https://www.okx.com/api/v5/market/history-candles?instId=${inst}&bar=${OKX_TF[tf]}&after=${after}&limit=100`);
    const rows = data?.code === '0' ? data.data : null;
    if (!Array.isArray(rows) || !rows.length) break;
    for (const k of rows) {
      const t = Number(k[0]);
      if (t >= start) out.push({ t, o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5], qv: +(k[7] ?? 0) });
    }
    const oldest = Number(rows.at(-1)[0]);
    if (oldest >= after) break;
    after = oldest;
  }
  return out.sort((a, b) => a.t - b.t);
}

const FETCHERS = { binance: fetchBinance, okx: fetchOkx };

/**
 * Cached bars brought up to date: only closed bars, oldest first, no duplicates.
 * @param {string} symbol e.g. BTCUSDT
 * @param {string} tf one of V7_TIMEFRAMES
 * @param {{ venue?: string, now?: number, historyDays?: number, fetchFn?: Function }} [opts]
 * @returns {Promise<{ bars: object[], fetched: number, error: string|null }>}
 */
export async function refreshBars(symbol, tf, { venue = 'binance', now = Date.now(), historyDays, fetchFn = globalThis.fetch } = {}) {
  assertSymbol(symbol);
  assertTimeframe(tf);
  const fetcher = FETCHERS[venue];
  if (!fetcher) throw new Error(`No history source for ${venue}: use ${BAR_VENUES.join(' or ')}`);
  const { bars: cached, historyStart } = readCache(symbol, tf, venue);
  const ms = TF_MS[tf];
  const days = historyDays ?? DEFAULT_HISTORY_DAYS[tf];
  const wantFrom = Math.floor((now - days * 86400000) / ms) * ms;
  let fresh = [];
  let error = null;
  let start = historyStart;
  try {
    // Extend backwards when a longer history is asked for than was ever asked before.
    if (cached.length && wantFrom < historyStart) {
      const older = await fetcher(symbol, tf, wantFrom, cached[0].t - 1, fetchFn);
      fresh.push(...older.filter((b) => b.t < cached[0].t));
      start = wantFrom;
    }
    if (!cached.length) start = wantFrom;
    fresh.push(...await fetcher(symbol, tf, cached.length ? cached.at(-1).t + ms : wantFrom, now, fetchFn));
  } catch (e) {
    error = e.message;
  }
  // Only closed bars: the bar opening at t closes at t + ms.
  const closed = fresh.filter((b) => b.t + ms <= now && [b.o, b.h, b.l, b.c].every((x) => Number.isFinite(x) && x > 0));
  const byT = new Map(cached.map((b) => [b.t, b]));
  for (const b of closed) byT.set(b.t, b);
  const bars = [...byT.values()].sort((a, b) => a.t - b.t);
  if (closed.length || (bars.length && start !== historyStart)) writeCache(symbol, tf, venue, bars, start);
  return { bars, fetched: closed.length, error };
}

/**
 * Bars for several symbols in [from, to], refreshed first.
 * @returns {Promise<{ bars: Map<string, object[]>, errors: object }>}
 */
export async function loadV7Bars({ symbols, tf, from = 0, to = Infinity, venue = 'binance', now = Date.now(), refresh = true, fetchFn } = {}) {
  const days = Number.isFinite(from) && from > 0 ? Math.ceil((now - from) / 86400000) + 1 : undefined;
  const out = new Map();
  const errors = {};
  for (const symbol of symbols) {
    let bars;
    if (refresh) {
      const r = await refreshBars(symbol, tf, { venue, now, historyDays: days, fetchFn });
      bars = r.bars;
      if (r.error) errors[symbol] = r.error;
    } else {
      bars = readCachedBars(symbol, tf, { venue });
    }
    const slice = bars.filter((b) => b.t >= from && b.t <= to);
    if (slice.length) out.set(symbol, slice);
    else if (!errors[symbol]) errors[symbol] = 'no bars in range';
  }
  return { bars: out, errors };
}
