// GENERATED FILE — DO NOT EDIT.
// Copied from /shared/trading by scripts/sync-shared.mjs.
// Edit the source in /shared/trading and re-run: npm run sync:functions
/**
 * V7 workbench actions, called by base44/functions/v7Workbench (docs/rebuild/v7-plan.md).
 * Kept here, not in the function, so tests can drive it with a fake fetch and a temp folder.
 *
 * Actions:
 *   strategies            the library, timeframes, defaults and the trial count
 *   backtest              runs one backtest with its scorecard, logs the trial, saves the run
 *   runs / run / deleteRun saved runs
 *
 * Read-only towards the exchanges (public candles only) and never places an order.
 */
import { DEFAULT_HISTORY_DAYS, TF_MS, V7_TIMEFRAMES, loadV7Bars } from './v7Bars.js';
import { DEFAULT_COSTS, DEFAULT_RISK, V6_TRIAL_COUNT, resolveSettings, runBacktest, scorecard, thinCurve } from './v7Backtest.js';
import { describeStrategies, getV7Strategy, resolveParams } from './v7Strategies.js';
import { appendTrial, deleteRun, listRuns, newRunId, readRun, readTrials, saveRun } from './v7Store.js';

const DAY = 86400000;

function toTime(v, fallback) {
  if (v === undefined || v === null || v === '') return fallback;
  const t = typeof v === 'number' ? v : Date.parse(v);
  if (!Number.isFinite(t)) throw new Error(`Bad date ${v}`);
  return t;
}

/** Bars of warmup before `from`: the longest length-type setting, plus a margin. */
function warmupBars(strategy, params) {
  let n = 0;
  for (const [k, p] of Object.entries(strategy.params)) if (p.type === 'int') n = Math.max(n, params[k]);
  return n + 5;
}

export async function backtestAction(body, { now = Date.now(), fetchFn } = {}) {
  const strategy = getV7Strategy(body.strategyId);
  const tf = body.tf || strategy.defaultTimeframe;
  if (!V7_TIMEFRAMES.includes(tf)) throw new Error(`Unsupported timeframe ${tf}`);
  if (!strategy.timeframes.includes(tf)) throw new Error(`${strategy.name} does not run on ${tf}`);
  const params = resolveParams(strategy, body.params || {});
  const { costs, risk } = resolveSettings({ costs: body.costs, risk: body.risk });
  const ms = TF_MS[tf];
  const to = Math.min(toTime(body.to, now), now);
  const from = toTime(body.from, to - Math.min(365, DEFAULT_HISTORY_DAYS[tf]) * DAY);
  if (!(from < to)) throw new Error('The start date must be before the end date');
  if ((to - from) / ms > 200000) throw new Error('That range is too long for this timeframe: pick a shorter range or a longer timeframe');
  const initialEquity = Math.min(1e9, Math.max(10, Number(body.initialEquity) || 10000));
  const venue = body.venue || 'binance';

  const symbols = [...new Set([...params.symbols, ...strategy.extraSymbols(params)])];
  const loadFrom = from - warmupBars(strategy, params) * ms;
  const { bars, errors } = await loadV7Bars({ symbols, tf, from: loadFrom, to, venue, now, fetchFn });
  const missing = params.symbols.filter((s) => !bars.has(s));
  if (missing.length === params.symbols.length) {
    throw new Error(`No price history for ${missing.join(', ')}${Object.keys(errors).length ? `: ${Object.values(errors)[0]}` : ''}`);
  }

  const args = { strategy, params, bars, tf, from, to, initialEquity, costs, risk };
  const result = runBacktest(args);
  const s = result.summary;
  const id = newRunId(strategy.id, now);
  const trial = {
    ts: now, id, strategyId: strategy.id, tf, params, risk, from: s.from, to: s.to, venue,
    sharpe: Number.isFinite(s.sharpe) ? s.sharpe : null, periodsPerYear: s.periodsPerYear,
    totalReturn: s.totalReturn, maxDrawdown: s.maxDrawdown, closedTrades: s.closedTrades,
  };
  appendTrial(trial);
  const card = scorecard({ result, trials: readTrials(), ...args });

  const run = {
    id, ts: now, strategyId: strategy.id, strategyName: strategy.name, family: strategy.family,
    tf, venue, params, costs, risk, initialEquity,
    summary: s, scorecard: card,
    curve: thinCurve(result.curve),
    fills: result.fills.slice(-500),
    closedTrades: result.closedTrades.slice(-500),
    open: result.open,
    warnings: [
      ...missing.map((m) => `${m}: no price history in range, left out`),
      ...Object.entries(errors).filter(([k]) => !missing.includes(k)).map(([k, e]) => `${k}: ${e} (used the cached bars)`),
    ],
    trialCount: V6_TRIAL_COUNT + readTrials().length,
  };
  saveRun(run);
  return run;
}

export async function handleWorkbench(body = {}, opts = {}) {
  switch (body.action) {
    case 'strategies':
      return {
        strategies: describeStrategies(), timeframes: V7_TIMEFRAMES,
        defaults: { costs: DEFAULT_COSTS, risk: DEFAULT_RISK, initialEquity: 10000, historyDays: DEFAULT_HISTORY_DAYS },
        trialCount: V6_TRIAL_COUNT + readTrials().length, v6TrialCount: V6_TRIAL_COUNT,
      };
    case 'backtest':
      return { run: await backtestAction(body, opts) };
    case 'runs':
      return { runs: listRuns(Math.min(500, Number(body.limit) || 100)) };
    case 'run': {
      const run = readRun(body.id);
      if (!run) throw new Error('Run not found');
      return { run };
    }
    case 'deleteRun':
      deleteRun(body.id);
      return { deleted: body.id };
    default:
      throw new Error(`Unknown action ${body.action}`);
  }
}
