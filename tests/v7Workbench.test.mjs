/**
 * V7 workbench tests (docs/rebuild/v7-plan.md, phase 1): indicators, settings,
 * backtest timing and costs, stops, the floor, no lookahead in any library strategy,
 * the candle cache, and the workbench actions (trial log, saved runs).
 */
import assert from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configureV7Bars, refreshBars, readCachedBars, TF_MS } from '../shared/trading/v7Bars.js';
import { sma, rsi, priorMax, priorMin, roc, emaFinite, atr, V7_STRATEGIES, getV7Strategy, resolveParams, compositeVoteSeries, COMPOSITE_MEMBERS, COMPOSITE_WARMUP, sessionVwap } from '../shared/trading/v7Strategies.js';
import { compositeComponent } from '../shared/trading/signalEngine.js';
import { validateCustom, compileCustom, saveCustom, readCustom, rulesText } from '../shared/trading/v7Custom.js';
import { runBacktest, resolveSettings, neighbours, DEFAULT_RISK } from '../shared/trading/v7Backtest.js';
import { handleWorkbench } from '../shared/trading/v7Workbench.js';
import { readTrials } from '../shared/trading/v7Store.js';
import { newDeployment, walkBook, tickDeployment, latestClosedBar, readDeployment, readFills, VENUES } from '../shared/trading/v7Deploy.js';
import { createBinanceClient, floorToStep, stepDecimals, signQuery, runBinanceCheck } from '../shared/trading/v7Binance.js';
import { saveKeys, loadKeys, keyStatus, deleteKeys } from '../shared/trading/v7Keys.js';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

process.env.EXCHANGE_ENCRYPTION_KEY ||= randomBytes(32).toString('hex');

let passed = 0, failed = 0;
const pending = [];
const test = (name, fn) => {
  pending.push((async () => {
    try { await fn(); passed++; console.log(`  PASS  ${name}`); }
    catch (e) { failed++; console.log(`  FAIL  ${name}\n        ${e.stack.split('\n').slice(0, 3).join('\n        ')}`); }
  }));
};

const H = TF_MS['1h'];
const T0 = Date.UTC(2025, 0, 1);

/** Bars following a list of closes; open = previous close, high/low 1% around. */
function bars(closes, { t0 = T0, ms = H } = {}) {
  return closes.map((c, i) => {
    const o = i ? closes[i - 1] : c;
    return { t: t0 + i * ms, o, h: Math.max(o, c) * 1.01, l: Math.min(o, c) * 0.99, c, v: 1, qv: c };
  });
}
const wave = (n, base = 100, amp = 0.15, period = 40, drift = 0) =>
  Array.from({ length: n }, (_, i) => base * (1 + amp * Math.sin((2 * Math.PI * i) / period) + drift * i));

const NO_COST = { feePct: 0, slipPct: 0 };

// ---------- indicators ----------

test('sma: average of the last n, NaN before', () => {
  const v = sma([1, 2, 3, 4, 5], 3);
  assert.ok(Number.isNaN(v[1]));
  assert.deepStrictEqual([v[2], v[3], v[4]], [2, 3, 4]);
});

test('rsi: 100 on a straight rise, 0 on a straight fall', () => {
  assert.strictEqual(rsi([1, 2, 3, 4, 5, 6], 3)[5], 100);
  assert.strictEqual(rsi([6, 5, 4, 3, 2, 1], 3)[5], 0);
});

test('priorMax / priorMin exclude the current bar', () => {
  assert.strictEqual(priorMax([1, 5, 2, 9], 2)[3], 5);
  assert.strictEqual(priorMin([4, 1, 3, 0], 2)[3], 1);
  assert.ok(Math.abs(roc([100, 110, 121], 2)[2] - 0.21) < 1e-12);
});

// ---------- settings ----------

test('resolveParams: defaults, clamping, and coin names', () => {
  const s = getV7Strategy('sma_trend');
  assert.deepStrictEqual(resolveParams(s, {}), { symbols: ['BTCUSDT', 'ETHUSDT'], len: 100 });
  const p = resolveParams(s, { symbols: 'btc, sol  doge', len: 9999 });
  assert.deepStrictEqual(p.symbols, ['BTCUSDT', 'SOLUSDT', 'DOGEUSDT']);
  assert.strictEqual(p.len, 400);
  assert.throws(() => resolveParams(s, { symbols: '' }), /at least one coin/);
  assert.throws(() => resolveParams(s, { len: 'abc' }), /not a number/);
});

test('resolveSettings: clamps costs and risk, fills defaults', () => {
  const { costs, risk } = resolveSettings({ costs: { feePct: 5 }, risk: { stopLossPct: -1, maxPositionPct: 0 } });
  assert.strictEqual(costs.feePct, 0.01);
  assert.strictEqual(costs.slipPct, 0.0005);
  assert.strictEqual(risk.stopLossPct, 0);
  assert.strictEqual(risk.maxPositionPct, 0.01);
});

test('every library strategy has valid settings and runs on its timeframes', () => {
  assert.ok(V7_STRATEGIES.length >= 9);
  for (const s of V7_STRATEGIES) {
    const p = resolveParams(s, {});
    assert.ok(p.symbols.length > 0, s.id);
    for (const tf of s.timeframes) assert.ok(TF_MS[tf], `${s.id} ${tf}`);
  }
});

// ---------- backtest timing and accounting ----------

test('buy and hold: decided at the first close, filled at the next open', () => {
  const closes = [100, 110, 121, 133.1];
  const r = runBacktest({ strategy: getV7Strategy('buy_hold'), params: { symbols: ['BTCUSDT'] }, bars: new Map([['BTCUSDT', bars(closes)]]), tf: '1h', costs: NO_COST });
  assert.strictEqual(r.fills.length, 1);
  assert.strictEqual(r.fills[0].t, T0 + H);
  assert.strictEqual(r.fills[0].price, 100); // bar 1 opens at bar 0's close
  assert.ok(Math.abs(r.summary.finalEquity - 13310) < 1e-6);
  assert.strictEqual(r.summary.openPositions, 1);
});

test('fees and slippage are charged on both sides, and double costs cost more', () => {
  const b = new Map([['BTCUSDT', bars(wave(300))]]);
  const args = { strategy: getV7Strategy('sma_trend'), params: { symbols: ['BTCUSDT'], len: 10 }, bars: b, tf: '1h' };
  const free = runBacktest({ ...args, costs: NO_COST }).summary;
  const one = runBacktest({ ...args, costs: { feePct: 0.001, slipPct: 0.0005 } }).summary;
  const two = runBacktest({ ...args, costs: { feePct: 0.001, slipPct: 0.0005 }, costMultiplier: 2 }).summary;
  assert.ok(free.closedTrades > 3);
  assert.ok(one.finalEquity < free.finalEquity && two.finalEquity < one.finalEquity);
  assert.ok(one.feesPaid > 0 && Math.abs(two.feesPaid / one.feesPaid - 2) < 0.2);
});

test('buys never spend more cash than there is', () => {
  const b = new Map(['AAUSDT', 'BBUSDT', 'CCUSDT'].map((s, k) => [s, bars(wave(200, 100, 0.2, 30 + k * 7))]));
  const r = runBacktest({ strategy: getV7Strategy('momentum_rotation'), params: resolveParams(getV7Strategy('momentum_rotation'), { symbols: 'AA,BB,CC', lookback: 5, top: 3, every: 1 }), bars: b, tf: '1h' });
  for (const p of r.curve) assert.ok(p.equity > 0);
  assert.ok(r.fills.length > 10);
});

test('stop-loss fills at the stop level, or at the open on a gap, then waits for the signal to reset', () => {
  const closes = [100, 100, 100, 100, 100, 96, 80, 80, 80];
  const b = bars(closes);
  b[6].o = 85; b[6].l = 79; // gap below the 10% stop at 90
  const strat = getV7Strategy('buy_hold');
  const r = runBacktest({ strategy: strat, params: { symbols: ['BTCUSDT'] }, bars: new Map([['BTCUSDT', b]]), tf: '1h', costs: NO_COST, risk: { ...DEFAULT_RISK, stopLossPct: 0.10 } });
  const stop = r.fills.find((f) => f.reason === 'stop-loss');
  assert.ok(stop, 'stopped');
  assert.strictEqual(stop.price, 85);
  assert.strictEqual(r.fills.filter((f) => f.side === 'buy').length, 1);

  const r2 = runBacktest({ strategy: strat, params: { symbols: ['BTCUSDT'] }, bars: new Map([['BTCUSDT', bars([100, 100, 100, 95, 88, 88])]]), tf: '1h', costs: NO_COST, risk: { ...DEFAULT_RISK, stopLossPct: 0.10 } });
  assert.strictEqual(r2.fills.find((f) => f.reason === 'stop-loss').price, 90);
});

