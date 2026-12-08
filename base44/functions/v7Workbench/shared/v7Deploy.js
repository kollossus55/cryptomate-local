// GENERATED FILE — DO NOT EDIT.
// Copied from /shared/trading by scripts/sync-shared.mjs.
// Edit the source in /shared/trading and re-run: npm run sync:functions
/**
 * V7 deployments (docs/rebuild/v7-plan.md, phase 2): one strategy on one exchange with
 * its own paper account.
 *
 * Every tick (once a minute from the scheduler, or "Run now"):
 *   1. held coins are marked at that exchange's live price
 *   2. stop-loss / take-profit, if set, sell at that exchange's order book
 *   3. the drawdown floor, if set, sells everything and stops the deployment; the daily
 *      loss stop, if set, sells everything and allows no buys until the next UTC day
 *   4. when a new bar has closed, the strategy decides on it (the same decide() and
 *      target rules as the backtester) and the orders fill against that exchange's
 *      live order book, with its taker fee
 *
 * Decision candles come from Binance (from OKX for an OKX deployment): the market hub
 * reads every exchange's prices and books, but not 15m candles on all of them, and
 * one candle source keeps a strategy's signals the same across exchanges.
 *
 * Modes:
 *   paper    fills simulated against the venue's live order book (any of the 8 venues)
 *   testnet  Binance only, from stage 4: real orders on Binance's spot TEST exchange (free
 *            test money) through v7Binance.js. Each deployment keeps its own share of the
 *            test account; every tick checks the deployments against the account's balances
 *            and pauses any that do not add up. An order is saved as pending before it is
 *            sent, so a crash mid-order is settled from Binance on the next tick.
 *   live     refused until stage 5. Nothing here can reach a real-money account.
 *
 * The kill switch (data/v7/kill.json) pauses every running deployment at once, and can
 * also sell everything. While it is on, nothing ticks, starts or resumes.
 *
 * Storage, under data/v7/deployments/:
 *   <id>.json         the deployment and its account
 *   <id>.fills.jsonl  every fill, appended
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { PERIODS_PER_YEAR, TF_MS, refreshBars, v7DataRoot } from './v7Bars.js';
import { getV7Strategy, resolveParams, warmupBars } from './v7Strategies.js';
import { ordersFor, resolveSettings, targetWeights } from './v7Backtest.js';
import { createBinanceClient, orderEffect } from './v7Binance.js';
import { keyStatus, loadKeys } from './v7Keys.js';
import { compileCustom, getCustom } from './v7Custom.js';
import { createHash } from 'node:crypto';

export const MODES = Object.freeze(['paper', 'testnet']);

/** Standard (lowest-tier) spot taker fees, as fractions. The user can override per deployment. */
export const VENUES = Object.freeze({
  binance: { name: 'Binance', takerFeePct: 0.001 },
  okx: { name: 'OKX', takerFeePct: 0.001 },
  bybit: { name: 'Bybit', takerFeePct: 0.001 },
  kucoin: { name: 'KuCoin', takerFeePct: 0.001 },
  bitget: { name: 'Bitget', takerFeePct: 0.001 },
  gate: { name: 'Gate', takerFeePct: 0.002 },
  kraken: { name: 'Kraken', takerFeePct: 0.004 },
  coinbase: { name: 'Coinbase', takerFeePct: 0.006 },
});
export const MIN_ORDER_USD = 5;
export const MAX_DEPLOYMENTS = 60;
/** How long after a bar's close before deciding on it, so every venue has published it. */
export const CLOSE_GRACE_MS = 20_000;
const MIN_TRADE_PCT = 0.01;
const EQUITY_EVERY_MS = 5 * 60_000;
const MAX_EQUITY_POINTS = 6000;
const MAX_RECENT = 200;
const MAX_NOTES = 30;
const DUST_USD = 0.01;
const ID_RE = /^dep-[a-z0-9_-]{6,80}$/;

// ---------- one writer at a time ----------

let chain = Promise.resolve();
/** Runs fn after every earlier locked call has finished, so a tick and a button never interleave. */
export function withLock(fn) {
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
}

// ---------- storage ----------

const dir = () => path.join(v7DataRoot(), 'deployments');
const fileOf = (id) => {
  if (!ID_RE.test(id || '')) throw new Error('Bad deployment id');
  return path.join(dir(), `${id}.json`);
};

export function readDeployment(id) {
  const f = fileOf(id);
  return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null;
}

function writeDeployment(d) {
  mkdirSync(dir(), { recursive: true });
  const f = fileOf(d.id);
  writeFileSync(`${f}.tmp`, JSON.stringify(d));
  renameSync(`${f}.tmp`, f);
}

