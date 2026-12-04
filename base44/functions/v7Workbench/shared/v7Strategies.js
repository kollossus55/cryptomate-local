// GENERATED FILE — DO NOT EDIT.
// Copied from /shared/trading by scripts/sync-shared.mjs.
// Edit the source in /shared/trading and re-run: npm run sync:functions
/**
 * V7 strategy library (docs/rebuild/v7-plan.md, phase 1).
 *
 * A strategy is a plain object made by defineV7Strategy:
 *   id, name, family, description
 *   timeframes        which of 15m, 1h, 4h, 1d it may run on
 *   params            { key: { label, type: 'int'|'number'|'bool'|'symbols', default, min, max, step } }
 *   extraSymbols(p)   symbols it reads but does not trade (e.g. a BTC trend filter)
 *   prepare(bars, p, ctx)  causal indicator arrays, computed once per run
 *   decide(ctx)       target weights { SYMBOL: 0..1 } at a bar's close, or null to keep
 *                     the current holdings unchanged
 *
 * decide's ctx: t, step, tf, params, prep, idx(s), held(s), weight(s) (the coin's share of
 * the account now, 0..1), equity.
 *
 * Causal means: the value at index i uses bars 0..i only. The backtester calls decide
 * once per bar with ctx.idx(symbol) = that symbol's last closed bar, and a test re-runs
 * every strategy on truncated data to prove no decision changes (no lookahead).
 *
 * The same decide() drives backtests and, from phase 2, paper and live deployments.
 * Long-only spot: weights are 0..1 and sum to at most 1.
 */

// ---------- indicators (causal; NaN until enough bars) ----------

export function sma(values, n) {
  const out = new Float64Array(values.length).fill(NaN);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= n) sum -= values[i - n];
    if (i >= n - 1) out[i] = sum / n;
  }
  return out;
}

export function ema(values, n) {
  const out = new Float64Array(values.length).fill(NaN);
  const k = 2 / (n + 1);
  let prev = NaN, sum = 0;
  for (let i = 0; i < values.length; i++) {
    if (i < n) {
      sum += values[i];
      if (i === n - 1) out[i] = prev = sum / n;
      continue;
    }
    out[i] = prev = values[i] * k + prev * (1 - k);
  }
  return out;
}

/** Wilder's RSI. */
export function rsi(values, n = 14) {
  const out = new Float64Array(values.length).fill(NaN);
  let gain = 0, loss = 0;
  for (let i = 1; i < values.length; i++) {
    const d = values[i] - values[i - 1];
    const g = d > 0 ? d : 0, l = d < 0 ? -d : 0;
    if (i <= n) {
      gain += g; loss += l;
      if (i === n) { gain /= n; loss /= n; out[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss); }
      continue;
    }
    gain = (gain * (n - 1) + g) / n;
    loss = (loss * (n - 1) + l) / n;
    out[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  }
  return out;
}

/** Highest value of the n bars BEFORE i (excludes bar i), for breakout tests. */
export function priorMax(values, n) {
  const out = new Float64Array(values.length).fill(NaN);
  for (let i = n; i < values.length; i++) {
    let m = -Infinity;
    for (let k = i - n; k < i; k++) if (values[k] > m) m = values[k];
    out[i] = m;
  }
  return out;
}

/** Lowest value of the n bars BEFORE i. */
export function priorMin(values, n) {
  const out = new Float64Array(values.length).fill(NaN);
  for (let i = n; i < values.length; i++) {
    let m = Infinity;
    for (let k = i - n; k < i; k++) if (values[k] < m) m = values[k];
    out[i] = m;
  }
  return out;
}

/** Rate of change over n bars, as a fraction. */
export function roc(values, n) {
  const out = new Float64Array(values.length).fill(NaN);
  for (let i = n; i < values.length; i++) out[i] = values[i - n] > 0 ? values[i] / values[i - n] - 1 : NaN;
  return out;
}

/** Rolling standard deviation of n values. */
export function rollingStd(values, n) {
  const out = new Float64Array(values.length).fill(NaN);
  for (let i = n - 1; i < values.length; i++) {
    let s = 0, s2 = 0;
    for (let k = i - n + 1; k <= i; k++) { s += values[k]; s2 += values[k] * values[k]; }
    const m = s / n;
    out[i] = Math.sqrt(Math.max(0, s2 / n - m * m) * (n / Math.max(1, n - 1)));
  }
  return out;
}

/** Annualised volatility of log returns over n bars. */
export function realisedVol(closes, n, periodsPerYear) {
  const r = new Float64Array(closes.length).fill(0);
  for (let i = 1; i < closes.length; i++) r[i] = Math.log(closes[i] / closes[i - 1]);
  const sd = rollingStd(r, n);
  const out = new Float64Array(closes.length).fill(NaN);
  for (let i = n; i < closes.length; i++) out[i] = sd[i] * Math.sqrt(periodsPerYear);
  return out;
}

/** EMA that starts at the first n finite values, for series that begin with NaN (e.g. MACD). */
export function emaFinite(values, n) {
  const out = new Float64Array(values.length).fill(NaN);
  const k = 2 / (n + 1);
  let prev = NaN, sum = 0, count = 0;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (!Number.isFinite(v)) continue;
    if (count < n) {
      sum += v; count++;
      if (count === n) out[i] = prev = sum / n;
      continue;
    }
    out[i] = prev = v * k + prev * (1 - k);
  }
  return out;
}