test('a stopped coin is not re-bought while the signal stays on', () => {
  // Trend stays up (close above a 3-bar average) through a dip that trips a 2% stop.
  const closes = [100, 101, 102, 103, 104, 105, 106, 106.5, 107, 108, 109, 110];
  const b = bars(closes);
  b[7].l = 99; // dips through the stop inside the bar, closes higher
  const r = runBacktest({ strategy: getV7Strategy('sma_trend'), params: { symbols: ['BTCUSDT'], len: 3 }, bars: new Map([['BTCUSDT', b]]), tf: '1h', costs: NO_COST, risk: { ...DEFAULT_RISK, stopLossPct: 0.02 } });
  const stopAt = r.fills.findIndex((f) => f.reason === 'stop-loss');
  assert.ok(stopAt >= 0, 'stopped');
  assert.strictEqual(r.fills.slice(stopAt + 1).filter((f) => f.side === 'buy').length, 0);
});

test('drawdown floor sells everything at the next open and stops trading', () => {
  const closes = [100, 100, 100, 90, 75, 70, 120, 150];
  const r = runBacktest({ strategy: getV7Strategy('buy_hold'), params: { symbols: ['BTCUSDT'] }, bars: new Map([['BTCUSDT', bars(closes)]]), tf: '1h', costs: NO_COST, risk: { ...DEFAULT_RISK, floorPct: 0.2 } });
  assert.ok(r.stoppedAt);
  const sell = r.fills.find((f) => f.reason === 'drawdown floor');
  assert.ok(sell && sell.t > r.stoppedAt);
  assert.strictEqual(r.summary.openPositions, 0);
  assert.ok(r.summary.finalEquity < 8000);
});

test('max position caps a single coin', () => {
  const r = runBacktest({ strategy: getV7Strategy('buy_hold'), params: { symbols: ['BTCUSDT'] }, bars: new Map([['BTCUSDT', bars([100, 100, 100, 100])]]), tf: '1h', costs: NO_COST, risk: { ...DEFAULT_RISK, maxPositionPct: 0.25 } });
  assert.ok(Math.abs(r.fills[0].qty * r.fills[0].price - 2500) < 1e-6);
});

test('no lookahead: every library strategy decides the same on truncated data', () => {
  const syms = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT'];
  const full = new Map(syms.map((s, k) => [s, bars(wave(500, 100 + k * 10, 0.2 + k * 0.03, 37 + k * 11, (k - 1) * 0.0005))]));
  for (const strat of V7_STRATEGIES) {
    const base = resolveParams(strat, { symbols: syms });
    const params = { ...base, ...(base.every ? { every: 3 } : {}) };
    const run = (b) => runBacktest({ strategy: strat, params, bars: b, tf: '1h' });
    const a = run(full);
    for (const cut of [250, 400]) {
      const tEnd = T0 + cut * H;
      const trunc = new Map([...full].map(([s, arr]) => [s, arr.filter((x) => x.t <= tEnd)]));
      const b = run(trunc);
      const before = (fills) => JSON.stringify(fills.filter((f) => f.t <= tEnd).map((f) => [f.t, f.symbol, f.side, f.qty.toFixed(9)]));
      assert.strictEqual(before(b.fills), before(a.fills), `${strat.id} differs before bar ${cut}`);
    }
  }
});

test('neighbours: one step either side, inside the limits', () => {
  const s = getV7Strategy('sma_trend');
  const n = neighbours(s, resolveParams(s, { len: 5 }));
  assert.deepStrictEqual(n.map((x) => x.len), [15]);
});

// ---------- candle cache and workbench actions (fake exchange) ----------

function fakeBinance(closes, { t0, ms }) {
  // Same candles as bars(): open = previous close, high/low 1% around.
  const rows = bars(closes, { t0, ms }).map((b) => [b.t, String(b.o), String(b.h), String(b.l), String(b.c), '1', 0, String(b.c)]);
  let calls = 0;
  const fn = async (url) => {
    calls++;
    const u = new URL(url);
    const start = Number(u.searchParams.get('startTime'));
    const page = rows.filter((r) => r[0] >= start).slice(0, Number(u.searchParams.get('limit')));
    return { ok: true, json: async () => page };
  };
  return { fn, calls: () => calls };
}

test('refreshBars caches closed bars and only fetches what is new', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'v7bars-'));
  try {
    configureV7Bars({ dir });
    const ms = TF_MS['1d'];
    const t0 = Date.UTC(2024, 0, 1);
    const fake = fakeBinance(wave(1500), { t0, ms });
    const now = t0 + 1200 * ms + ms / 2; // inside bar 1200, which is not closed
    const r = await refreshBars('BTCUSDT', '1d', { now, historyDays: 2000, fetchFn: fake.fn });
    assert.strictEqual(r.error, null);
    assert.strictEqual(r.bars.length, 1200);
    assert.strictEqual(readCachedBars('BTCUSDT', '1d').length, 1200);
    const r2 = await refreshBars('BTCUSDT', '1d', { now: now + 3 * ms, historyDays: 2000, fetchFn: fake.fn });
    assert.strictEqual(r2.fetched, 3);
    assert.strictEqual(r2.bars.length, 1203);
    // Asking for more history than the venue has fetches nothing old a second time.
    const r3 = await refreshBars('BTCUSDT', '1d', { now: now + 3 * ms, historyDays: 3000, fetchFn: fake.fn });
    assert.strictEqual(r3.fetched, 0);
    const calls = fake.calls();
    await refreshBars('BTCUSDT', '1d', { now: now + 3 * ms, historyDays: 3000, fetchFn: fake.fn });
    assert.strictEqual(fake.calls() - calls, 1); // only the "anything new?" call
  } finally {
    configureV7Bars({});
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench: backtest logs a trial, saves a run with a scorecard; deleting a run keeps the trial', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'v7wb-'));
  try {
    configureV7Bars({ dir });
    const ms = TF_MS['1d'];
    const t0 = Date.UTC(2024, 0, 1);
    const fake = fakeBinance(wave(700, 100, 0.2, 60, 0.001), { t0, ms });
    const now = t0 + 700 * ms;
    const list = await handleWorkbench({ action: 'strategies' });
    assert.strictEqual(list.trialCount, 524);
    const { run } = await handleWorkbench({ action: 'backtest', strategyId: 'sma_trend', tf: '1d', params: { symbols: 'BTC', len: 20 }, from: t0 + 100 * ms }, { now, fetchFn: fake.fn });
    assert.ok(run.id && run.summary.bars > 500);
    assert.strictEqual(run.scorecard.informationOnly, true);
    assert.deepStrictEqual(run.scorecard.checks.map((c) => c.id), ['D1', 'D2', 'D3', 'D4', 'D5', 'D6', 'D7', 'D8']);
    assert.strictEqual(readTrials().length, 1);
    assert.strictEqual((await handleWorkbench({ action: 'runs' })).runs.length, 1);
    await handleWorkbench({ action: 'deleteRun', id: run.id });
    assert.strictEqual((await handleWorkbench({ action: 'runs' })).runs.length, 0);
    assert.strictEqual((await handleWorkbench({ action: 'strategies' })).trialCount, 525);
    await assert.rejects(handleWorkbench({ action: 'backtest', strategyId: 'nope' }), /Unknown strategy/);
  } finally {
    configureV7Bars({});
    rmSync(dir, { recursive: true, force: true });
  }
});


// ---------- paper deployments (stage 2) ----------

/** A fake market hub: one price per symbol, a deep book 0.1% either side. */
function fakeHub(prices) {
  const calls = { book: 0, ticker: 0 };
  return {
    calls,
    async ticker(s) { calls.ticker++; if (!(prices[s] > 0)) throw new Error('no price'); return { price: prices[s] }; },
    async book(s) { calls.book++; const p = prices[s]; if (!(p > 0)) throw new Error('no book'); return { bids: [[p * 0.999, 1e9]], asks: [[p * 1.001, 1e9]] }; },
  };
}

async function inTemp(fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'v7dep-'));
  try { configureV7Bars({ dir }); await fn(dir); } finally { configureV7Bars({}); rmSync(dir, { recursive: true, force: true }); }
}

test('newDeployment: paper only, known exchange, sane capital, venue fee by default', () => {
  assert.throws(() => newDeployment({ strategyId: 'sma_trend', venue: 'binance', capital: 500, mode: 'live' }), /stage 5/);
  assert.throws(() => newDeployment({ strategyId: 'sma_trend', venue: 'nowhere', capital: 500 }), /Unknown exchange/);
  assert.throws(() => newDeployment({ strategyId: 'sma_trend', venue: 'binance', capital: 1 }), /Capital/);
  const d = newDeployment({ strategyId: 'sma_trend', venue: 'kraken', capital: 300, tf: '1h' });
  assert.strictEqual(d.feePct, VENUES.kraken.takerFeePct);
  assert.strictEqual(d.mode, 'paper');
  assert.strictEqual(d.cash, 300);
});

test('walkBook: fills by quantity or by notional across levels', () => {
  const asks = [[100, 1], [101, 2]];
  const byQty = walkBook(asks, { qty: 2 });
  assert.strictEqual(byQty.qty, 2);
  assert.strictEqual(byQty.notional, 201);
  const byCash = walkBook(asks, { notional: 150 });
  assert.ok(Math.abs(byCash.notional - 150) < 1e-9 && byCash.complete);
  assert.strictEqual(walkBook(asks, { qty: 10 }).complete, false);
});