export function listDeploymentRecords() {
  if (!existsSync(dir())) return [];
  return readdirSync(dir()).filter((f) => /^dep-.*\.json$/.test(f)).flatMap((f) => {
    try { return [JSON.parse(readFileSync(path.join(dir(), f), 'utf8'))]; } catch { return []; }
  }).sort((a, b) => a.createdAt - b.createdAt);
}

export function readFills(id, limit = 500) {
  const f = fileOf(id).replace(/\.json$/, '.fills.jsonl');
  if (!existsSync(f)) return [];
  return readFileSync(f, 'utf8').split('\n').filter(Boolean).slice(-limit).flatMap((l) => {
    try { return [JSON.parse(l)]; } catch { return []; }
  });
}

function appendFill(d, fill) {
  mkdirSync(dir(), { recursive: true });
  appendFileSync(fileOf(d.id).replace(/\.json$/, '.fills.jsonl'), `${JSON.stringify(fill)}\n`);
  d.recentFills = [...(d.recentFills || []), fill].slice(-MAX_RECENT);
}

const note = (d, now, text) => {
  d.notes = [...(d.notes || []), { t: now, text }].slice(-MAX_NOTES);
};

// ---------- creating ----------

/**
 * A new paper deployment. Throws on anything invalid.
 * A strategy from the Strategy builder runs from a copy of its rules (customDef), taken now
 * or passed in from a saved backtest, so later edits never change a running deployment.
 * @param {{ strategyId, params?, tf?, venue, capital, risk?, feePct?, name?, mode?, fromRun?, customDef?, now? }} a
 */
export function newDeployment({ strategyId, params = {}, tf, venue, capital, risk = {}, feePct, name, mode = 'paper', fromRun = null, customDef = null, now = Date.now() }) {
  if (mode === 'live') throw new Error('Live trading is not available yet: it arrives in stage 5 of the rebuild. Use paper, or the Binance test exchange.');
  if (!MODES.includes(mode)) throw new Error(`Unknown mode ${mode}`);
  if (mode === 'testnet' && venue !== 'binance') throw new Error('The test exchange mode is for Binance only');
  if (mode === 'testnet' && !keyStatus().binance?.testnet?.saved) throw new Error('Save a Binance test exchange key on the Exchange keys page first');
  let def = null;
  if (String(strategyId).startsWith('custom_')) {
    def = customDef && customDef.id === strategyId ? customDef : getCustom(strategyId);
    if (!def) throw new Error('That strategy no longer exists in the Strategy builder');
  }
  const strategy = def ? compileCustom(def) : getV7Strategy(strategyId);
  const timeframe = tf || strategy.defaultTimeframe;
  if (!strategy.timeframes.includes(timeframe)) throw new Error(`${strategy.name} does not run on ${timeframe}`);
  if (!VENUES[venue]) throw new Error(`Unknown exchange ${venue}`);
  const cap = Number(capital);
  if (!(cap >= 10 && cap <= 1e7)) throw new Error('Capital must be between $10 and $10,000,000');
  const fee = feePct === undefined || feePct === null || feePct === '' ? VENUES[venue].takerFeePct : Number(feePct);
  if (!(fee >= 0 && fee <= 0.01)) throw new Error('Fee must be between 0% and 1%');
  const resolved = resolveParams(strategy, params);
  const id = `dep-${strategy.id}-${venue}-${now}-${Math.random().toString(36).slice(2, 6)}`.toLowerCase();
  return {
    id, name: String(name || `${strategy.name} · ${VENUES[venue].name}${mode === 'testnet' ? ' test exchange' : ''} · ${timeframe}`).slice(0, 120),
    strategyId: strategy.id, strategyName: strategy.name, params: resolved, tf: timeframe,
    venue, mode, capital: cap, feePct: fee, risk: resolveSettings({ risk }).risk,
    status: 'running', createdAt: now, fromRun,
    customDef: def,
    cash: cap, positions: {}, blocked: [],
    startBar: null, lastDecisionBar: null, decisions: 0, missedBars: 0,
    equity: cap, peakEquity: cap, maxDrawdown: 0,
    equityCurve: [{ t: now, equity: cap }],
    recentFills: [], closedTrades: [], realised: 0, feesPaid: 0, slippagePaid: 0, lastPrices: {},
    notes: [], lastTick: null, lastError: null, stoppedAt: null, stopReason: null,
  };
}

// ---------- paper fills against a live book ----------

/** Walks book levels for a base quantity (sell) or a quote notional (buy). */
export function walkBook(levels, { qty = Infinity, notional = Infinity }) {
  let q = 0, spent = 0;
  for (const [price, size] of levels) {
    if (q >= qty - 1e-15 || spent >= notional - 1e-9) break;
    const take = Math.min(size, qty - q, (notional - spent) / price);
    q += take;
    spent += take * price;
  }
  return { qty: q, notional: spent, avgPrice: q > 0 ? spent / q : null, complete: q >= qty - 1e-12 || spent >= notional - 1e-9 };
}

