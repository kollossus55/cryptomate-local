// GENERATED FILE — DO NOT EDIT.
// Copied from /shared/trading by scripts/sync-shared.mjs.
// Edit the source in /shared/trading and re-run: npm run sync:functions
/**
 * V7 backtester and scorecard (docs/rebuild/v7-plan.md, phase 1).
 *
 * One bar T, in this order:
 *   1. orders decided at the previous close fill at T's open (sells first), with fee
 *      and slippage; buys are limited to the cash there is
 *   2. stop-loss / take-profit, if set, are checked against T's low and high (the stop
 *      first when both are touched, the cautious reading); a gap through the level
 *      fills at the open
 *   3. equity is marked at T's close
 *   4. the drawdown floor, if set, sells everything at the next open and stops trading
 *   5. the strategy decides at T's close, seeing bars up to T only
 *
 * After a stop or take-profit the coin is not bought again until the strategy's own
 * target for it has gone back to zero, so a stop is not undone on the next bar.
 *
 * The scorecard runs the old V6 pass tests D1-D8 as INFORMATION: nothing here blocks
 * a strategy from being paper traded or deployed (user decision, 2026-12-04).
 */
import { bootstrapCI, cagr, calmar, deflatedSharpe, maxDrawdown, psr, returnsFromEquity, sharpe, sortino, trialStats } from './v6Stats.js';
import { PERIODS_PER_YEAR, TF_MS } from './v7Bars.js';
import { getV7Strategy, resolveParams } from './v7Strategies.js';

export const DEFAULT_COSTS = Object.freeze({ feePct: 0.001, slipPct: 0.0005 });
/**
 * Risk settings, all chosen by the user (0 = off). V7 widened these on purpose (user decision,
 * 2026-12-04): no V6 hard ceilings, only the bounds that keep the numbers meaningful.
 *   stopLossPct     sell a coin this far below its average cost
 *   takeProfitPct   sell a coin this far above its average cost
 *   maxPositionPct  most of the account in one coin
 *   floorPct        account this far below its start: sell everything and stop for good
 *   dailyLossPct    account this far below where the UTC day began: sell everything, no buys until tomorrow
 *   maxOrderUsd     largest single buy, in dollars
 *   maxHoldBars     time exit: sell a coin once it has been held this many bars (0 = off).
 *                   Like a stop, the coin is not bought again until the strategy's signal resets.
 */
export const DEFAULT_RISK = Object.freeze({ stopLossPct: 0, takeProfitPct: 0, maxPositionPct: 1, floorPct: 0, dailyLossPct: 0, maxOrderUsd: 0, maxHoldBars: 0 });
export const RISK_BOUNDS = Object.freeze({
  stopLossPct: [0, 0.9], takeProfitPct: [0, 10], maxPositionPct: [0.01, 1], floorPct: [0, 0.95], dailyLossPct: [0, 0.9], maxOrderUsd: [0, 1e7], maxHoldBars: [0, 10000],
});
/** V6 research trials (docs/rebuild, frozen 2026-11-16). V7 backtests add to this. */
export const V6_TRIAL_COUNT = 524;
const DUST_USD = 0.01;

const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);

/** Costs and risk settings checked and clamped; the defaults fill gaps. */
export function resolveSettings({ costs = {}, risk = {} } = {}) {
  const clamp = (v, lo, hi, d) => Math.min(hi, Math.max(lo, num(v, d)));
  return {
    costs: {
      feePct: clamp(costs.feePct, 0, 0.01, DEFAULT_COSTS.feePct),
      slipPct: clamp(costs.slipPct, 0, 0.02, DEFAULT_COSTS.slipPct),
    },
    risk: Object.fromEntries(Object.entries(RISK_BOUNDS).map(([k, [lo, hi]]) => {
      const v = clamp(risk[k], lo, hi, DEFAULT_RISK[k]);
      return [k, k === 'maxHoldBars' ? Math.round(v) : v];
    })),
  };
}