test('deployment tick: decides once per closed bar, fills at the venue book with its fee', () => inTemp(async () => {
  const ms = TF_MS['1h'];
  const t0 = Date.UTC(2025, 5, 1);
  const closes = Array.from({ length: 400 }, (_, i) => 100 + i * 0.1); // steady rise: trend is on
  const fake = fakeBinance(closes, { t0, ms });
  const now = t0 + 400 * ms + 60_000; // a minute after bar 399 closed
  const prices = { BTCUSDT: closes.at(-1) };
  const hub = fakeHub(prices);
  const d = newDeployment({ strategyId: 'sma_trend', params: { symbols: 'BTC', len: 20 }, tf: '1h', venue: 'bybit', capital: 500, now });
  await tickDeployment(d, { hub, now, fetchFn: fake.fn });
  assert.strictEqual(d.lastError, null);
  assert.strictEqual(d.lastDecisionBar, latestClosedBar('1h', now));
  assert.strictEqual(d.recentFills.length, 1);
  const f = d.recentFills[0];
  assert.strictEqual(f.side, 'buy');
  assert.strictEqual(f.venue, 'bybit');
  assert.ok(Math.abs(f.price - prices.BTCUSDT * 1.001) < 1e-9);
  assert.ok(Math.abs(f.fee - f.notional * 0.001) < 1e-9);
  assert.ok(d.cash >= 0 && d.cash < 1, `cash ${d.cash}, fills ${JSON.stringify(d.recentFills)}`);
  // Same bar again: no new decision, no new fill.
  await tickDeployment(d, { hub, now: now + 30_000, fetchFn: fake.fn });
  assert.strictEqual(d.recentFills.length, 1);
  assert.strictEqual(d.decisions, 1);
}));

test('deployment tick: stop-loss sells at the book and blocks re-entry; the floor stops it for good', () => inTemp(async () => {
  const ms = TF_MS['1h'];
  const t0 = Date.UTC(2025, 5, 1);
  const closes = Array.from({ length: 400 }, (_, i) => 100 + i * 0.1);
  const fake = fakeBinance(closes, { t0, ms });
  const now = t0 + 400 * ms + 60_000;
  const prices = { BTCUSDT: closes.at(-1) };
  const hub = fakeHub(prices);
  const d = newDeployment({ strategyId: 'sma_trend', params: { symbols: 'BTC', len: 20 }, tf: '1h', venue: 'binance', capital: 500, risk: { stopLossPct: 0.05 }, now });
  await tickDeployment(d, { hub, now, fetchFn: fake.fn });
  assert.ok(d.positions.BTCUSDT);
  prices.BTCUSDT *= 0.9;
  await tickDeployment(d, { hub, now: now + 60_000, fetchFn: fake.fn });
  const stop = d.recentFills.find((x) => x.reason === 'stop-loss');
  assert.ok(stop, 'stopped out');
  assert.ok(!d.positions.BTCUSDT);
  assert.deepStrictEqual(d.blocked, ['BTCUSDT']);

  const e = newDeployment({ strategyId: 'buy_hold', params: { symbols: 'BTC' }, tf: '1h', venue: 'binance', capital: 500, risk: { floorPct: 0.2 }, now });
  prices.BTCUSDT = closes.at(-1);
  await tickDeployment(e, { hub, now, fetchFn: fake.fn });
  assert.ok(e.positions.BTCUSDT);
  prices.BTCUSDT *= 0.7;
  await tickDeployment(e, { hub, now: now + 60_000, fetchFn: fake.fn });
  assert.strictEqual(e.status, 'stopped');
  assert.match(e.stopReason, /Drawdown floor/);
  assert.strictEqual(Object.keys(e.positions).length, 0);
}));

test('deployment decisions match the backtest bar for bar', () => inTemp(async () => {
  const ms = TF_MS['1h'];
  const t0 = Date.UTC(2025, 5, 1);
  const closes = wave(600, 100, 0.2, 50);
  const fake = fakeBinance(closes, { t0, ms });
  const strat = getV7Strategy('sma_cross');
  const params = resolveParams(strat, { symbols: 'BTC', fast: 5, slow: 20 });
  const startBar = 420;
  const prices = { BTCUSDT: 0 };
  const hub = fakeHub(prices);
  const d = newDeployment({ strategyId: 'sma_cross', params, tf: '1h', venue: 'binance', capital: 1000, feePct: 0, now: t0 });
  const live = [];
  for (let i = startBar; i < 600; i++) {
    prices.BTCUSDT = closes[i];
    const before = d.recentFills.length;
    await tickDeployment(d, { hub, now: t0 + (i + 1) * ms + 30_000, fetchFn: fake.fn });
    for (const f of d.recentFills.slice(before)) live.push(`${i}:${f.side}`);
  }
  // The backtest fills at the next bar's open, so its bar index is one later.
  const bt = runBacktest({ strategy: strat, params, bars: new Map([['BTCUSDT', bars(closes, { t0, ms })]]), tf: '1h', from: t0 + startBar * ms, costs: NO_COST });
  const fromBt = bt.fills.map((f) => `${Math.round((f.t - t0) / ms) - 1}:${f.side}`);
  assert.ok(live.length >= 4, `only ${live.length} live fills`);
  assert.deepStrictEqual(live, fromBt);
}));

test('workbench: deploy from a saved run to several exchanges, pause, stop, delete', () => inTemp(async () => {
  const ms = TF_MS['1d'];
  const t0 = Date.UTC(2024, 0, 1);
  const closes = wave(700, 100, 0.2, 60, 0.001);
  const fake = fakeBinance(closes, { t0, ms });
  const now = t0 + 700 * ms + 60_000;
  const hub = fakeHub({ BTCUSDT: closes.at(-1) });
  const { run } = await handleWorkbench({ action: 'backtest', strategyId: 'buy_hold', tf: '1d', params: { symbols: 'BTC' }, from: t0 + 100 * ms }, { now, fetchFn: fake.fn, hub });
  const { deployments } = await handleWorkbench({ action: 'deploy', runId: run.id, venues: ['binance', 'kraken'], capital: 200 }, { now, hub });
  assert.strictEqual(deployments.length, 2);
  assert.deepStrictEqual(deployments.map((x) => x.venue), ['binance', 'kraken']);
  await assert.rejects(handleWorkbench({ action: 'deploy', strategyId: 'buy_hold', venues: ['binance'], capital: 200, mode: 'live' }, { now, hub }), /stage 5/);
  const tick = await handleWorkbench({ action: 'tick' }, { now, fetchFn: fake.fn, hub });
  assert.strictEqual(tick.ticked.length, 2);
  assert.ok(tick.logLine.includes('2 paper fills'));
  const [a, b] = deployments;
  assert.ok(readDeployment(a.id).positions.BTCUSDT);
  assert.ok(readFills(b.id).length === 1 && readFills(b.id)[0].venue === 'kraken');
  await handleWorkbench({ action: 'pause', id: a.id }, { now, hub });
  assert.strictEqual((await handleWorkbench({ action: 'tick' }, { now: now + ms, fetchFn: fake.fn, hub })).ticked.length, 1);
  await assert.rejects(handleWorkbench({ action: 'deleteDeployment', id: a.id }, { hub }), /Stop a deployment/);
  const stopped = (await handleWorkbench({ action: 'stop', id: a.id }, { now, hub })).deployment;
  assert.strictEqual(stopped.status, 'stopped');
  assert.strictEqual(stopped.positions.length, 0);
  await handleWorkbench({ action: 'deleteDeployment', id: a.id }, { hub });
  assert.strictEqual((await handleWorkbench({ action: 'deployments' }, { hub })).deployments.length, 1);
}));


// ---------- risk settings and kill switch (stage 3) ----------

test('resolveSettings: daily loss and max order are clamped, 0 means off', () => {
  const { risk } = resolveSettings({ risk: { dailyLossPct: 2, maxOrderUsd: -5 } });
  assert.strictEqual(risk.dailyLossPct, 0.9);
  assert.strictEqual(risk.maxOrderUsd, 0);
  assert.strictEqual(resolveSettings({}).risk.dailyLossPct, 0);
});

test('backtest: max order caps each buy', () => {
  const r = runBacktest({ strategy: getV7Strategy('buy_hold'), params: { symbols: ['BTCUSDT'] }, bars: new Map([['BTCUSDT', bars([100, 100, 100, 100])]]), tf: '1h', costs: NO_COST, risk: { ...DEFAULT_RISK, maxOrderUsd: 300 } });
  assert.ok(Math.abs(r.fills[0].qty * r.fills[0].price - 300) < 1e-6);
});