async function paperFill(d, hub, now, { symbol, side, qty, notional, reason }) {
  const book = await hub.book(symbol, 50, { venue: d.venue });
  const mid = (book.bids[0][0] + book.asks[0][0]) / 2;
  const pos = d.positions[symbol];
  let r;
  if (side === 'sell') {
    if (!pos) return null;
    r = walkBook(book.bids, { qty: Math.min(qty, pos.qty) });
  } else {
    const spend = Math.min(notional, d.cash / (1 + d.feePct), d.risk.maxOrderUsd > 0 ? d.risk.maxOrderUsd : Infinity);
    if (!(spend >= MIN_ORDER_USD)) {
      note(d, now, `${symbol}: buy of $${spend.toFixed(2)} skipped, below the $${MIN_ORDER_USD} minimum order`);
      return null;
    }
    r = walkBook(book.asks, { notional: spend });
  }
  if (!(r.qty > 0)) return null;
  if (side === 'sell' && r.notional < MIN_ORDER_USD && r.qty < pos.qty - 1e-12) {
    note(d, now, `${symbol}: sell of $${r.notional.toFixed(2)} skipped, below the $${MIN_ORDER_USD} minimum order`);
    return null;
  }
  const fee = r.notional * d.feePct;
  const slippage = Math.abs(r.avgPrice - mid) * r.qty;
  let pnl = 0;
  if (side === 'buy') {
    d.cash -= r.notional + fee;
    if (d.cash < 0 && d.cash > -1e-6) d.cash = 0; // floating-point crumbs from spending it all
    const p = d.positions[symbol] || { symbol, qty: 0, cost: 0, spent: 0, pnl: 0, entryT: now };
    p.qty += r.qty; p.cost += r.notional + fee; p.spent += r.notional + fee;
    d.positions[symbol] = p;
  } else {
    const basis = pos.cost * (r.qty / pos.qty);
    pnl = r.notional - fee - basis;
    d.cash += r.notional - fee;
    pos.qty -= r.qty; pos.cost -= basis; pos.pnl += pnl;
    d.realised += pnl;
    if (pos.qty * mid < DUST_USD) {
      d.closedTrades = [...d.closedTrades, { symbol, entryT: pos.entryT, exitT: now, pnl: pos.pnl, returnPct: pos.spent > 0 ? pos.pnl / pos.spent : 0, reason }].slice(-MAX_RECENT);
      delete d.positions[symbol];
    }
  }
  d.feesPaid += fee;
  d.slippagePaid += slippage;
  d.lastPrices[symbol] = mid;
  const fill = {
    t: now, symbol, side, qty: r.qty, price: r.avgPrice, notional: r.notional, fee, pnl, reason,
    slippagePct: (Math.abs(r.avgPrice - mid) / mid) * 100, complete: r.complete, venue: d.venue, mode: 'paper',
  };
  if (!r.complete) note(d, now, `${symbol}: ${side} only partly filled, the ${d.venue} book was too thin`);
  appendFill(d, fill);
  return fill;
}

// ---------- exchange fills (test exchange) ----------

/** Short, unique, Binance-safe order id: v7 + deployment hash + sequence. */
function nextOrderId(d) {
  d.orderSeq = (d.orderSeq || 0) + 1;
  return `v7${createHash('sha256').update(d.id).digest('hex').slice(0, 10)}${d.orderSeq.toString(36)}`;
}

function applyOrder(d, o, rule, now, reason) {
  if (!(o.executedQty > 0)) return null;
  const symbol = o.symbol;
  const eff = orderEffect(o, rule);
  let pnl = 0;
  if (o.side === 'BUY') {
    d.cash += eff.quoteDelta;
    if (d.cash < 0 && d.cash > -1e-6) d.cash = 0;
    const p = d.positions[symbol] || { symbol, qty: 0, cost: 0, spent: 0, pnl: 0, entryT: now };
    p.qty += eff.baseDelta; p.cost += -eff.quoteDelta; p.spent += -eff.quoteDelta;
    d.positions[symbol] = p;
  } else {
    const pos = d.positions[symbol];
    const sold = Math.min(-eff.baseDelta, pos.qty);
    const basis = pos.cost * (sold / pos.qty);
    pnl = eff.quoteDelta - basis;
    d.cash += eff.quoteDelta;
    pos.qty -= sold; pos.cost -= basis; pos.pnl += pnl;
    d.realised += pnl;
  }
  d.feesPaid += eff.feeUsd;
  d.lastPrices[symbol] = o.avgPrice;
  if (Object.keys(eff.feeOther).length) note(d, now, `${symbol}: fee paid in ${Object.keys(eff.feeOther).join(', ')}, not counted in dollars`);
  const fill = {
    t: now, symbol, side: o.side.toLowerCase(), qty: o.executedQty, price: o.avgPrice, notional: o.quoteQty, fee: eff.feeUsd, pnl, reason,
    slippagePct: null, complete: o.status === 'FILLED', venue: d.venue, mode: d.mode, orderId: o.orderId, clientOrderId: o.clientOrderId,
  };
  appendFill(d, fill);
  return fill;
}