/** Wilder's average true range. */
export function atr(highs, lows, closes, n = 14) {
  const out = new Float64Array(closes.length).fill(NaN);
  let prev = NaN, sum = 0;
  for (let i = 1; i < closes.length; i++) {
    const tr = Math.max(highs[i] - lows[i], Math.abs(highs[i] - closes[i - 1]), Math.abs(lows[i] - closes[i - 1]));
    if (i <= n) {
      sum += tr;
      if (i === n) out[i] = prev = sum / n;
      continue;
    }
    out[i] = prev = (prev * (n - 1) + tr) / n;
  }
  return out;
}

export const INDICATORS = Object.freeze({ sma, ema, emaFinite, rsi, atr, priorMax, priorMin, roc, rollingStd, realisedVol });

// ---------- definition ----------

export const DEFAULT_SYMBOLS = Object.freeze(['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT', 'BNBUSDT', 'DOGEUSDT', 'ADAUSDT', 'LINKUSDT', 'AVAXUSDT', 'LTCUSDT']);
const TFS = ['15m', '1h', '4h', '1d'];
const PARAM_TYPES = new Set(['int', 'number', 'bool', 'symbols']);

export function defineV7Strategy(s) {
  for (const key of ['id', 'name', 'family', 'description']) if (!s?.[key]) throw new Error(`Strategy is missing ${key}`);
  if (!/^[a-z0-9_]+$/.test(s.id)) throw new Error(`Strategy id ${s.id}: lower case, digits and _ only`);
  if (typeof s.decide !== 'function') throw new Error(`Strategy ${s.id} has no decide(ctx)`);
  const timeframes = s.timeframes || TFS;
  if (!timeframes.length || timeframes.some((tf) => !TFS.includes(tf))) throw new Error(`Strategy ${s.id}: bad timeframes`);
  const params = { symbols: { label: 'Coins', type: 'symbols', default: DEFAULT_SYMBOLS.slice(0, 2) }, ...(s.params || {}) };
  for (const [k, p] of Object.entries(params)) {
    if (!PARAM_TYPES.has(p.type)) throw new Error(`Strategy ${s.id}: param ${k} has bad type ${p.type}`);
    if ((p.type === 'int' || p.type === 'number') && !(p.min <= p.default && p.default <= p.max)) {
      throw new Error(`Strategy ${s.id}: param ${k} default ${p.default} is outside ${p.min}..${p.max}`);
    }
  }
  return Object.freeze({
    timeframes, defaultTimeframe: s.defaultTimeframe || (timeframes.includes('1d') ? '1d' : timeframes[0]),
    slowAllocator: false, extraSymbols: () => [], prepare: () => ({}), ...s, params,
  });
}

/**
 * User settings merged over the defaults, checked and clamped. Unknown keys are dropped.
 * Symbols accept an array or a comma-separated string; bare names get USDT added.
 */