test('backtest: daily loss stop sells at the next open, then no buys until the next UTC day', () => {
  // 1h bars from midnight; the trend stays on, a 12% drop at 05:00 trips a 10% daily stop.
  const closes = Array.from({ length: 48 }, (_, i) => (i >= 5 && i < 8 ? 88 : 100 + i * 0.01));
  const r = runBacktest({ strategy: getV7Strategy('buy_hold'), params: { symbols: ['BTCUSDT'] }, bars: new Map([['BTCUSDT', bars(closes)]]), tf: '1h', costs: NO_COST, risk: { ...DEFAULT_RISK, dailyLossPct: 0.10 } });
  const stop = r.fills.find((f) => f.reason === 'daily loss stop');
  assert.ok(stop, 'stopped for the day');
  assert.strictEqual(stop.t, T0 + 6 * H);
  assert.strictEqual(r.summary.dailyStops, 1);
  // buy_hold only buys on its first bar, so it stays in cash afterwards.
  assert.strictEqual(r.fills.filter((f) => f.side === 'buy').length, 1);

  const r2 = runBacktest({ strategy: getV7Strategy('sma_trend'), params: { symbols: ['BTCUSDT'], len: 3 }, bars: new Map([['BTCUSDT', bars(closes)]]), tf: '1h', costs: NO_COST, risk: { ...DEFAULT_RISK, dailyLossPct: 0.10 } });
  const stopAt = r2.fills.find((f) => f.reason === 'daily loss stop')?.t;
  assert.ok(stopAt);
  const rebuy = r2.fills.find((f) => f.side === 'buy' && f.t > stopAt);
  assert.ok(rebuy, 'buys again later');
  assert.ok(rebuy.t >= T0 + 24 * H, `re-bought at hour ${(rebuy.t - T0) / H}, before the next day`);
});

test('deployment: daily loss stop sells everything and blocks buys until the next UTC day', () => inTemp(async () => {
  const ms = TF_MS['1h'];
  const t0 = Date.UTC(2025, 5, 1);
  const closes = Array.from({ length: 450 }, (_, i) => 100 + i * 0.1);
  const fake = fakeBinance(closes, { t0, ms });
  const day0 = Date.UTC(2025, 5, 17); // bar 384 opens at 00:00 on 17 June
  const at = (h) => day0 + h * ms + 30_000;
  const prices = { BTCUSDT: closes[384] };
  const hub = fakeHub(prices);
  const d = newDeployment({ strategyId: 'sma_trend', params: { symbols: 'BTC', len: 20 }, tf: '1h', venue: 'binance', capital: 500, risk: { dailyLossPct: 0.05 }, now: at(1) });
  await tickDeployment(d, { hub, now: at(1), fetchFn: fake.fn });
  assert.ok(d.positions.BTCUSDT, 'bought');
  prices.BTCUSDT *= 0.92;
  await tickDeployment(d, { hub, now: at(1) + 60_000, fetchFn: fake.fn });
  assert.ok(!d.positions.BTCUSDT, 'sold on the daily stop');
  assert.ok(d.recentFills.some((f) => f.reason === 'daily loss stop'));
  prices.BTCUSDT = closes[390];
  await tickDeployment(d, { hub, now: at(6), fetchFn: fake.fn });
  assert.ok(!d.positions.BTCUSDT, 'no buys later the same day');
  prices.BTCUSDT = closes[409];
  await tickDeployment(d, { hub, now: at(25), fetchFn: fake.fn });
  assert.ok(d.positions.BTCUSDT, 'buys again the next day');
}));

test('kill switch: pauses and can sell everything; nothing ticks, starts or resumes until released', () => inTemp(async () => {
  const ms = TF_MS['1d'];
  const t0 = Date.UTC(2024, 0, 1);
  const closes = wave(400, 100, 0.2, 60, 0.001);
  const fake = fakeBinance(closes, { t0, ms });
  const now = t0 + 400 * ms + 60_000;
  const hub = fakeHub({ BTCUSDT: closes.at(-1) });
  const { deployments: [a] } = await handleWorkbench({ action: 'deploy', strategyId: 'buy_hold', tf: '1d', params: { symbols: 'BTC' }, venues: ['binance'], capital: 200 }, { now, hub });
  await handleWorkbench({ action: 'tick' }, { now, fetchFn: fake.fn, hub });
  assert.ok(readDeployment(a.id).positions.BTCUSDT);
  const { kill } = await handleWorkbench({ action: 'kill', flatten: true, reason: 'test' }, { now, hub });
  assert.strictEqual(kill.active, true);
  const after = readDeployment(a.id);
  assert.strictEqual(after.status, 'paused');
  assert.strictEqual(Object.keys(after.positions).length, 0);
  assert.deepStrictEqual((await handleWorkbench({ action: 'tick' }, { now: now + ms, fetchFn: fake.fn, hub })).ticked, []);
  await assert.rejects(handleWorkbench({ action: 'deploy', strategyId: 'buy_hold', venues: ['okx'], capital: 200 }, { now, hub }), /kill switch is on/);
  await assert.rejects(handleWorkbench({ action: 'resume', id: a.id }, { now, hub }), /kill switch is on/);
  const risk = await handleWorkbench({ action: 'risk' }, { hub });
  assert.strictEqual(risk.kill.active, true);
  assert.strictEqual(risk.realMoneyLocked, true);
  await handleWorkbench({ action: 'release' }, { now, hub });
  assert.strictEqual(readDeployment(a.id).status, 'running');
}));

test('updateRisk: changes a running deployment, notes it, refuses a stopped one', () => inTemp(async () => {
  const hub = fakeHub({ BTCUSDT: 100 });
  const { deployments: [a] } = await handleWorkbench({ action: 'deploy', strategyId: 'buy_hold', tf: '1d', params: { symbols: 'BTC' }, venues: ['binance'], capital: 200 }, { hub });
  const { deployment } = await handleWorkbench({ action: 'updateRisk', id: a.id, risk: { stopLossPct: 0.08, dailyLossPct: 0.03 } }, { hub });
  assert.strictEqual(deployment.risk.stopLossPct, 0.08);
  assert.strictEqual(deployment.risk.dailyLossPct, 0.03);
  assert.match(readDeployment(a.id).notes.at(-1).text, /Risk changed/);
  await handleWorkbench({ action: 'stop', id: a.id }, { hub });
  await assert.rejects(handleWorkbench({ action: 'updateRisk', id: a.id, risk: {} }, { hub }), /stopped/);
}));


// ---------- Binance test exchange (stage 4) ----------

const TEST_KEY = 'testKeyABCDEFGHIJKLMNOP1234';
const TEST_SECRET = 'testSecretQRSTUVWXYZabcdef5678';

/** A fake Binance spot test exchange: checks signatures, fills market orders at the ask/bid, fee 0.1%. */
function fakeTestExchange(prices, { usdt = 10000, fee = 0.001 } = {}) {
  const balances = { USDT: usdt };
  const orders = new Map();
  const trades = [];
  let nextId = 1;
  const state = { balances, orders, trades, posts: 0, dropNext: false };
  const STEP = 1e-5;
  const reply = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
  state.fn = async (url, init = {}) => {
    const u = new URL(url);
    assert.strictEqual(u.host, 'testnet.binance.vision');
    const method = init.method || 'GET';
    const q = Object.fromEntries(u.searchParams);
    if (q.signature) {
      const raw = u.search.slice(1).replace(/&signature=[0-9a-f]+$/, '');
      if (init.headers['X-MBX-APIKEY'] !== TEST_KEY || signQuery(raw, TEST_SECRET) !== q.signature) return reply(401, { code: -1022, msg: 'Signature for this request is not valid.' });
    }
    const p = u.pathname;
    const base = (q.symbol || '').replace('USDT', '');
    if (p === '/api/v3/ping') return reply(200, {});
    if (p === '/api/v3/time') return reply(200, { serverTime: Date.now() });
    if (p === '/api/v3/exchangeInfo') return reply(200, { symbols: [{ symbol: q.symbol, status: 'TRADING', baseAsset: base, quoteAsset: 'USDT', quoteAssetPrecision: 8, filters: [
      { filterType: 'PRICE_FILTER', tickSize: '0.01000000' }, { filterType: 'LOT_SIZE', stepSize: '0.00001000', minQty: '0.00001000', maxQty: '9000' },
      { filterType: 'MARKET_LOT_SIZE', stepSize: '0.00001000', minQty: '0', maxQty: '100' }, { filterType: 'NOTIONAL', minNotional: '5.00000000' }] }] });
    if (p === '/api/v3/ticker/bookTicker') return reply(200, { bidPrice: String(prices[q.symbol] * 0.9995), askPrice: String(prices[q.symbol] * 1.0005) });
    if (p === '/api/v3/account') return reply(200, { canTrade: true, canWithdraw: false, balances: Object.entries(balances).map(([asset, free]) => ({ asset, free: String(free), locked: '0' })) });
    if (p === '/api/v3/order' && method === 'POST') {
      state.posts++;
      const id = nextId++;
      let o;
      if (q.type === 'MARKET') {
        const buy = q.side === 'BUY';
        const px = prices[q.symbol] * (buy ? 1.0005 : 0.9995);
        const qty = buy ? Math.floor(Number(q.quoteOrderQty) / px / STEP + 1e-9) * STEP : Number(q.quantity);
        const quote = qty * px;
        if (buy ? quote > balances.USDT + 1e-9 : qty > (balances[base] || 0) + 1e-12) return reply(400, { code: -2010, msg: 'Account has insufficient balance for requested action.' });
        const commission = buy ? qty * fee : quote * fee;
        if (buy) { balances.USDT -= quote; balances[base] = (balances[base] || 0) + qty - commission; }
        else { balances[base] -= qty; balances.USDT += quote - commission; }
        trades.push({ id: trades.length + 1, orderId: id, price: String(px), qty: String(qty), quoteQty: String(quote), commission: String(commission), commissionAsset: buy ? base : 'USDT', isBuyer: buy, time: Date.now() });
        o = { orderId: id, clientOrderId: q.newClientOrderId, symbol: q.symbol, side: q.side, type: 'MARKET', status: 'FILLED', executedQty: String(qty), cummulativeQuoteQty: String(quote), transactTime: Date.now(),
          fills: [{ price: String(px), qty: String(qty), commission: String(commission), commissionAsset: buy ? base : 'USDT' }] };
      } else {
        o = { orderId: id, clientOrderId: q.newClientOrderId, symbol: q.symbol, side: q.side, type: 'LIMIT', status: 'NEW', executedQty: '0', cummulativeQuoteQty: '0', price: q.price, fills: [] };
      }
      orders.set(o.clientOrderId, o);
      if (state.dropNext) { state.dropNext = false; throw new Error('socket hang up'); }
      return reply(200, o);
    }
    if (p === '/api/v3/order') {
      const o = orders.get(q.origClientOrderId);
      if (!o) return reply(400, { code: -2013, msg: 'Order does not exist.' });
      if (method === 'DELETE') o.status = 'CANCELED';
      const { fills, ...rest } = o;
      return reply(200, rest);
    }
    if (p === '/api/v3/openOrders') return reply(200, [...orders.values()].filter((o) => o.status === 'NEW' && o.symbol === q.symbol));
    if (p === '/api/v3/myTrades') return reply(200, trades.filter((t) => t.orderId === Number(q.orderId)));
    return reply(404, { msg: `no route ${p}` });
  };
  state.client = () => createBinanceClient({ apiKey: TEST_KEY, apiSecret: TEST_SECRET, env: 'testnet', fetchFn: state.fn });
  return state;
}