/** Closes a position whose remainder is below what the exchange will accept as an order. */
function closeDust(d, symbol, now, minNotional) {
  const pos = d.positions[symbol];
  if (!pos) return;
  const value = pos.qty * (d.lastPrices[symbol] ?? 0);
  if (value >= Math.max(minNotional, DUST_USD)) return;
  d.closedTrades = [...d.closedTrades, { symbol, entryT: pos.entryT, exitT: now, pnl: pos.pnl, returnPct: pos.spent > 0 ? pos.pnl / pos.spent : 0, reason: 'closed' }].slice(-MAX_RECENT);
  if (value > DUST_USD) note(d, now, `${symbol}: $${value.toFixed(2)} left on the exchange, below its minimum order, written off`);
  delete d.positions[symbol];
}

async function exchangeFill(d, client, now, { symbol, side, qty, notional, reason }) {
  if (d.pendingOrder) throw new Error(`waiting to settle an earlier ${d.pendingOrder.side} of ${d.pendingOrder.symbol} with Binance`);
  const rule = await client.symbolRules(symbol);
  const minOrder = Math.max(MIN_ORDER_USD, rule.minNotional || 0);
  const pos = d.positions[symbol];
  const args = { symbol, side };
  if (side === 'buy') {
    const spend = Math.min(notional, d.cash / (1 + d.feePct), d.risk.maxOrderUsd > 0 ? d.risk.maxOrderUsd : Infinity);
    if (!(spend >= minOrder)) { note(d, now, `${symbol}: buy of $${spend.toFixed(2)} skipped, below the $${minOrder} minimum order`); return null; }
    args.quoteOrderQty = spend;
  } else {
    if (!pos) return null;
    const price = d.lastPrices[symbol] ?? 0;
    const q = Math.min(qty, pos.qty);
    if (q * price < minOrder) {
      if (q >= pos.qty - 1e-12) closeDust(d, symbol, now, minOrder);
      else note(d, now, `${symbol}: sell of $${(q * price).toFixed(2)} skipped, below the $${minOrder} minimum order`);
      return null;
    }
    args.quantity = q;
    args.price = price;
  }
  args.clientOrderId = nextOrderId(d);
  // Saved before sending: if anything fails after this, the next tick asks Binance what happened.
  d.pendingOrder = { clientOrderId: args.clientOrderId, symbol, side, reason, at: now };
  writeDeployment(d);
  let o;
  try {
    o = await client.marketOrder(args);
  } catch (e) {
    if (e.status >= 400 && e.status < 500 || e.code === 'TOO_SMALL') {
      d.pendingOrder = null; // refused by Binance (or locally): nothing was placed
      note(d, now, `${symbol}: ${side} refused: ${e.message}`);
      return null;
    }
    throw e; // no answer: stays pending, settled on the next tick
  }
  d.pendingOrder = null;
  const fill = applyOrder(d, o, rule, now, reason);
  if (side === 'sell') closeDust(d, symbol, now, minOrder);
  return fill;
}

/** Settles an order left pending by a failed run: applies it if Binance filled it. */
async function settlePending(d, client, now) {
  const p = d.pendingOrder;
  if (!p) return;
  const o = await client.getOrder({ symbol: p.symbol, clientOrderId: p.clientOrderId });
  if (!o) {
    note(d, now, `${p.symbol}: an order from ${new Date(p.at).toISOString().slice(11, 16)} never reached Binance; nothing to settle`);
  } else if (o.status === 'NEW' || o.status === 'PARTIALLY_FILLED') {
    return; // still working; check again next tick
  } else {
    const rule = await client.symbolRules(p.symbol);
    // An order lookup carries no fees; the order's trades do.
    if (o.executedQty > 0) {
      o.fees = {};
      for (const t of await client.myTrades({ symbol: p.symbol, orderId: o.orderId })) o.fees[t.commissionAsset] = (o.fees[t.commissionAsset] || 0) + t.commission;
    }
    applyOrder(d, o, rule, now, `${p.reason} (settled after a failed run)`);
    if (p.side === 'sell') closeDust(d, p.symbol, now, Math.max(MIN_ORDER_USD, rule.minNotional || 0));
    note(d, now, `${p.symbol}: settled a ${p.side} left pending by a failed run (${o.status})`);
  }
  d.pendingOrder = null;
}