/**
 * A strategy's raw targets turned into weights the account will hold: negatives become 0,
 * each coin is capped at maxPositionPct, the total is scaled to at most 1, and a coin
 * stopped out (in `blocked`) stays at 0 until the strategy's own target for it is 0,
 * which also unblocks it. Mutates `blocked`. Shared by backtests and deployments.
 */
export function targetWeights({ targets, traded, blocked, maxPositionPct = 1 }) {
  const w = {};
  let sum = 0;
  for (const s of traded) {
    const raw = Math.max(0, num(targets[s], 0));
    if (raw === 0) blocked.delete(s);
    w[s] = blocked.has(s) ? 0 : Math.min(maxPositionPct, raw);
    sum += w[s];
  }
  if (sum > 1) for (const s of traded) w[s] /= sum;
  return w;
}

/**
 * Coins whose holding should change: a target of 0 with something held, or a target
 * that differs from the current weight by at least minTradePct of equity. Sells first.
 * @returns {{ symbol, w, diff }[]} diff in quote currency, negative to sell
 */
export function ordersFor({ weights, values, equity, minTradePct = 0.01 }) {
  const out = [];
  for (const [s, target] of Object.entries(weights)) {
    const value = values.get(s) ?? 0;
    const cur = equity > 0 ? value / equity : 0;
    if ((target === 0 && value > 0) || (target > 0 && Math.abs(target - cur) >= minTradePct)) {
      out.push({ symbol: s, w: target, diff: target * equity - value });
    }
  }
  return out.sort((a, b) => a.diff - b.diff);
}

/**
 * @param {object} a
 * @param {object} a.strategy from v7Strategies
 * @param {object} a.params already resolved (resolveParams)
 * @param {Map<string, object[]>} a.bars closed bars per symbol, oldest first; may start
 *   before `from` so indicators are warm when trading starts
 * @param {string} a.tf
 */