test('binance helpers: step rounding and the documented signature example', () => {
  assert.strictEqual(stepDecimals('0.00001000'), 5);
  assert.strictEqual(stepDecimals('1.00000000'), 0);
  assert.strictEqual(floorToStep(0.1234569, '0.00001000'), '0.12345');
  assert.strictEqual(floorToStep(3.7, '1.00000000'), '3');
  assert.strictEqual(floorToStep(0.3, '0.10000000'), '0.3');
  assert.strictEqual(
    signQuery('symbol=LTCBTC&side=BUY&type=LIMIT&timeInForce=GTC&quantity=1&price=0.1&recvWindow=5000&timestamp=1499827319559', 'NhqPtmdSJYdKjVHjA7PZj4Mge3R5YNiP1e3UZjInClVN65XAbvqqM6A7H5fATj0j'),
    'c8db56825ae71d6d79447849e617115f4a920fa2acdcab2b053c4b2838bd6b71');
});

test('binance client: test exchange only; an order below the minimum is never sent', async () => {
  assert.throws(() => createBinanceClient({ apiKey: TEST_KEY, apiSecret: TEST_SECRET, env: 'live' }), /stage 5/);
  const ex = fakeTestExchange({ BTCUSDT: 60000 });
  await assert.rejects(ex.client().marketOrder({ symbol: 'BTCUSDT', side: 'buy', quoteOrderQty: 3 }), (e) => e.code === 'TOO_SMALL');
  assert.strictEqual(ex.posts, 0);
  const bad = createBinanceClient({ apiKey: TEST_KEY, apiSecret: 'wrongSecretwrongSecret', env: 'testnet', fetchFn: ex.fn });
  await assert.rejects(bad.balances(), /Signature/);
});

test('keys: encrypted at rest, never returned, test exchange only', () => inTemp(async (dir) => {
  assert.throws(() => saveKeys({ venue: 'binance', env: 'live', apiKey: TEST_KEY, apiSecret: TEST_SECRET }), /stage 5/);
  assert.throws(() => saveKeys({ venue: 'binance', env: 'testnet', apiKey: 'short', apiSecret: TEST_SECRET }), /does not look like/);
  const status = saveKeys({ venue: 'binance', env: 'testnet', apiKey: TEST_KEY, apiSecret: TEST_SECRET });
  assert.deepStrictEqual(Object.keys(status.binance.testnet).sort(), ['hint', 'saved', 'savedAt']);
  assert.strictEqual(status.binance.testnet.hint, '…1234');
  const raw = readFileSync(path.join(dir, 'keys.json'), 'utf8');
  assert.ok(!raw.includes(TEST_KEY) && !raw.includes(TEST_SECRET), 'stored in the clear');
  assert.deepStrictEqual(loadKeys('binance', 'testnet'), { apiKey: TEST_KEY, apiSecret: TEST_SECRET });
  const viaAction = await handleWorkbench({ action: 'keys' });
  assert.ok(!JSON.stringify(viaAction).includes(TEST_SECRET) && !JSON.stringify(viaAction).includes(TEST_KEY));
  deleteKeys({ venue: 'binance', env: 'testnet' });
  assert.strictEqual(keyStatus().binance.testnet.saved, false);
}));

test('binance check: every step of the order path passes on the test exchange', async () => {
  const ex = fakeTestExchange({ BTCUSDT: 60000 });
  const r = await runBinanceCheck(ex.client(), { quoteUsd: 20 });
  assert.ok(r.ok, JSON.stringify(r.steps.filter((x) => !x.ok)));
  assert.strictEqual(r.steps.length, 8);
  assert.ok([...ex.orders.values()].some((o) => o.status === 'CANCELED'));
  assert.ok(ex.balances.BTC < 1e-5, 'sold back');
  assert.ok(ex.balances.USDT > 9999 && ex.balances.USDT < 10000);
});

test('test exchange deployment: real orders, matches the account, stops by selling, Binance only, needs a key', () => inTemp(async () => {
  const ms = TF_MS['1d'];
  const t0 = Date.UTC(2024, 0, 1);
  const closes = wave(400, 60000, 0.2, 60, 0.001);
  const candles = fakeBinance(closes, { t0, ms });
  const now = t0 + 400 * ms + 60_000;
  const ex = fakeTestExchange({ BTCUSDT: 61000 });
  const opts = { now, fetchFn: candles.fn, hub: fakeHub({}), clientFor: ex.client };
  const input = { action: 'deploy', mode: 'testnet', strategyId: 'buy_hold', tf: '1d', params: { symbols: 'BTC' }, venues: ['binance'], capital: 300 };
  await assert.rejects(handleWorkbench(input, opts), /test exchange key/);
  saveKeys({ venue: 'binance', env: 'testnet', apiKey: TEST_KEY, apiSecret: TEST_SECRET });
  await assert.rejects(handleWorkbench({ ...input, venues: ['okx'] }, opts), /Binance only/);
  const { deployments: [a] } = await handleWorkbench(input, opts);
  assert.strictEqual(a.mode, 'testnet');
  const t = await handleWorkbench({ action: 'tick' }, opts);
  const d = readDeployment(a.id);
  assert.ok(Math.abs(d.positions.BTCUSDT.qty - ex.balances.BTC) < 1e-12, 'holding = account');
  assert.ok(Math.abs(d.cash - (300 - (10000 - ex.balances.USDT))) < 1e-6, 'cash = capital - spent');
  assert.strictEqual(readFills(a.id)[0].mode, 'testnet');
  assert.ok(readFills(a.id)[0].orderId);
  assert.strictEqual(t.reconciliation.ok, true);
  await handleWorkbench({ action: 'stop', id: a.id }, opts);
  assert.ok(ex.balances.BTC < 1e-5, 'sold on the exchange');
  assert.strictEqual(readDeployment(a.id).status, 'stopped');
}));

test('test exchange: a lost answer is settled from Binance next tick; a short account pauses', () => inTemp(async () => {
  const ms = TF_MS['1d'];
  const t0 = Date.UTC(2024, 0, 1);
  const closes = wave(400, 60000, 0.2, 60, 0.001);
  const candles = fakeBinance(closes, { t0, ms });
  const now = t0 + 400 * ms + 60_000;
  const ex = fakeTestExchange({ BTCUSDT: 61000 });
  const opts = { now, fetchFn: candles.fn, hub: fakeHub({}), clientFor: ex.client };
  saveKeys({ venue: 'binance', env: 'testnet', apiKey: TEST_KEY, apiSecret: TEST_SECRET });
  const { deployments: [a] } = await handleWorkbench({ action: 'deploy', mode: 'testnet', strategyId: 'buy_hold', tf: '1d', params: { symbols: 'BTC' }, venues: ['binance'], capital: 300 }, opts);
  ex.dropNext = true;
  await handleWorkbench({ action: 'tick' }, opts);
  let d = readDeployment(a.id);
  assert.ok(d.pendingOrder, 'kept as pending');
  assert.ok(!d.positions.BTCUSDT);
  assert.ok(ex.balances.BTC > 0, 'but Binance filled it');
  await handleWorkbench({ action: 'tick' }, { ...opts, now: now + 60_000 });
  d = readDeployment(a.id);
  assert.strictEqual(d.pendingOrder, null);
  assert.ok(Math.abs(d.positions.BTCUSDT.qty - ex.balances.BTC) < 1e-12, 'settled');
  assert.ok(d.notes.some((n) => /settled a buy/.test(n.text)));
  assert.strictEqual(ex.posts, 1, 'not bought twice');
  ex.balances.BTC = 0;
  const t = await handleWorkbench({ action: 'tick' }, { ...opts, now: now + 120_000 });
  assert.strictEqual(t.reconciliation.ok, false);
  assert.strictEqual(readDeployment(a.id).status, 'paused');
  assert.match(t.logLine, /BTC short/);
}));