export function resolveParams(strategy, input = {}) {
  const out = {};
  for (const [k, p] of Object.entries(strategy.params)) {
    const raw = input[k];
    if (p.type === 'symbols') {
      const list = (Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[\s,]+/) : p.default)
        .map((x) => String(x).trim().toUpperCase()).filter(Boolean)
        .map((x) => (x.endsWith('USDT') ? x : `${x}USDT`));
      const uniq = [...new Set(list)].filter((x) => /^[A-Z0-9]{2,20}USDT$/.test(x));
      if (!uniq.length) throw new Error(`${p.label}: give at least one coin`);
      if (uniq.length > 30) throw new Error(`${p.label}: at most 30 coins`);
      out[k] = uniq;
    } else if (p.type === 'bool') {
      out[k] = raw === undefined ? p.default : raw === true || raw === 'true';
    } else {
      let v = raw === undefined || raw === '' ? p.default : Number(raw);
      if (!Number.isFinite(v)) throw new Error(`${p.label}: not a number`);
      if (p.type === 'int') v = Math.round(v);
      out[k] = Math.min(p.max, Math.max(p.min, v));
    }
  }
  return out;
}

const closesOf = (bars) => bars.map((b) => b.c);
const highsOf = (bars) => bars.map((b) => b.h);
const lowsOf = (bars) => bars.map((b) => b.l);

/** Per traded symbol, an indicator object built once by fn(bars). */
function perSymbol(bars, params, fn) {
  const out = {};
  for (const s of params.symbols) if (bars.has(s)) out[s] = fn(bars.get(s));
  return out;
}

/** Equal weight across the symbols for which on(symbol, i) is true. */
function equalWeight(ctx, on) {
  const targets = {};
  const n = ctx.params.symbols.length;
  for (const s of ctx.params.symbols) {
    const i = ctx.idx(s);
    targets[s] = i >= 0 && on(s, i) ? 1 / n : 0;
  }
  return targets;
}

const every = (ctx, n) => ctx.step % n === 0;

/** Index-aligned trend filter on another symbol, true when no filter is set. */
function filterOk(ctx) {
  if (!ctx.params.useFilter) return true;
  const f = ctx.prep.filter;
  const i = ctx.idx(ctx.params.filterSymbol?.[0]);
  return Boolean(f && i >= 0 && f.c[i] > f.ma[i]);
}

const FILTER_PARAMS = {
  useFilter: { label: 'Only when the filter coin is above its average', type: 'bool', default: false },
  filterSymbol: { label: 'Filter coin', type: 'symbols', default: ['BTCUSDT'] },
  filterLen: { label: 'Filter average length (bars)', type: 'int', default: 200, min: 10, max: 400, step: 25 },
};

function prepareFilter(bars, p) {
  const s = p.filterSymbol?.[0];
  if (!p.useFilter || !bars.has(s)) return null;
  const c = closesOf(bars.get(s));
  return { c, ma: sma(c, p.filterLen) };
}

// ---------- library ----------