export function runBacktest({
  strategy, params, bars, tf, from = -Infinity, to = Infinity, initialEquity = 10000,
  costs = DEFAULT_COSTS, risk = DEFAULT_RISK, costMultiplier = 1, minTradePct = 0.01,
}) {
  const ms = TF_MS[tf];
  if (!ms) throw new Error(`Unsupported timeframe ${tf}`);
  if (!strategy.timeframes.includes(tf)) throw new Error(`${strategy.name} does not run on ${tf}`);
  const ppy = PERIODS_PER_YEAR[tf];
  const traded = params.symbols.filter((s) => bars.get(s)?.length);
  if (!traded.length) throw new Error('None of the chosen coins has price history');
  const symbols = [...new Set([...traded, ...strategy.extraSymbols(params).filter((s) => bars.get(s)?.length)])];
  const series = new Map(symbols.map((s) => [s, bars.get(s).filter((b) => b.t <= to)]));
  const prep = strategy.prepare(series, params, { periodsPerYear: ppy, tf });

  const timeSet = new Set();
  for (const s of traded) for (const b of series.get(s)) timeSet.add(b.t);
  const times = [...timeSet].sort((a, b) => a - b);
  let start = times.findIndex((t) => t >= from);
  if (start < 0 || times.length - start < 2) throw new Error('The date range covers fewer than two bars');

  const fee = costs.feePct * costMultiplier;
  const slip = costs.slipPct * costMultiplier;
  const ptr = new Map(symbols.map((s) => [s, -1]));
  const idx = (s) => ptr.get(s) ?? -1;
  const pos = new Map(); // symbol -> { qty, cost, entryT, pnl }
  const lastClose = new Map();
  const pending = new Map(); // symbol -> { w, equity }
  const blocked = new Set();
  const fills = [];
  const closed = [];
  const bySymbol = Object.fromEntries(traded.map((s) => [s, 0]));
  const byYear = {};
  const curve = [];
  let cash = initialEquity;
  let stoppedAt = null;
  let day = null, dayStart = initialEquity, haltedDay = null, dailyStops = 0, prevEquity = initialEquity;
  let feesPaid = 0, slipPaid = 0, tradedNotional = 0, investedSum = 0;

  const yearOf = (t) => new Date(t).getUTCFullYear();
  const equityNow = () => {
    let e = cash;
    for (const [s, p] of pos) e += p.qty * (lastClose.get(s) ?? 0);
    return e;
  };
  const book = (t, s, amount) => {
    bySymbol[s] = (bySymbol[s] ?? 0) + amount;
    byYear[yearOf(t)] = (byYear[yearOf(t)] ?? 0) + amount;
  };

  function sell(t, s, qty, base, reason) {
    const p = pos.get(s);
    if (!p || !(qty > 0)) return;
    qty = Math.min(qty, p.qty);
    const price = base * (1 - slip);
    const gross = qty * price;
    const f = gross * fee;
    const basis = p.cost * (qty / p.qty);
    const pnl = gross - f - basis;
    cash += gross - f;
    feesPaid += f; slipPaid += qty * base * slip; tradedNotional += gross;
    p.qty -= qty; p.cost -= basis; p.pnl += pnl;
    book(t, s, pnl);
    fills.push({ t, symbol: s, side: 'sell', qty, price, fee: f, pnl, reason });
    if (p.qty * base < DUST_USD) {
      closed.push({ symbol: s, entryT: p.entryT, exitT: t, pnl: p.pnl, returnPct: p.spent > 0 ? p.pnl / p.spent : 0, reason });
      pos.delete(s);
    }
  }

  function buy(t, s, notional, base, reason) {
    const spend = Math.min(notional, cash / (1 + fee), risk.maxOrderUsd > 0 ? risk.maxOrderUsd : Infinity);
    if (!(spend >= 1)) return;
    const price = base * (1 + slip);
    const qty = spend / price;
    const f = spend * fee;
    cash -= spend + f;
    if (cash < 0 && cash > -1e-6) cash = 0; // floating-point crumbs from spending it all
    feesPaid += f; slipPaid += qty * base * slip; tradedNotional += spend;
    const p = pos.get(s) || { qty: 0, cost: 0, entryT: t, pnl: 0, spent: 0 };
    p.qty += qty; p.cost += spend + f; p.spent += spend + f;
    pos.set(s, p);
    fills.push({ t, symbol: s, side: 'buy', qty, price, fee: f, pnl: 0, reason });
  }

  for (let k = 0; k < times.length; k++) {
    const T = times[k];
    const opened = new Set();
    for (const s of symbols) {
      const arr = series.get(s);
      let i = ptr.get(s);
      while (i + 1 < arr.length && arr[i + 1].t <= T) i++;
      if (i !== ptr.get(s)) { ptr.set(s, i); if (arr[i].t === T) opened.add(s); }
    }
    if (k < start) {
      for (const s of opened) lastClose.set(s, series.get(s)[idx(s)].c);
      continue;
    }

    // 1. fills at the open, sells first
    const orders = [...pending].filter(([s]) => opened.has(s)).map(([s, o]) => {
      const bar = series.get(s)[idx(s)];
      const cur = (pos.get(s)?.qty ?? 0) * bar.o;
      return { s, o, bar, diff: o.w * o.equity - cur };
    }).sort((a, b) => a.diff - b.diff);
    for (const { s, o, bar, diff } of orders) {
      pending.delete(s);
      const reason = o.reason || 'signal';
      if (o.w === 0) sell(T, s, pos.get(s)?.qty ?? 0, bar.o, reason);
      else if (diff < 0) sell(T, s, -diff / bar.o, bar.o, reason);
      else if (diff > 0) buy(T, s, diff, bar.o, reason);
    }

    // 2. stop-loss / take-profit inside the bar
    for (const s of opened) {
      const p = pos.get(s);
      if (!p) continue;
      const bar = series.get(s)[idx(s)];
      const entry = p.cost / p.qty;
      if (risk.stopLossPct > 0 && bar.l <= entry * (1 - risk.stopLossPct)) {
        sell(T, s, p.qty, Math.min(bar.o, entry * (1 - risk.stopLossPct)), 'stop-loss');
        blocked.add(s);
      } else if (risk.takeProfitPct > 0 && bar.h >= entry * (1 + risk.takeProfitPct)) {
        sell(T, s, p.qty, Math.max(bar.o, entry * (1 + risk.takeProfitPct)), 'take-profit');
        blocked.add(s);
      }
    }

    // 3. mark at the close
    for (const s of opened) lastClose.set(s, series.get(s)[idx(s)].c);
    const equity = equityNow();
    curve.push({ t: T, equity });
    const today = Math.floor(T / 86400000);
    if (today !== day) { day = today; dayStart = prevEquity; }
    prevEquity = equity;
    investedSum += equity > 0 ? (equity - cash) / equity : 0;

    // 4. drawdown floor
    if (stoppedAt == null && risk.floorPct > 0 && equity <= initialEquity * (1 - risk.floorPct)) {
      stoppedAt = T;
      pending.clear();
      for (const s of pos.keys()) pending.set(s, { w: 0, equity, reason: 'drawdown floor' });
    }

    // 4b. daily loss stop: sell everything, no buys for the rest of the UTC day
    if (stoppedAt == null && risk.dailyLossPct > 0 && haltedDay !== day && equity <= dayStart * (1 - risk.dailyLossPct)) {
      haltedDay = day;
      dailyStops++;
      pending.clear();
      for (const s of pos.keys()) pending.set(s, { w: 0, equity, reason: 'daily loss stop' });
      continue;
    }

    // 4c. time exit: held maxHoldBars bars at this close -> sell at the next open
    const timedOut = new Set();
    if (stoppedAt == null && risk.maxHoldBars > 0) {
      for (const [s, p] of pos) {
        if (T - p.entryT >= (risk.maxHoldBars - 1) * ms) {
          pending.set(s, { w: 0, equity, reason: 'time exit' });
          blocked.add(s);
          timedOut.add(s);
        }
      }
    }

    // 5. decide at the close (nothing decided at the last bar could fill)
    if (stoppedAt != null || k === times.length - 1) continue;
    const ctx = {
      t: T, step: k - start, tf, params, prep, idx,
      held: (s) => (pos.get(s)?.qty ?? 0) > 0,
      // The coin's share of the account at this close, 0..1.
      weight: (s) => (equity > 0 ? ((pos.get(s)?.qty ?? 0) * (lastClose.get(s) ?? 0)) / equity : 0),
      equity,
    };
    const targets = strategy.decide(ctx);
    if (!targets) continue;
    const weights = targetWeights({ targets, traded, blocked, maxPositionPct: risk.maxPositionPct });
    const values = new Map(traded.map((s) => [s, (pos.get(s)?.qty ?? 0) * (lastClose.get(s) ?? 0)]));
    const changes = new Set(ordersFor({ weights, values, equity, minTradePct }).map((o) => o.symbol));
    const halted = haltedDay === day;
    for (const s of traded) {
      if (timedOut.has(s)) continue;
      // While the daily stop is on, only sells go through.
      if (changes.has(s) && !(halted && weights[s] * equity > (values.get(s) ?? 0))) pending.set(s, { w: weights[s], equity });
      else if (!halted || !pending.get(s)?.reason) pending.delete(s);
    }
  }

  // Open positions count at their last close: unrealised P&L goes to the coin and the last year.
  const lastT = curve.at(-1).t;
  const open = [];
  for (const [s, p] of pos) {
    const value = p.qty * (lastClose.get(s) ?? 0);
    const unrealised = value - p.cost;
    book(lastT, s, unrealised);
    open.push({ symbol: s, qty: p.qty, value, unrealised, entryT: p.entryT });
  }

  const finalEquity = curve.at(-1).equity;
  const rets = returnsFromEquity(curve);
  const profit = finalEquity - initialEquity;
  const top = (o) => {
    const e = Object.entries(o).sort((a, b) => b[1] - a[1])[0];
    return e && profit > 0 ? { key: e[0], share: Math.max(0, e[1]) / profit } : { key: null, share: null };
  };
  const years = (curve.length - 1) / ppy;
  const wins = closed.filter((c) => c.pnl > 0).length;
  const topCoin = top(bySymbol), topYear = top(byYear);
  return {
    curve, fills, closedTrades: closed, open, returns: rets, stoppedAt,
    summary: {
      tf, periodsPerYear: ppy, bars: curve.length, from: curve[0].t, to: lastT, years,
      initialEquity, finalEquity, profit, totalReturn: finalEquity / initialEquity - 1,
      cagr: cagr(curve, ppy), sharpe: sharpe(rets, ppy), sortino: sortino(rets, ppy),
      maxDrawdown: maxDrawdown(curve), calmar: calmar(curve, ppy),
      closedTrades: closed.length, openPositions: open.length, fills: fills.length,
      winRate: closed.length ? wins / closed.length : null,
      avgTradePct: closed.length ? closed.reduce((a, c) => a + c.returnPct, 0) / closed.length : null,
      feesPaid, slippagePaid: slipPaid, costsPaid: feesPaid + slipPaid,
      turnoverPerYear: years > 0 ? tradedNotional / initialEquity / years : 0,
      avgInvested: investedSum / curve.length,
      stopLosses: closed.filter((c) => c.reason === 'stop-loss').length,
      takeProfits: closed.filter((c) => c.reason === 'take-profit').length,
      floorHit: stoppedAt, dailyStops, timeExits: fills.filter((f) => f.reason === 'time exit').length,
      profitBySymbol: bySymbol, profitByYear: byYear,
      topCoin: topCoin.key, topCoinShare: topCoin.share, topYear: topYear.key, topYearShare: topYear.share,
    },
  };
}