function defaultClientFor(venue, env) {
  const keys = loadKeys(venue, env);
  if (!keys) throw new Error('No Binance test exchange key saved. Add one on the Exchange keys page.');
  return createBinanceClient({ ...keys, env });
}

/** What a deployment trades through: the paper book, or a lazily made exchange client. */
function makeCtx({ hub, clientFor } = {}) {
  let client = null;
  return { hub, client: () => (client ||= (clientFor || defaultClientFor)('binance', 'testnet')) };
}

const fill = (d, ctx, now, args) => (d.mode === 'testnet' ? exchangeFill(d, ctx.client(), now, args) : paperFill(d, ctx.hub, now, args));

// ---------- tick ----------

const equityOf = (d) => d.cash + Object.values(d.positions).reduce((a, p) => a + p.qty * (d.lastPrices[p.symbol] ?? 0), 0);

/** Open time of the latest bar that closed at least CLOSE_GRACE_MS ago. */
export function latestClosedBar(tf, now) {
  const ms = TF_MS[tf];
  return Math.floor((now - CLOSE_GRACE_MS) / ms) * ms - ms;
}

async function sellAll(d, ctx, now, reason) {
  d.lastSellAllFills = 0;
  for (const s of Object.keys(d.positions)) {
    try {
      if (await fill(d, ctx, now, { symbol: s, side: 'sell', qty: d.positions[s].qty, reason })) d.lastSellAllFills++;
    } catch (e) {
      note(d, now, `${s}: could not sell (${e.message}); will retry on the next tick`);
    }
  }
}

async function decide(d, strategy, ctx, now, fetchFn, noBuys = false) {
  const ms = TF_MS[d.tf];
  const bar = latestClosedBar(d.tf, now);
  if (d.lastDecisionBar != null && bar <= d.lastDecisionBar) return [];
  const p = d.params;
  const traded = p.symbols;
  const symbols = [...new Set([...traded, ...strategy.extraSymbols(p)])];
  const warm = warmupBars(strategy, p);
  // Enough history for slow averages to settle; EMAs start from a short history otherwise.
  const keep = Math.max(warm * 3, 300);
  const historyDays = Math.ceil(((keep + 2) * ms) / 86400000) + 1;
  const candleVenue = d.venue === 'okx' ? 'okx' : 'binance';
  const bars = new Map();
  for (const s of symbols) {
    const r = await refreshBars(s, d.tf, { venue: candleVenue, now, historyDays, fetchFn });
    const upTo = r.bars.filter((b) => b.t <= bar).slice(-keep);
    if (upTo.length) bars.set(s, upTo);
  }
  // Wait for the bar itself on every traded coin that has history, rather than deciding on stale data.
  const late = traded.filter((s) => bars.has(s) && bars.get(s).at(-1).t !== bar);
  if (late.length) {
    if (now - (bar + ms) > 5 * 60_000) note(d, now, `waiting for the ${new Date(bar).toISOString().slice(0, 16)} bar on ${late.join(', ')}`);
    return [];
  }
  if (d.lastDecisionBar != null && bar - d.lastDecisionBar > ms) d.missedBars += Math.round((bar - d.lastDecisionBar) / ms) - 1;
  if (d.startBar == null) d.startBar = bar;
  const prep = strategy.prepare(bars, p, { periodsPerYear: PERIODS_PER_YEAR[d.tf], tf: d.tf });
  const idx = (s) => (bars.get(s) ? bars.get(s).length - 1 : -1);
  const equity = equityOf(d);
  const targets = strategy.decide({
    t: bar, step: Math.round((bar - d.startBar) / ms), tf: d.tf, params: p, prep, idx,
    held: (s) => (d.positions[s]?.qty ?? 0) > 0, equity,
    weight: (s) => (equity > 0 ? ((d.positions[s]?.qty ?? 0) * (d.lastPrices[s] ?? bars.get(s)?.at(-1)?.c ?? 0)) / equity : 0),
  });
  d.lastDecisionBar = bar;
  d.decisions++;
  if (!targets) return [];
  const blocked = new Set(d.blocked);
  const weights = targetWeights({ targets, traded: traded.filter((s) => bars.has(s)), blocked, maxPositionPct: d.risk.maxPositionPct });
  d.blocked = [...blocked];
  // Coins held but no longer traded (settings never change mid-run, but be safe) are sold.
  for (const s of Object.keys(d.positions)) if (!(s in weights)) weights[s] = 0;
  const values = new Map(Object.keys(weights).map((s) => [s, (d.positions[s]?.qty ?? 0) * (d.lastPrices[s] ?? bars.get(s)?.at(-1)?.c ?? 0)]));
  const orders = ordersFor({ weights, values, equity, minTradePct: MIN_TRADE_PCT });
  const fills = [];
  for (const o of orders) {
    try {
      if (o.diff > 0 && noBuys) continue; // daily loss stop: sells only until tomorrow
      const f = o.diff < 0
        ? await fill(d, ctx, now, { symbol: o.symbol, side: 'sell', qty: o.w === 0 ? d.positions[o.symbol].qty : -o.diff / (d.lastPrices[o.symbol] || bars.get(o.symbol).at(-1).c), reason: 'signal' })
        : await fill(d, ctx, now, { symbol: o.symbol, side: 'buy', notional: o.diff, reason: 'signal' });
      if (f) fills.push(f);
    } catch (e) {
      note(d, now, `${o.symbol}: order not filled (${e.message})`);
    }
  }
  return fills;
}