// ---------- added strategies ----------

const NEW_IDS = ['macd_trend', 'ema_cross', 'atr_breakout', 'dca_dip', 'grid_range', 'rsi_momentum', 'sp500ai_composite', 'rsi2_dip', 'bb_snap', 'vwap_reversion'];

test('indicators: EMA from the first finite values, Wilder ATR', () => {
  const e = emaFinite([NaN, NaN, 1, 2, 3, 4], 2);
  assert.ok(Number.isNaN(e[2]));
  assert.strictEqual(e[3], 1.5);
  assert.ok(Math.abs(e[4] - 2.5) < 1e-12);
  const c = Array(30).fill(100);
  const a = atr(c.map((x) => x + 1), c.map((x) => x - 1), c, 14);
  assert.ok(Number.isNaN(a[13]));
  assert.ok(Math.abs(a[29] - 2) < 1e-12);
});

test('added strategies: all in the library, each trades on a swinging market', () => {
  for (const id of NEW_IDS) {
    const strat = getV7Strategy(id);
    const params = resolveParams(strat, { symbols: 'BTC' });
    const r = runBacktest({ strategy: strat, params, bars: new Map([['BTCUSDT', bars(wave(1500, 100, 0.25, 120))]]), tf: '1h', costs: NO_COST });
    const buys = r.fills.filter((f) => f.side === 'buy').length, sells = r.fills.filter((f) => f.side === 'sell').length;
    assert.ok(buys > 0, `${id} never bought`);
    if (id === 'dca_dip') assert.strictEqual(sells, 0, 'dca_dip sold');
    else assert.ok(sells > 0, `${id} never sold`);
  }
});

test('grid: fully invested at the bottom of the band, cash at the top, steps between', () => {
  const g = getV7Strategy('grid_range');
  const p = resolveParams(g, { symbols: 'BTC', len: 10, width: 10, levels: 5 });
  const at = (last) => {
    const c = [...Array(20).fill(100), last];
    const prep = g.prepare(new Map([['BTCUSDT', bars(c)]]), p, { periodsPerYear: 8760 });
    return g.decide({ step: 0, params: p, prep, idx: () => c.length - 1, held: () => false, weight: () => 0 }).BTCUSDT;
  };
  assert.strictEqual(at(70), 1);
  assert.strictEqual(at(130), 0);
  const mid = at(100);
  assert.ok(mid > 0 && mid < 1);
});

test('dca: buys a slice each interval and never trims a coin that has grown', () => {
  const d = getV7Strategy('dca_dip');
  const p = resolveParams(d, { symbols: 'BTC, ETH', every: 1, slice: 5, dipSlice: 0 });
  const c = Array(40).fill(100);
  const prep = d.prepare(new Map([['BTCUSDT', bars(c)], ['ETHUSDT', bars(c)]]), p, {});
  const t = d.decide({ step: 0, params: p, prep, idx: () => 39, held: () => true, weight: (s) => (s === 'BTCUSDT' ? 0.8 : 0.1) });
  assert.strictEqual(t.BTCUSDT, 0.8, 'left alone above its half');
  assert.ok(Math.abs(t.ETHUSDT - 0.15) < 1e-12);
  assert.strictEqual(d.decide({ step: 1, params: { ...p, every: 2 }, prep, idx: () => 39, held: () => true, weight: () => 0.1 }), null);
});

test('added strategies: deployment decisions match the backtest bar for bar', () => inTemp(async () => {
  const ms = TF_MS['1h'];
  const t0 = Date.UTC(2025, 5, 1);
  const closes = wave(900, 100, 0.25, 60);
  const fake = fakeBinance(closes, { t0, ms });
  const startBar = 500;
  for (const id of NEW_IDS) {
    const strat = getV7Strategy(id);
    const params = resolveParams(strat, { symbols: 'BTC' });
    const prices = { BTCUSDT: 0 };
    const hub = { async ticker(s) { return { price: prices[s] }; }, async book(s) { const q = prices[s]; return { bids: [[q, 1e12]], asks: [[q, 1e12]] }; } };
    const d = newDeployment({ strategyId: id, params, tf: '1h', venue: 'binance', capital: 1000, feePct: 0, now: t0 });
    const live = [];
    // The backtest makes no decision on its final bar (nothing could fill), so stop one short.
    for (let i = startBar; i < 899; i++) {
      prices.BTCUSDT = closes[i];
      const before = d.recentFills.length;
      await tickDeployment(d, { hub, now: t0 + (i + 1) * ms + 30_000, fetchFn: fake.fn });
      for (const f of d.recentFills.slice(before)) live.push(`${i}:${f.side}`);
    }
    const bt = runBacktest({ strategy: strat, params, bars: new Map([['BTCUSDT', bars(closes, { t0, ms })]]), tf: '1h', from: t0 + startBar * ms, costs: NO_COST });
    const fromBt = bt.fills.map((f) => `${Math.round((f.t - t0) / ms) - 1}:${f.side}`);
    assert.ok(live.length >= 1, `${id}: no live fills`);
    assert.deepStrictEqual(live, fromBt, `${id}: live ${live.join(" ")} / backtest ${fromBt.join(" ")}`);
  }
}));


test('SP500-AI composite: vote count matches the original signal engine on every bar', () => {
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const bs = [];
  let px = 100;
  for (let i = 0; i < 400; i++) {
    const o = px;
    px *= 1 + (rnd() - 0.5) * 0.06 + (i % 120 < 60 ? 0.003 : -0.003);
    if (i >= 200 && i < 206) px = o; // a flat stretch
    const c = px;
    bs.push({ t: T0 + i * H, o, h: Math.max(o, c) * (1 + rnd() * 0.02), l: Math.min(o, c) * (1 - rnd() * 0.02), c, v: 10 + rnd() * 90 });
  }
  const votes = compositeVoteSeries(bs);
  const candles = bs.map((b) => ({ open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v }));
  const all = Object.fromEntries(['ha', 'ssl', 'cmo', 'airsi', 'tmo', 'mf'].map((k) => [`sp500ai_${k}`, true]));
  let checked = 0, bullish6 = 0;
  for (let i = COMPOSITE_WARMUP; i < bs.length; i++) {
    const orig = compositeComponent(candles.slice(0, i + 1), all);
    const mine = COMPOSITE_MEMBERS.reduce((a, k) => a + votes[k][i], 0);
    assert.strictEqual(mine, orig.bullCount, `bar ${i}: ${mine} vs ${orig.bullCount}`);
    const names = { ha: 'Heikin Ashi', ssl: 'SSL Channel', cmo: 'CMO', rsi: 'RSI', tmo: 'TMO', mf: 'Money Flow' };
    for (const k of COMPOSITE_MEMBERS) assert.strictEqual(Boolean(votes[k][i]), orig.votes.find((x) => x.name === names[k]).bull, `bar ${i} ${k}`);
    if (mine === 6) bullish6++;
    checked++;
  }
  assert.ok(checked > 350 && bullish6 > 5, `checked ${checked}, all-six bars ${bullish6}`);
});

test('SP500-AI composite: buy and sell vote counts, switched-off votes', () => {
  const g = getV7Strategy('sp500ai_composite');
  const p = resolveParams(g, { symbols: 'BTC', enter: 5, exitBelow: 3, use_mf: false });
  const prep = { BTCUSDT: Object.fromEntries(COMPOSITE_MEMBERS.map((k, j) => [k, Uint8Array.from({ length: 30 }, () => (j < 4 ? 1 : 0))])) };
  const ctx = (held) => ({ step: 0, params: p, prep, idx: () => 25, held: () => held, weight: () => 0 });
  // 4 of the 5 voting members agree (mf is off): not enough to buy 5, enough to keep (>= 3).
  assert.strictEqual(g.decide(ctx(false)).BTCUSDT, 0);
  assert.strictEqual(g.decide(ctx(true)).BTCUSDT, 1);
  const p2 = resolveParams(g, { symbols: 'BTC', enter: 4 });
  assert.strictEqual(g.decide({ ...ctx(false), params: p2 }).BTCUSDT, 1);
  assert.strictEqual(g.decide({ ...ctx(false), idx: () => COMPOSITE_WARMUP - 1 }).BTCUSDT, 0, 'nothing before the warmup');
});


// ---------- scalping tools ----------

test('5-minute bars: a supported timeframe everywhere', () => {
  assert.strictEqual(TF_MS['5m'], 300000);
  assert.ok(getV7Strategy('rsi2_dip').timeframes.includes('5m'));
  assert.deepStrictEqual(getV7Strategy('vwap_reversion').timeframes, ['5m', '15m', '1h']);
  const now = Date.UTC(2026, 0, 1, 10, 7, 30);
  assert.strictEqual(latestClosedBar('5m', now), Date.UTC(2026, 0, 1, 10, 0));
  assert.strictEqual(resolveSettings({ risk: { maxHoldBars: 7.6 } }).risk.maxHoldBars, 8);
});