/** Neighbouring settings one step either side, for the D6 plateau check. At most `limit`. */
export function neighbours(strategy, params, limit = 8) {
  const out = [];
  for (const [k, p] of Object.entries(strategy.params)) {
    if ((p.type !== 'int' && p.type !== 'number') || !(p.step > 0)) continue;
    if (p.when && !params[p.when]) continue; // switched off: nudging it changes nothing
    for (const dir of [-1, 1]) {
      const v = +(params[k] + dir * p.step).toFixed(6);
      if (v < p.min || v > p.max) continue;
      out.push({ ...params, [k]: v, __changed: `${k} ${v}` });
    }
  }
  return out.slice(0, limit);
}

const fx = (x, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : '—');
const pc = (x) => (Number.isFinite(x) ? `${(x * 100).toFixed(1)}%` : '—');

/**
 * The D1-D8 checks as information. Runs the strategy again at 2x costs, buy-and-hold on
 * the same coins, and each neighbouring setting.
 * @param {object} a  same arguments as runBacktest, plus `result` (the main run) and
 *   `trials` (every V7 trial logged so far, this one included)
 */
export function scorecard({ result, trials = [], ...args }) {
  const s = result.summary;
  const ppy = s.periodsPerYear;
  const row = (id, label, pass, value, need, detail = '') => ({ id, label, pass: Boolean(pass), value, need, detail });

  const blockLen = Math.max(5, Math.min(500, Math.round(20 * ppy / 365)));
  const ci = bootstrapCI(result.returns, (r) => sharpe(r, ppy), { n: 1000, blockLen, alpha: 0.10, seed: 1 });

  const trialCount = V6_TRIAL_COUNT + trials.length;
  const ts = trialStats(trials, ppy);
  const known = trials.filter((t) => Number.isFinite(t.sharpe)).length >= 2 && ts.trialSRVariance > 0;
  const dsr = known ? deflatedSharpe(result.returns, trialCount, ts.trialSRVariance) : psr(result.returns, 0);

  const stressed = runBacktest({ ...args, costMultiplier: 2 }).summary;
  const bench = runBacktest({ ...args, strategy: getV7Strategy('buy_hold'), params: resolveParams(getV7Strategy('buy_hold'), { symbols: args.params.symbols }), risk: DEFAULT_RISK }).summary;
  const near = neighbours(args.strategy, args.params).map((p) => {
    const { __changed, ...params } = p;
    try { return { changed: __changed, sharpe: runBacktest({ ...args, params }).summary.sharpe }; } catch { return { changed: __changed, sharpe: NaN }; }
  });

  const slow = args.strategy.slowAllocator;
  const d4v = slow ? s.fills : s.closedTrades;
  const d4n = slow ? 30 : 100;
  const worst = near.length ? Math.min(...near.map((n) => n.sharpe)) : NaN;
  const profitable = s.profit > 0;

  const checks = [
    row('D1', 'Risk-adjusted return', s.sharpe >= 0.8 && ci.lo > 0, `Sharpe ${fx(s.sharpe)}, 90% range ${fx(ci.lo)} to ${fx(ci.hi)}`, 'Sharpe at least 0.80 and the range above 0'),
    row('D2', 'Survives the number of strategies tried', dsr >= 0.9, `${(dsr * 100).toFixed(0)}% probability`, 'at least 90%',
      known ? `${trialCount} trials (${V6_TRIAL_COUNT} V6 + ${trials.length} V7)` : `${trialCount} trials; too few V7 results yet to measure their spread, so this is the plain probability that the Sharpe is above 0`),
    row('D3', 'Worst drawdown', s.maxDrawdown <= 0.30, pc(s.maxDrawdown), '30% or less'),
    row('D4', 'Enough trades to judge', d4v >= d4n, `${d4v} ${slow ? 'fills' : 'closed trades'}`, `at least ${d4n}`),
    row('D5', 'Still profitable at double costs', stressed.totalReturn > 0, pc(stressed.totalReturn), 'above 0'),
    row('D6', 'Nearby settings work too', near.length > 0 && s.sharpe > 0 && worst >= 0.5 * s.sharpe,
      near.length ? `worst neighbour Sharpe ${fx(worst)} vs ${fx(s.sharpe)}` : 'no adjustable settings', 'every neighbour at least half the Sharpe',
      near.map((n) => `${n.changed}: ${fx(n.sharpe)}`).join(', ')),
    row('D7', 'Profit not from one coin or one year', profitable && s.topCoinShare <= 0.35 && s.topYearShare <= 0.60,
      profitable ? `${s.topCoin?.replace('USDT', '')} ${pc(s.topCoinShare)}, ${s.topYear} ${pc(s.topYearShare)}` : 'no profit', 'coin 35% or less, year 60% or less'),
    row('D8', 'Beats buy-and-hold of the same coins', s.calmar > bench.calmar || s.sharpe > bench.sharpe,
      `Calmar ${fx(s.calmar)} vs ${fx(bench.calmar)}, Sharpe ${fx(s.sharpe)} vs ${fx(bench.sharpe)}`, 'better Calmar or Sharpe'),
  ];
  return {
    informationOnly: true,
    passed: checks.filter((c) => c.pass).length,
    checks,
    benchmark: { totalReturn: bench.totalReturn, sharpe: bench.sharpe, maxDrawdown: bench.maxDrawdown, calmar: bench.calmar },
    stressed: { totalReturn: stressed.totalReturn, sharpe: stressed.sharpe },
    notes: [
      'Information only: these checks do not stop a strategy from being paper traded or deployed.',
      'One backtest over the whole range with settings you chose, so results are optimistic compared with a walk-forward test.',
      'The coin list is chosen today, so coins that collapsed or were delisted in the past are missing (survivorship bias).',
    ],
  };
}

/** Thins a curve to at most n points for storage and charts, keeping the last point. */
export function thinCurve(curve, n = 1500) {
  if (curve.length <= n) return curve.map((p) => ({ t: p.t, equity: +p.equity.toFixed(2) }));
  const stepN = curve.length / n;
  const out = [];
  for (let i = 0; i < n; i++) out.push(curve[Math.floor(i * stepN)]);
  out.push(curve.at(-1));
  return out.map((p) => ({ t: p.t, equity: +p.equity.toFixed(2) }));
}