export const V7_STRATEGIES = Object.freeze([
  defineV7Strategy({
    id: 'buy_hold',
    name: 'Buy and hold',
    family: 'Benchmark',
    description: 'Holds every chosen coin in equal weight from the first bar to the last. The yardstick for everything else.',
    slowAllocator: true,
    decide: (ctx) => (ctx.step === 0 ? equalWeight(ctx, () => true) : null),
  }),
  defineV7Strategy({
    id: 'sma_trend',
    name: 'Trend: price above its average',
    family: 'Trend',
    description: 'Holds a coin while its close is above its moving average, cash otherwise. Equal weight per coin.',
    params: { symbols: { label: 'Coins', type: 'symbols', default: ['BTCUSDT', 'ETHUSDT'] }, len: { label: 'Average length (bars)', type: 'int', default: 100, min: 5, max: 400, step: 10 } },
    prepare: (bars, p) => perSymbol(bars, p, (b) => { const c = closesOf(b); return { c, ma: sma(c, p.len) }; }),
    decide: (ctx) => equalWeight(ctx, (s, i) => ctx.prep[s].c[i] > ctx.prep[s].ma[i]),
  }),
  defineV7Strategy({
    id: 'sma_cross',
    name: 'Trend: fast average above slow',
    family: 'Trend',
    description: 'Holds a coin while its fast moving average is above the slow one.',
    params: {
      symbols: { label: 'Coins', type: 'symbols', default: ['BTCUSDT', 'ETHUSDT'] },
      fast: { label: 'Fast average (bars)', type: 'int', default: 20, min: 2, max: 200, step: 5 },
      slow: { label: 'Slow average (bars)', type: 'int', default: 100, min: 5, max: 400, step: 10 },
    },
    prepare: (bars, p) => perSymbol(bars, p, (b) => { const c = closesOf(b); return { f: ema(c, p.fast), s: ema(c, p.slow) }; }),
    decide: (ctx) => equalWeight(ctx, (s, i) => ctx.params.fast < ctx.params.slow && ctx.prep[s].f[i] > ctx.prep[s].s[i]),
  }),
  defineV7Strategy({
    id: 'donchian_breakout',
    name: 'Breakout: new high, exit on new low',
    family: 'Breakout',
    description: 'Buys when the close breaks above the highest high of the last N bars; sells when it breaks below the lowest low of the last M bars.',
    params: {
      symbols: { label: 'Coins', type: 'symbols', default: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'] },
      entryLen: { label: 'Breakout length (bars)', type: 'int', default: 55, min: 5, max: 300, step: 5 },
      exitLen: { label: 'Exit length (bars)', type: 'int', default: 20, min: 3, max: 200, step: 5 },
      ...FILTER_PARAMS,
    },
    extraSymbols: (p) => (p.useFilter ? p.filterSymbol : []),
    prepare: (bars, p) => ({
      ...perSymbol(bars, p, (b) => ({ c: closesOf(b), hi: priorMax(highsOf(b), p.entryLen), lo: priorMin(lowsOf(b), p.exitLen) })),
      filter: prepareFilter(bars, p),
    }),
    decide: (ctx) => {
      const ok = filterOk(ctx);
      return equalWeight(ctx, (s, i) => {
        const x = ctx.prep[s];
        return ctx.held(s) ? x.c[i] >= x.lo[i] : ok && x.c[i] > x.hi[i];
      });
    },
  }),
  defineV7Strategy({
    id: 'rsi_reversion',
    name: 'Mean reversion: RSI oversold',
    family: 'Mean reversion',
    description: 'Buys a coin when its RSI drops below the lower level and sells when it rises above the upper level.',
    params: {
      symbols: { label: 'Coins', type: 'symbols', default: ['BTCUSDT', 'ETHUSDT'] },
      len: { label: 'RSI length (bars)', type: 'int', default: 14, min: 2, max: 50, step: 2 },
      lower: { label: 'Buy below', type: 'number', default: 30, min: 5, max: 50, step: 5 },
      upper: { label: 'Sell above', type: 'number', default: 55, min: 40, max: 95, step: 5 },
      ...FILTER_PARAMS,
    },
    extraSymbols: (p) => (p.useFilter ? p.filterSymbol : []),
    prepare: (bars, p) => ({ ...perSymbol(bars, p, (b) => ({ r: rsi(closesOf(b), p.len) })), filter: prepareFilter(bars, p) }),
    decide: (ctx) => {
      const ok = filterOk(ctx);
      return equalWeight(ctx, (s, i) => {
        const r = ctx.prep[s].r[i];
        return ctx.held(s) ? !(r > ctx.params.upper) : ok && r < ctx.params.lower;
      });
    },
  }),
  defineV7Strategy({
    id: 'bollinger_reversion',
    name: 'Mean reversion: below the lower band',
    family: 'Mean reversion',
    description: 'Buys when the close falls below the lower Bollinger band, sells when it gets back to the middle band.',
    params: {
      symbols: { label: 'Coins', type: 'symbols', default: ['BTCUSDT', 'ETHUSDT'] },
      len: { label: 'Band length (bars)', type: 'int', default: 20, min: 5, max: 100, step: 5 },
      width: { label: 'Band width (std devs)', type: 'number', default: 2, min: 0.5, max: 4, step: 0.5 },
    },
    prepare: (bars, p) => perSymbol(bars, p, (b) => { const c = closesOf(b); return { c, mid: sma(c, p.len), sd: rollingStd(c, p.len) }; }),
    decide: (ctx) => equalWeight(ctx, (s, i) => {
      const x = ctx.prep[s];
      return ctx.held(s) ? x.c[i] < x.mid[i] : x.c[i] < x.mid[i] - ctx.params.width * x.sd[i];
    }),
  }),
  defineV7Strategy({
    id: 'momentum_rotation',
    name: 'Momentum rotation: hold the strongest',
    family: 'Cross-sectional momentum',
    description: 'Every N bars, ranks the coins by their return over the lookback and holds the top K in equal weight (only those with a positive return).',
    slowAllocator: true,
    params: {
      symbols: { label: 'Coins', type: 'symbols', default: DEFAULT_SYMBOLS },
      lookback: { label: 'Lookback (bars)', type: 'int', default: 30, min: 3, max: 365, step: 5 },
      top: { label: 'Coins held', type: 'int', default: 3, min: 1, max: 10, step: 1 },
      every: { label: 'Rebalance every (bars)', type: 'int', default: 7, min: 1, max: 90, step: 1 },
      ...FILTER_PARAMS,
    },
    extraSymbols: (p) => (p.useFilter ? p.filterSymbol : []),
    prepare: (bars, p) => ({ ...perSymbol(bars, p, (b) => ({ m: roc(closesOf(b), p.lookback) })), filter: prepareFilter(bars, p) }),
    decide: (ctx) => {
      if (!every(ctx, ctx.params.every)) return null;
      const targets = Object.fromEntries(ctx.params.symbols.map((s) => [s, 0]));
      if (!filterOk(ctx)) return targets;
      const ranked = ctx.params.symbols
        .map((s) => ({ s, m: ctx.idx(s) >= 0 ? ctx.prep[s]?.m[ctx.idx(s)] : NaN }))
        .filter((x) => x.m > 0)
        .sort((a, b) => b.m - a.m)
        .slice(0, ctx.params.top);
      for (const { s } of ranked) targets[s] = 1 / ctx.params.top;
      return targets;
    },
  }),
  defineV7Strategy({
    id: 'low_vol_rotation',
    name: 'Low volatility: hold the calmest',
    family: 'Low volatility',
    description: 'Every N bars, holds the K coins with the lowest recent volatility in equal weight.',
    slowAllocator: true,
    params: {
      symbols: { label: 'Coins', type: 'symbols', default: DEFAULT_SYMBOLS },
      len: { label: 'Volatility length (bars)', type: 'int', default: 30, min: 5, max: 200, step: 5 },
      top: { label: 'Coins held', type: 'int', default: 3, min: 1, max: 10, step: 1 },
      every: { label: 'Rebalance every (bars)', type: 'int', default: 7, min: 1, max: 90, step: 1 },
    },
    prepare: (bars, p, ctx) => perSymbol(bars, p, (b) => ({ v: realisedVol(closesOf(b), p.len, ctx.periodsPerYear) })),
    decide: (ctx) => {
      if (!every(ctx, ctx.params.every)) return null;
      const targets = Object.fromEntries(ctx.params.symbols.map((s) => [s, 0]));
      ctx.params.symbols
        .map((s) => ({ s, v: ctx.idx(s) >= 0 ? ctx.prep[s]?.v[ctx.idx(s)] : NaN }))
        .filter((x) => x.v > 0)
        .sort((a, b) => a.v - b.v)
        .slice(0, ctx.params.top)
        .forEach(({ s }) => { targets[s] = 1 / ctx.params.top; });
      return targets;
    },
  }),
  defineV7Strategy({
    id: 'vol_target_basket',
    name: 'Volatility-targeted basket',
    family: 'Exposure',
    description: 'Holds every coin weighted by 1/volatility, scaled down so the basket aims at a yearly volatility target (assumes the coins move together, so it errs on the safe side). Rebalanced every N bars. Like the Lab exposure account.',
    slowAllocator: true,
    params: {
      symbols: { label: 'Coins', type: 'symbols', default: DEFAULT_SYMBOLS.slice(0, 7) },
      len: { label: 'Volatility length (bars)', type: 'int', default: 60, min: 10, max: 200, step: 10 },
      target: { label: 'Yearly volatility target', type: 'number', default: 0.2, min: 0.05, max: 1.5, step: 0.05 },
      every: { label: 'Rebalance every (bars)', type: 'int', default: 7, min: 1, max: 90, step: 1 },
    },
    prepare: (bars, p, ctx) => perSymbol(bars, p, (b) => ({ v: realisedVol(closesOf(b), p.len, ctx.periodsPerYear) })),
    decide: (ctx) => {
      if (!every(ctx, ctx.params.every)) return null;
      const vols = ctx.params.symbols.map((s) => [s, ctx.idx(s) >= 0 ? ctx.prep[s]?.v[ctx.idx(s)] : NaN]).filter(([, v]) => v > 0);
      const targets = Object.fromEntries(ctx.params.symbols.map((s) => [s, 0]));
      if (!vols.length) return targets;
      const inv = vols.map(([, v]) => 1 / v);
      const sum = inv.reduce((a, x) => a + x, 0);
      const w = inv.map((x) => x / sum);
      const basketVol = w.reduce((a, x, k) => a + x * vols[k][1], 0);
      const scale = Math.min(1, ctx.params.target / basketVol);
      vols.forEach(([s], k) => { targets[s] = w[k] * scale; });
      return targets;
    },
  }),
  defineV7Strategy({
    id: 'macd_trend',
    name: 'Trend: MACD momentum',
    family: 'Trend',
    description: 'Holds a coin while its MACD line (fast EMA minus slow EMA) is above its signal line, i.e. while momentum is turning up. Optionally only when MACD is also above zero.',
    params: {
      symbols: { label: 'Coins', type: 'symbols', default: ['BTCUSDT', 'ETHUSDT'] },
      fast: { label: 'Fast EMA (bars)', type: 'int', default: 12, min: 2, max: 100, step: 2 },
      slow: { label: 'Slow EMA (bars)', type: 'int', default: 26, min: 5, max: 200, step: 2 },
      signal: { label: 'Signal EMA (bars)', type: 'int', default: 9, min: 2, max: 50, step: 1 },
      aboveZero: { label: 'Only when MACD is above zero', type: 'bool', default: false },
    },
    prepare: (bars, p) => perSymbol(bars, p, (b) => {
      const c = closesOf(b);
      const f = ema(c, p.fast), sl = ema(c, p.slow);
      const m = Float64Array.from(c, (_, i) => f[i] - sl[i]);
      return { m, sig: emaFinite(m, p.signal) };
    }),
    decide: (ctx) => equalWeight(ctx, (s, i) => {
      const x = ctx.prep[s];
      return ctx.params.fast < ctx.params.slow && x.m[i] > x.sig[i] && (!ctx.params.aboveZero || x.m[i] > 0);
    }),
  }),
  defineV7Strategy({
    id: 'ema_cross',
    name: 'Trend: EMA crossover with a buffer',
    family: 'Trend',
    description: 'Buys when the fast EMA rises a buffer above the slow EMA and sells only when it falls the same buffer below, so small wiggles around the crossing do not trade.',
    params: {
      symbols: { label: 'Coins', type: 'symbols', default: ['BTCUSDT', 'ETHUSDT'] },
      fast: { label: 'Fast EMA (bars)', type: 'int', default: 9, min: 2, max: 100, step: 1 },
      slow: { label: 'Slow EMA (bars)', type: 'int', default: 21, min: 5, max: 300, step: 2 },
      buffer: { label: 'Buffer (%)', type: 'number', default: 0.5, min: 0, max: 10, step: 0.25 },
    },
    prepare: (bars, p) => perSymbol(bars, p, (b) => { const c = closesOf(b); return { f: ema(c, p.fast), s: ema(c, p.slow) }; }),
    decide: (ctx) => equalWeight(ctx, (s, i) => {
      const x = ctx.prep[s];
      const band = ctx.params.buffer / 100;
      if (!(ctx.params.fast < ctx.params.slow)) return false;
      return ctx.held(s) ? x.f[i] >= x.s[i] * (1 - band) : x.f[i] > x.s[i] * (1 + band);
    }),
  }),
  defineV7Strategy({
    id: 'atr_breakout',
    name: 'Breakout with a volatility stop',
    family: 'Breakout',
    description: 'Buys when the close breaks above the highest high of the last N bars. Sells when the close falls a multiple of the ATR (average true range) below the highest high of the last M bars, so the stop is wider in wild markets and tighter in calm ones.',
    params: {
      symbols: { label: 'Coins', type: 'symbols', default: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'] },
      entryLen: { label: 'Breakout length (bars)', type: 'int', default: 30, min: 5, max: 300, step: 5 },
      trailLen: { label: 'Stop: highest high of (bars)', type: 'int', default: 22, min: 3, max: 200, step: 1 },
      atrLen: { label: 'ATR length (bars)', type: 'int', default: 14, min: 2, max: 100, step: 1 },
      mult: { label: 'Stop distance (x ATR)', type: 'number', default: 3, min: 0.5, max: 10, step: 0.5 },
      ...FILTER_PARAMS,
    },
    extraSymbols: (p) => (p.useFilter ? p.filterSymbol : []),
    prepare: (bars, p) => ({
      ...perSymbol(bars, p, (b) => {
        const c = closesOf(b), h = highsOf(b), l = lowsOf(b);
        const hh = priorMax(h, Math.max(1, p.trailLen - 1));
        return { c, h, hi: priorMax(h, p.entryLen), hh, a: atr(h, l, c, p.atrLen) };
      }),
      filter: prepareFilter(bars, p),
    }),
    decide: (ctx) => {
      const ok = filterOk(ctx);
      return equalWeight(ctx, (s, i) => {
        const x = ctx.prep[s];
        if (ctx.held(s)) {
          const top = Math.max(x.hh[i], x.h[i]); // highest high of the last trailLen bars, this one included
          return !(x.c[i] < top - ctx.params.mult * x.a[i]);
        }
        return ok && x.c[i] > x.hi[i] && x.a[i] > 0;
      });
    },
  }),
  defineV7Strategy({
    id: 'dca_dip',
    name: 'Accumulate: regular buys, extra after dips',
    family: 'Accumulation',
    description: 'Every N bars buys a fixed slice of the account per coin, and buys an extra slice when a coin has fallen a set amount from its recent high. Never sells on its own (use take-profit or the drawdown floor in the risk settings for that); stops buying once fully invested.',
    slowAllocator: true,
    params: {
      symbols: { label: 'Coins', type: 'symbols', default: ['BTCUSDT', 'ETHUSDT'] },
      every: { label: 'Buy every (bars)', type: 'int', default: 7, min: 1, max: 365, step: 1 },
      slice: { label: 'Regular buy (% of account per coin)', type: 'number', default: 5, min: 0.5, max: 50, step: 0.5 },
      dipPct: { label: 'Dip: fallen from the recent high by (%)', type: 'number', default: 10, min: 1, max: 80, step: 1 },
      dipLen: { label: 'Recent high over (bars)', type: 'int', default: 30, min: 3, max: 365, step: 1 },
      dipSlice: { label: 'Extra buy on a dip (% of account per coin)', type: 'number', default: 5, min: 0, max: 50, step: 0.5 },
    },
    prepare: (bars, p) => perSymbol(bars, p, (b) => ({ c: closesOf(b), hi: priorMax(highsOf(b), p.dipLen) })),
    decide: (ctx) => {
      const p = ctx.params;
      const n = p.symbols.length;
      const regular = every(ctx, p.every);
      const targets = {};
      let any = false;
      for (const s of p.symbols) {
        const i = ctx.idx(s);
        const x = ctx.prep[s];
        const w = ctx.weight(s);
        if (i < 0 || !x) { targets[s] = w; continue; }
        // A dip buy happens on the bar a coin first closes below the dip line, not on every bar under it.
        const dip = p.dipSlice > 0 && x.c[i] <= x.hi[i] * (1 - p.dipPct / 100) && !(i > 0 && x.c[i - 1] <= x.hi[i - 1] * (1 - p.dipPct / 100));
        const add = (regular ? p.slice : 0) + (dip ? p.dipSlice : 0);
        if (add > 0) any = true;
        // Only ever buys: a coin that has grown past its share is left alone, never trimmed.
        targets[s] = add > 0 ? Math.max(w, Math.min(1 / n, w + add / 100)) : w;
      }
      return any ? targets : null;
    },
  }),
  defineV7Strategy({
    id: 'grid_range',
    name: 'Grid: buy lower, sell higher in steps',
    family: 'Range',
    description: 'Sets a band around each coin\'s moving average and splits it into steps. Each step the price falls inside the band buys one more slice; each step it rises sells one. Fully invested at the bottom of the band, in cash at the top. Suits sideways markets; in a strong fall it ends up fully invested.',
    params: {
      symbols: { label: 'Coins', type: 'symbols', default: ['BTCUSDT', 'ETHUSDT'] },
      len: { label: 'Centre: average of (bars)', type: 'int', default: 50, min: 5, max: 400, step: 5 },
      width: { label: 'Band: above and below the centre (%)', type: 'number', default: 8, min: 1, max: 50, step: 1 },
      levels: { label: 'Steps', type: 'int', default: 5, min: 2, max: 20, step: 1 },
    },
    prepare: (bars, p) => perSymbol(bars, p, (b) => { const c = closesOf(b); return { c, ma: sma(c, p.len) }; }),
    decide: (ctx) => {
      const p = ctx.params;
      const n = p.symbols.length;
      const targets = {};
      for (const s of p.symbols) {
        const i = ctx.idx(s);
        const x = ctx.prep[s];
        if (i < 0 || !x || !(x.ma[i] > 0)) { targets[s] = 0; continue; }
        const top = x.ma[i] * (1 + p.width / 100), bottom = x.ma[i] * (1 - p.width / 100);
        const frac = Math.min(1, Math.max(0, (top - x.c[i]) / (top - bottom)));
        targets[s] = (Math.floor(frac * p.levels + 1e-9) / p.levels) / n;
      }
      return targets;
    },
  }),
  defineV7Strategy({
    id: 'rsi_momentum',
    name: 'Momentum: RSI strength',
    family: 'Momentum',
    description: 'The opposite of RSI mean reversion: buys a coin when its RSI rises above the upper level (strength) and sells when it falls below the lower level.',
    params: {
      symbols: { label: 'Coins', type: 'symbols', default: ['BTCUSDT', 'ETHUSDT'] },
      len: { label: 'RSI length (bars)', type: 'int', default: 14, min: 2, max: 50, step: 2 },
      upper: { label: 'Buy above', type: 'number', default: 60, min: 50, max: 95, step: 5 },
      lower: { label: 'Sell below', type: 'number', default: 45, min: 5, max: 60, step: 5 },
      ...FILTER_PARAMS,
    },
    extraSymbols: (p) => (p.useFilter ? p.filterSymbol : []),
    prepare: (bars, p) => ({ ...perSymbol(bars, p, (b) => ({ r: rsi(closesOf(b), p.len) })), filter: prepareFilter(bars, p) }),
    decide: (ctx) => {
      const ok = filterOk(ctx);
      return equalWeight(ctx, (s, i) => {
        const r = ctx.prep[s].r[i];
        return ctx.held(s) ? !(r < ctx.params.lower) : ok && r > ctx.params.upper;
      });
    },
  }),
]);

/** Bars a strategy needs before its first decision: the longest length-type setting, plus a margin. */
export function warmupBars(strategy, params) {
  let n = 0;
  for (const [k, p] of Object.entries(strategy.params)) if (p.type === 'int') n = Math.max(n, params[k] ?? p.default);
  return n + 5;
}

export function getV7Strategy(id) {
  const s = V7_STRATEGIES.find((x) => x.id === id);
  if (!s) throw new Error(`Unknown strategy ${id}`);
  return s;
}

/** What the UI needs to draw a strategy's settings form. */
export function describeStrategies() {
  return V7_STRATEGIES.map((s) => ({
    id: s.id, name: s.name, family: s.family, description: s.description,
    timeframes: s.timeframes, defaultTimeframe: s.defaultTimeframe, params: s.params,
  }));
}