/**
 * One tick of one deployment. Mutates and returns d; never throws (errors land in
 * d.lastError and the notes).
 */
export async function tickDeployment(d, { hub, now = Date.now(), fetchFn, clientFor, ctx = makeCtx({ hub, clientFor }) } = {}) {
  if (d.status !== 'running') return d;
  const strategy = d.customDef ? compileCustom(d.customDef) : getV7Strategy(d.strategyId);
  d.risk = resolveSettings({ risk: d.risk }).risk; // fills in settings added after it was created
  let fills = 0;
  try {
    if (d.mode === 'testnet') await settlePending(d, ctx.client(), now);
    // 1. mark held coins (a test exchange deployment at the test exchange's own prices)
    for (const s of Object.keys(d.positions)) {
      try {
        const price = d.mode === 'testnet' ? (await ctx.client().bookTicker(s)).mid : (await ctx.hub.ticker(s, { venue: d.venue })).price;
        if (price > 0) d.lastPrices[s] = price;
      } catch (e) {
        note(d, now, `${s}: no price from ${d.venue} (${e.message}); using the last one`);
      }
    }
    // 2. stops and take-profits
    for (const p of Object.values({ ...d.positions })) {
      const price = d.lastPrices[p.symbol];
      if (!(price > 0)) continue;
      const entry = p.cost / p.qty;
      const hitStop = d.risk.stopLossPct > 0 && price <= entry * (1 - d.risk.stopLossPct);
      const hitTarget = !hitStop && d.risk.takeProfitPct > 0 && price >= entry * (1 + d.risk.takeProfitPct);
      if (hitStop || hitTarget) {
        try {
          if (await fill(d, ctx, now, { symbol: p.symbol, side: 'sell', qty: p.qty, reason: hitStop ? 'stop-loss' : 'take-profit' })) fills++;
          if (!d.blocked.includes(p.symbol)) d.blocked.push(p.symbol);
        } catch (e) {
          note(d, now, `${p.symbol}: stop could not fill (${e.message}); will retry`);
        }
      }
    }
    // 2b. time exit: held maxHoldBars bars (counted from the bar it was bought in), as in the backtest
    if (d.risk.maxHoldBars > 0) {
      const ms = TF_MS[d.tf];
      for (const p of Object.values({ ...d.positions })) {
        if (now < Math.floor(p.entryT / ms) * ms + d.risk.maxHoldBars * ms) continue;
        try {
          if (await fill(d, ctx, now, { symbol: p.symbol, side: 'sell', qty: p.qty, reason: 'time exit' })) fills++;
          if (!d.blocked.includes(p.symbol)) d.blocked.push(p.symbol);
        } catch (e) {
          note(d, now, `${p.symbol}: time exit could not fill (${e.message}); will retry`);
        }
      }
    }
    // 3. drawdown floor, then the daily loss stop
    let equity = equityOf(d);
    const today = new Date(now).toISOString().slice(0, 10);
    if (d.dayKey !== today) { d.dayKey = today; d.dayStartEquity = equity; }
    const halted = d.haltedDay === today;
    if (!halted && d.risk.dailyLossPct > 0 && !(d.risk.floorPct > 0 && equity <= d.capital * (1 - d.risk.floorPct)) && equity <= d.dayStartEquity * (1 - d.risk.dailyLossPct)) {
      d.haltedDay = today;
      d.dailyStops = (d.dailyStops || 0) + 1;
      note(d, now, `Daily loss stop: equity $${equity.toFixed(2)} is ${(100 * (1 - equity / d.dayStartEquity)).toFixed(1)}% below today's start; sold everything, no buys until tomorrow (UTC)`);
      await sellAll(d, ctx, now, 'daily loss stop');
      fills += d.lastSellAllFills || 0;
    }
    if (d.risk.floorPct > 0 && equity <= d.capital * (1 - d.risk.floorPct)) {
      await sellAll(d, ctx, now, 'drawdown floor');
      if (!Object.keys(d.positions).length) {
        d.status = 'stopped';
        d.stoppedAt = now;
        d.stopReason = `Drawdown floor: equity fell to $${equity.toFixed(2)}, at or below $${(d.capital * (1 - d.risk.floorPct)).toFixed(2)}`;
        note(d, now, d.stopReason);
      }
    } else {
      // 4. the strategy, once per closed bar
      fills += (await decide(d, strategy, ctx, now, fetchFn, d.haltedDay === today)).length;
    }
    // 5. record
    equity = equityOf(d);
    d.equity = equity;
    d.peakEquity = Math.max(d.peakEquity, equity);
    d.maxDrawdown = Math.max(d.maxDrawdown, d.peakEquity > 0 ? 1 - equity / d.peakEquity : 0);
    const last = d.equityCurve.at(-1);
    if (fills || !last || now - last.t >= EQUITY_EVERY_MS) d.equityCurve = [...d.equityCurve, { t: now, equity: +equity.toFixed(4) }].slice(-MAX_EQUITY_POINTS);
    d.lastError = null;
    d.lastTickFills = fills;
  } catch (e) {
    d.lastError = e.message;
    note(d, now, `tick failed: ${e.message}`);
  }
  d.lastTick = now;
  return d;
}