test('session VWAP: volume-weighted from midnight UTC, restarts each day', () => {
  const day = Date.UTC(2026, 0, 1);
  const mk = (t, c, v) => ({ t, o: c, h: c, l: c, c, v });
  const b = [mk(day - H, 50, 1), mk(day, 100, 1), mk(day + H, 110, 3), mk(day + 2 * H, 90, 0)];
  const { vwap, barOfDay } = sessionVwap(b);
  assert.strictEqual(vwap[0], 50);
  assert.strictEqual(vwap[1], 100);
  assert.strictEqual(vwap[2], (100 + 330) / 4);
  assert.strictEqual(vwap[3], (100 + 330) / 4, 'no volume: unchanged');
  assert.deepStrictEqual([...barOfDay], [0, 0, 1, 2]);
});

test('backtest: time exit sells after N bars, then waits for the signal to reset', () => {
  // A steady rise keeps the trend signal on throughout.
  const closes = Array.from({ length: 60 }, (_, i) => 100 + i);
  const r = runBacktest({ strategy: getV7Strategy('sma_trend'), params: { symbols: ['BTCUSDT'], len: 5 }, bars: new Map([['BTCUSDT', bars(closes)]]), tf: '1h', costs: NO_COST, risk: { ...DEFAULT_RISK, maxHoldBars: 4 } });
  const buy = r.fills.find((f) => f.side === 'buy');
  const exit = r.fills.find((f) => f.reason === 'time exit');
  assert.ok(exit, 'timed out');
  assert.strictEqual(exit.t - buy.t, 4 * H, 'held exactly 4 bars');
  assert.strictEqual(r.fills.filter((f) => f.side === 'buy').length, 1, 'not bought back while the signal stays on');
  assert.strictEqual(r.summary.timeExits, 1);
});

test('time exit: live deployments time out on the same bar as the backtest', () => inTemp(async () => {
  const ms = TF_MS['1h'];
  const t0 = Date.UTC(2025, 5, 1);
  const closes = wave(900, 100, 0.25, 60);
  const fake = fakeBinance(closes, { t0, ms });
  const startBar = 500;
  for (const id of ['sma_trend', 'rsi2_dip', 'bb_snap']) {
    const strat = getV7Strategy(id);
    const params = resolveParams(strat, { symbols: 'BTC', len: 20, trendLen: 50 });
    const risk = { ...DEFAULT_RISK, maxHoldBars: 6 };
    const prices = { BTCUSDT: 0 };
    const hub = { async ticker(sym) { return { price: prices[sym] }; }, async book(sym) { const q = prices[sym]; return { bids: [[q, 1e12]], asks: [[q, 1e12]] }; } };
    const d = newDeployment({ strategyId: id, params, tf: '1h', venue: 'binance', capital: 1000, feePct: 0, risk, now: t0 });
    const live = [];
    for (let i = startBar; i < 899; i++) {
      prices.BTCUSDT = closes[i];
      const before = d.recentFills.length;
      await tickDeployment(d, { hub, now: t0 + (i + 1) * ms + 30_000, fetchFn: fake.fn });
      for (const f of d.recentFills.slice(before)) live.push(`${i}:${f.side}:${f.reason}`);
    }
    const bt = runBacktest({ strategy: strat, params, bars: new Map([['BTCUSDT', bars(closes, { t0, ms })]]), tf: '1h', from: t0 + startBar * ms, costs: NO_COST, risk });
    const fromBt = bt.fills.map((f) => `${Math.round((f.t - t0) / ms) - 1}:${f.side}:${f.reason}`);
    if (id === 'sma_trend') assert.ok(live.some((x) => x.endsWith('time exit')), 'a time exit happened');
    assert.deepStrictEqual(live, fromBt, `${id}: live ${live.join(' ')} / backtest ${fromBt.join(' ')}`);
  }
}));


// ---------- composite: trend filter and volatility stop ----------

test('composite: trend filter blocks new buys below the average; volatility stop sells on a fall', () => {
  const g = getV7Strategy('sp500ai_composite');
  const votes = Object.fromEntries(COMPOSITE_MEMBERS.map((k) => [k, new Uint8Array(30).fill(1)]));
  const base = { BTCUSDT: votes };
  const ctx = (params, prep, held = false) => ({ step: 0, params, prep, idx: () => 25, held: () => held, weight: () => 0 });
  // Filter on, filter coin below its average: no buy; above: buy.
  const pf = resolveParams(g, { symbols: 'BTC', useFilter: true, filterSymbol: 'BTC' });
  const below = { ...base, filter: { c: Array(30).fill(90), ma: Array(30).fill(100) } };
  const above = { ...base, filter: { c: Array(30).fill(110), ma: Array(30).fill(100) } };
  assert.strictEqual(g.decide(ctx(pf, below)).BTCUSDT, 0);
  assert.strictEqual(g.decide(ctx(pf, above)).BTCUSDT, 1);
  assert.strictEqual(g.decide(ctx(pf, below, true)).BTCUSDT, 1, 'the filter never forces a sell');
  // Volatility stop on: all six still agree, but the close is 3.5 ATR under the recent high.
  const ps = resolveParams(g, { symbols: 'BTC', useAtrStop: true, atrMult: 3 });
  const mk = (close) => ({ BTCUSDT: { ...votes, c: Array(30).fill(close), h: Array(30).fill(close), hh: Array(30).fill(100), a: Array(30).fill(2) } });
  assert.strictEqual(g.decide(ctx(ps, mk(93), true)).BTCUSDT, 0, 'stopped out');
  assert.strictEqual(g.decide(ctx(ps, mk(95), true)).BTCUSDT, 1, 'within 3 ATR: kept');
});

test('scorecard neighbours skip settings that are switched off', () => {
  const g = getV7Strategy('sp500ai_composite');
  const off = neighbours(g, resolveParams(g, { symbols: 'BTC' }), 50).map((x) => x.__changed.split(' ')[0]);
  assert.ok(!off.some((k) => ['filterLen', 'atrLen', 'atrTrail', 'atrMult'].includes(k)), off.join(','));
  const on = neighbours(g, resolveParams(g, { symbols: 'BTC', useAtrStop: true, useFilter: true }), 50).map((x) => x.__changed.split(' ')[0]);
  assert.ok(on.includes('atrMult') && on.includes('filterLen'));
});

test('composite with filter and volatility stop: live decisions match the backtest bar for bar', () => inTemp(async () => {
  const ms = TF_MS['1d'];
  const t0 = Date.UTC(2022, 0, 1);
  const closes = wave(900, 100, 0.35, 90, 0.0005);
  const fake = fakeBinance(closes, { t0, ms });
  const g = getV7Strategy('sp500ai_composite');
  const params = resolveParams(g, { symbols: 'BTC', enter: 5, exitBelow: 4, useFilter: true, filterSymbol: 'BTC', filterLen: 50, useAtrStop: true, atrMult: 1.5 });
  const prices = { BTCUSDT: 0 };
  const hub = { async ticker(sym) { return { price: prices[sym] }; }, async book(sym) { const q = prices[sym]; return { bids: [[q, 1e12]], asks: [[q, 1e12]] }; } };
  const d = newDeployment({ strategyId: g.id, params, tf: '1d', venue: 'binance', capital: 1000, feePct: 0, now: t0 });
  const live = [];
  const startBar = 400;
  for (let i = startBar; i < 899; i++) {
    prices.BTCUSDT = closes[i];
    const before = d.recentFills.length;
    await tickDeployment(d, { hub, now: t0 + (i + 1) * ms + 30_000, fetchFn: fake.fn });
    for (const f of d.recentFills.slice(before)) live.push(`${i}:${f.side}`);
  }
  const bt = runBacktest({ strategy: g, params, bars: new Map([['BTCUSDT', bars(closes, { t0, ms })]]), tf: '1d', from: t0 + startBar * ms, costs: NO_COST });
  const fromBt = bt.fills.map((f) => `${Math.round((f.t - t0) / ms) - 1}:${f.side}`);
  assert.ok(live.length >= 4, `only ${live.length} fills`);
  assert.deepStrictEqual(live, fromBt);
  // The stop changes the trades compared with the plain version.
  const plain = runBacktest({ strategy: g, params: resolveParams(g, { symbols: 'BTC', enter: 5, exitBelow: 4 }), bars: new Map([['BTCUSDT', bars(closes, { t0, ms })]]), tf: '1d', from: t0 + startBar * ms, costs: NO_COST });
  assert.notDeepStrictEqual(plain.fills.map((f) => f.t), bt.fills.map((f) => f.t));
}));


// ---------- Strategy builder ----------

const trendDef = (len = 20) => ({ name: 'My trend', symbols: 'BTC', buy: { match: 'all', conds: [{ left: { ind: 'close' }, op: '>', right: { ind: 'sma', len } }] }, sell: { match: 'any', conds: [] } });

test('builder: rules are checked against the catalogue', () => {
  assert.throws(() => validateCustom({ ...trendDef(), name: 'x' }), /name/);
  assert.throws(() => validateCustom({ ...trendDef(), buy: { conds: [] } }), /at least one buy rule/);
  assert.throws(() => validateCustom({ ...trendDef(), buy: { conds: [{ left: { ind: 'eval' }, op: '>', right: { num: 1 } }] } }), /unknown indicator/);
  assert.throws(() => validateCustom({ ...trendDef(), buy: { conds: [{ left: { ind: 'rsi', len: 14 }, op: '!=', right: { num: 1 } }] } }), /unknown comparison/);
  assert.throws(() => validateCustom({ ...trendDef(), buy: { conds: [{ left: { num: 3 }, op: '>', right: { num: 1 } }] } }), /left side must be an indicator/);
  assert.throws(() => validateCustom({ ...trendDef(), buy: { conds: [{ left: { ind: 'sma', len: 2.5 }, op: '>', right: { num: 1 } }] } }), /whole number/);
  assert.throws(() => validateCustom({ ...trendDef(), buy: { conds: [{ left: { ind: 'macd', fast: 30, slow: 10 }, op: '>', right: { num: 0 } }] } }), /fast length/);
  const d = validateCustom(trendDef(), { now: 5 });
  assert.strictEqual(d.id, 'custom_my_trend');
  assert.deepStrictEqual(d.symbols, ['BTCUSDT']);
  assert.strictEqual(rulesText(d), 'Buy when close is above SMA(20). Sell when the buy rules stop matching.');
  assert.strictEqual(validateCustom(trendDef(), { existing: [d] }).id, 'custom_my_trend_2');
});

test('builder: "close above SMA" trades exactly like the built-in trend strategy, settings included', () => {
  const def = validateCustom(trendDef(20), { now: 1 });
  const custom = compileCustom(def);
  const b = new Map([['BTCUSDT', bars(wave(600, 100, 0.25, 70))]]);
  for (const len of [20, 35]) {
    const mine = runBacktest({ strategy: custom, params: resolveParams(custom, { symbols: 'BTC', b1_r_len: len }), bars: b, tf: '1h', costs: NO_COST });
    const built = runBacktest({ strategy: getV7Strategy('sma_trend'), params: resolveParams(getV7Strategy('sma_trend'), { symbols: 'BTC', len }), bars: b, tf: '1h', costs: NO_COST });
    assert.ok(mine.fills.length > 4);
    assert.deepStrictEqual(mine.fills.map((f) => `${f.t}:${f.side}`), built.fills.map((f) => `${f.t}:${f.side}`), `len ${len}`);
  }
  assert.ok(neighbours(custom, resolveParams(custom, { symbols: 'BTC' })).some((x) => x.__changed.startsWith('b1_r_len')));
});

test('builder: crossings, sell rules, any/all, and no lookahead', () => {
  const def = validateCustom({
    name: 'Cross', symbols: 'BTC',
    buy: { match: 'all', conds: [{ left: { ind: 'ema', len: 9 }, op: 'crosses_above', right: { ind: 'ema', len: 21 } }, { left: { ind: 'rsi', len: 14 }, op: '<', right: { num: 80 } }] },
    sell: { match: 'any', conds: [{ left: { ind: 'ema', len: 9 }, op: 'crosses_below', right: { ind: 'ema', len: 21 } }, { left: { ind: 'close' }, op: '<', right: { ind: 'bb_lower', len: 20, mult: 2 } }] },
  }, { now: 2 });
  const strat = compileCustom(def);
  const closes = wave(700, 100, 0.25, 80, 0.0003);
  const full = runBacktest({ strategy: strat, params: resolveParams(strat, {}), bars: new Map([['BTCUSDT', bars(closes)]]), tf: '1h', costs: NO_COST });
  assert.ok(full.fills.filter((f) => f.side === 'buy').length >= 3 && full.fills.some((f) => f.side === 'sell'));
  const cut = 450;
  const part = runBacktest({ strategy: strat, params: resolveParams(strat, {}), bars: new Map([['BTCUSDT', bars(closes.slice(0, cut))]]), tf: '1h', costs: NO_COST });
  const upTo = (r) => r.fills.filter((f) => f.t < T0 + (cut - 1) * H).map((f) => `${f.t}:${f.side}`);
  assert.deepStrictEqual(upTo(part), upTo(full), 'decisions before the cut do not depend on later bars');
  // Every indicator in the catalogue compiles and runs.
  for (const ind of ['open', 'high', 'low', 'volume', 'macd', 'macd_signal', 'macd_hist', 'bb_mid', 'bb_upper', 'atr', 'roc', 'highest', 'lowest', 'vwap']) {
    const d = validateCustom({ name: `All ${ind}`, symbols: 'BTC', buy: { conds: [{ left: { ind }, op: '>', right: { num: 0 } }] } }, { now: 3 });
    runBacktest({ strategy: compileCustom(d), params: resolveParams(compileCustom(d), {}), bars: new Map([['BTCUSDT', bars(closes.slice(0, 200))]]), tf: '1h', costs: NO_COST });
  }
});

test('builder: saved strategies appear in the library, backtest, deploy from a copy, survive edits and deletion', () => inTemp(async () => {
  const ms = TF_MS['1d'];
  const t0 = Date.UTC(2024, 0, 1);
  const closes = wave(500, 100, 0.25, 60, 0.0005);
  const fake = fakeBinance(closes, { t0, ms });
  const now = t0 + 500 * ms + 60_000;
  const hub = fakeHub({ BTCUSDT: closes.at(-1) });
  const { strategy } = await handleWorkbench({ action: 'customSave', strategy: trendDef(20) }, { now });
  assert.ok((await handleWorkbench({ action: 'strategies' })).strategies.some((x) => x.id === strategy.id && x.custom && x.family === 'My strategies'));
  const { run } = await handleWorkbench({ action: 'backtest', strategyId: strategy.id, tf: '1d', params: { symbols: 'BTC' }, from: t0 + 100 * ms }, { now, fetchFn: fake.fn, hub });
  assert.strictEqual(run.customDef.id, strategy.id);
  const { deployments: [dep] } = await handleWorkbench({ action: 'deploy', runId: run.id, venues: ['binance'], capital: 300 }, { now, hub });
  // Edit the rules to something that never buys, then delete the strategy: the deployment keeps its copy.
  await handleWorkbench({ action: 'customSave', strategy: { ...trendDef(20), id: strategy.id, buy: { conds: [{ left: { ind: 'close' }, op: '<', right: { num: -1 } }] } } }, { now: now + 1 });
  await handleWorkbench({ action: 'customDelete', id: strategy.id });
  assert.strictEqual(readCustom().length, 0);
  await handleWorkbench({ action: 'tick' }, { now, fetchFn: fake.fn, hub });
  const d = readDeployment(dep.id);
  assert.strictEqual(d.lastError, null);
  assert.strictEqual(d.customDef.buy.conds[0].right.ind, 'sma');
  const plainTrendOn = closes.at(-2) > closes.slice(-21, -1).reduce((a, x) => a + x, 0) / 20;
  assert.strictEqual(Boolean(d.positions.BTCUSDT), plainTrendOn, 'traded by the original rules');
  await assert.rejects(handleWorkbench({ action: 'deploy', strategyId: strategy.id, venues: ['binance'], capital: 300 }, { now, hub }), /no longer exists/);
}));

test('builder: live decisions match the backtest bar for bar', () => inTemp(async () => {
  const ms = TF_MS['1h'];
  const t0 = Date.UTC(2025, 5, 1);
  const closes = wave(900, 100, 0.25, 60);
  const fake = fakeBinance(closes, { t0, ms });
  const def = saveCustom({
    name: 'RSI band', symbols: 'BTC',
    buy: { match: 'all', conds: [{ left: { ind: 'rsi', len: 14 }, op: 'crosses_above', right: { num: 35 } }] },
    sell: { match: 'any', conds: [{ left: { ind: 'rsi', len: 14 }, op: '>', right: { num: 65 } }, { left: { ind: 'close' }, op: '<', right: { ind: 'lowest', len: 10 } }] },
  }, { now: 1 });
  const strat = compileCustom(def);
  const params = resolveParams(strat, {});
  const prices = { BTCUSDT: 0 };
  const hub = { async ticker(sym) { return { price: prices[sym] }; }, async book(sym) { const q = prices[sym]; return { bids: [[q, 1e12]], asks: [[q, 1e12]] }; } };
  const d = newDeployment({ strategyId: def.id, params, tf: '1h', venue: 'binance', capital: 1000, feePct: 0, now: t0 });
  const live = [];
  for (let i = 500; i < 899; i++) {
    prices.BTCUSDT = closes[i];
    const before = d.recentFills.length;
    await tickDeployment(d, { hub, now: t0 + (i + 1) * ms + 30_000, fetchFn: fake.fn });
    for (const f of d.recentFills.slice(before)) live.push(`${i}:${f.side}`);
  }
  const bt = runBacktest({ strategy: strat, params, bars: new Map([['BTCUSDT', bars(closes, { t0, ms })]]), tf: '1h', from: t0 + 500 * ms, costs: NO_COST });
  const fromBt = bt.fills.map((f) => `${Math.round((f.t - t0) / ms) - 1}:${f.side}`);
  assert.ok(live.length >= 4, `only ${live.length}`);
  assert.deepStrictEqual(live, fromBt);
}));

for (const p of pending) await p();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