// ---------- kill switch ----------

const killFile = () => path.join(v7DataRoot(), 'kill.json');

export function readKill() {
  try { return existsSync(killFile()) ? JSON.parse(readFileSync(killFile(), 'utf8')) : { active: false }; } catch { return { active: true, reason: 'kill.json unreadable: treated as on' }; }
}

function writeKill(k) {
  mkdirSync(v7DataRoot(), { recursive: true });
  writeFileSync(`${killFile()}.tmp`, JSON.stringify(k));
  renameSync(`${killFile()}.tmp`, killFile());
}

function refuseWhileKilled() {
  if (readKill().active) throw new Error('The kill switch is on. Release it on the Risk page first.');
}

/**
 * On: pauses every running deployment (marked pausedByKill) and, with flatten, sells
 * everything in every deployment that is not stopped. Off: resumes the ones it paused.
 */
export const setKill = ({ active, flatten = false, reason = '' }, { hub, clientFor, now = Date.now() } = {}) => withLock(async () => {
  const ctx = makeCtx({ hub, clientFor });
  const records = listDeploymentRecords();
  const changed = [];
  if (active) {
    for (const d of records) {
      if (d.status === 'stopped') continue;
      if (d.status === 'running') { d.status = 'paused'; d.pausedByKill = true; }
      if (flatten) await sellAll(d, ctx, now, 'kill switch');
      note(d, now, `Kill switch on${flatten ? ': sold everything' : ''}${reason ? ` (${reason})` : ''}`);
      d.equity = equityOf(d);
      writeDeployment(d);
      changed.push(d.id);
    }
    const unsold = flatten ? records.filter((d) => d.status !== 'stopped' && Object.keys(readDeployment(d.id).positions).length).map((d) => d.id) : [];
    writeKill({ active: true, at: now, reason: String(reason).slice(0, 200), flattened: flatten, paused: changed, unsold });
    return { ...readKill(), changed };
  }
  for (const d of records) {
    if (!d.pausedByKill) continue;
    d.pausedByKill = false;
    if (d.status === 'paused') d.status = 'running';
    note(d, now, 'Kill switch released: resumed');
    writeDeployment(d);
    changed.push(d.id);
  }
  writeKill({ active: false, releasedAt: now });
  return { ...readKill(), changed };
});

/** New risk settings for a deployment that is not stopped. Takes effect on the next tick. */
export const updateRisk = (id, risk, { now = Date.now() } = {}) => withLock(() => {
  const d = readDeployment(id);
  if (!d) throw new Error('Deployment not found');
  if (d.status === 'stopped') throw new Error('This deployment is stopped for good');
  const before = resolveSettings({ risk: d.risk }).risk;
  d.risk = resolveSettings({ risk: { ...before, ...risk } }).risk;
  const changes = Object.keys(d.risk).filter((k) => d.risk[k] !== before[k]).map((k) => `${k} ${before[k]} → ${d.risk[k]}`);
  if (changes.length) note(d, now, `Risk changed: ${changes.join(', ')}`);
  writeDeployment(d);
  return d;
});

// ---------- actions (each under the lock) ----------

export const createDeployments = (input, { now = Date.now() } = {}) => withLock(() => {
  refuseWhileKilled();
  const venues = [...new Set(Array.isArray(input.venues) ? input.venues : [input.venue])].filter(Boolean);
  if (!venues.length) throw new Error('Choose at least one exchange');
  const existing = listDeploymentRecords().length;
  if (existing + venues.length > MAX_DEPLOYMENTS) throw new Error(`At most ${MAX_DEPLOYMENTS} deployments; delete some stopped ones first`);
  const made = venues.map((venue) => newDeployment({ ...input, venue, now }));
  made.forEach(writeDeployment);
  return made;
});

export const setStatus = (id, status, { hub, clientFor, now = Date.now() } = {}) => withLock(async () => {
  const ctx = makeCtx({ hub, clientFor });
  const d = readDeployment(id);
  if (!d) throw new Error('Deployment not found');
  if (d.status === 'stopped') throw new Error('This deployment is stopped for good; start a new one instead');
  if (status === 'running') refuseWhileKilled();
  if (status === 'paused' || status === 'running') {
    d.status = status;
    d.pausedByKill = false;
    note(d, now, status === 'paused' ? 'paused: holds its coins, no new decisions or stops' : 'resumed');
  } else if (status === 'stopped') {
    await sellAll(d, ctx, now, 'stopped by you');
    if (Object.keys(d.positions).length) {
      writeDeployment(d);
      throw new Error('Could not sell everything; nothing was stopped. Try again.');
    }
    d.status = 'stopped';
    d.stoppedAt = now;
    d.stopReason = 'Stopped by you';
    d.equity = equityOf(d);
    d.equityCurve = [...d.equityCurve, { t: now, equity: d.equity }].slice(-MAX_EQUITY_POINTS);
  } else {
    throw new Error(`Bad status ${status}`);
  }
  writeDeployment(d);
  return d;
});

export const deleteDeployment = (id) => withLock(() => {
  const d = readDeployment(id);
  if (!d) return;
  if (d.status !== 'stopped') throw new Error('Stop a deployment before deleting it');
  unlinkSync(fileOf(id));
  const fills = fileOf(id).replace(/\.json$/, '.fills.jsonl');
  if (existsSync(fills)) unlinkSync(fills);
});

/** Ticks every running deployment (or the ids given). */
export const tickAll = ({ hub, now = Date.now(), fetchFn, ids, clientFor } = {}) => withLock(async () => {
  const out = [];
  if (readKill().active) return out;
  const ctx = makeCtx({ hub, clientFor });
  for (const d of listDeploymentRecords()) {
    if (d.status !== 'running' || (ids && !ids.includes(d.id))) continue;
    await tickDeployment(d, { hub, now, fetchFn, ctx });
    writeDeployment(d);
    out.push({ id: d.id, equity: d.equity, fills: d.lastTickFills ?? 0, error: d.lastError });
  }
  const recon = await reconcileTestnet(ctx, now);
  return Object.assign(out, { reconciliation: recon });
});

/**
 * The test exchange account must hold at least what the deployments say they hold:
 * per coin, the sum over deployments; in USDT, the deployments' cash. A deployment that
 * holds a coin the account is short of is paused, with a note. Returns the comparison.
 */
export async function reconcileTestnet(ctx, now = Date.now()) {
  const deps = listDeploymentRecords().filter((d) => d.mode === 'testnet' && d.status !== 'stopped');
  if (!deps.length) return null;
  let account;
  try {
    account = (await ctx.client().balances()).balances;
  } catch (e) {
    return { ok: false, error: e.message };
  }
  const want = {};
  for (const d of deps) {
    want.USDT = (want.USDT || 0) + d.cash;
    for (const p of Object.values(d.positions)) {
      const asset = p.symbol.replace(/USDT$/, '');
      want[asset] = (want[asset] || 0) + p.qty;
    }
  }
  const short = [];
  for (const [asset, qty] of Object.entries(want)) {
    const have = (account[asset]?.free ?? 0) + (account[asset]?.locked ?? 0);
    if (qty > have * 1.001 + 1e-8) short.push({ asset, deployments: qty, account: have });
  }
  for (const sh of short) {
    for (const d of deps) {
      const holds = sh.asset === 'USDT' ? d.cash > 0 : Object.values(d.positions).some((p) => p.symbol === `${sh.asset}USDT`);
      if (!holds || d.status !== 'running') continue;
      d.status = 'paused';
      note(d, now, `Paused: the deployments hold ${sh.deployments} ${sh.asset} but the test exchange account has ${sh.account}. Check the account, then resume.`);
      writeDeployment(d);
    }
  }
  return { ok: !short.length, short, checkedAt: now };
}

/** List view: everything but the long arrays, with a thinned curve for a sparkline. */
export function summarise(d) {
  const { recentFills, closedTrades, equityCurve, ...rest } = d;
  const stepN = Math.max(1, Math.ceil(equityCurve.length / 120));
  return {
    ...rest,
    positions: Object.values(d.positions).map((p) => ({ symbol: p.symbol, qty: p.qty, value: p.qty * (d.lastPrices[p.symbol] ?? 0), cost: p.cost, entryT: p.entryT })),
    returnPct: d.equity / d.capital - 1,
    closedCount: closedTrades.length,
    spark: equityCurve.filter((_, i) => i % stepN === 0 || i === equityCurve.length - 1),
  };
}
