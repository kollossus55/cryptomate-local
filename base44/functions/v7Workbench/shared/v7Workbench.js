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
 *   venues                the 8 exchanges and their default fees
 *   deploy                starts paper deployments: one strategy on one or more exchanges
 *   deployments / deployment  list, or one with its fills
 *   pause / resume / stop / deleteDeployment
 *   tick                  runs every running deployment once (the scheduler calls this each minute)
 *   risk                  kill switch, real-money lock state, every deployment's limits
 *   kill / release        the kill switch; updateRisk changes one deployment's limits
 *   keys / saveKeys / deleteKeys   exchange API keys (stage 4: Binance test exchange only); never returns a secret
 *   binanceCheck          runs the step-by-step order check on the Binance test exchange
 *   customList / customSave / customDelete   the Strategy builder's own strategies (rules as data)
 *
 * Exchange actions use the Binance TEST exchange only in stage 4: free test money.
 *
 * Paper deployments read public candles, prices and books only.
 */
import { DEFAULT_HISTORY_DAYS, TF_MS, V7_TIMEFRAMES, loadV7Bars } from './v7Bars.js';
import { DEFAULT_COSTS, DEFAULT_RISK, RISK_BOUNDS, V6_TRIAL_COUNT, resolveSettings, runBacktest, scorecard, thinCurve } from './v7Backtest.js';
import { describeStrategies, getV7Strategy, resolveParams, warmupBars } from './v7Strategies.js';
import { appendTrial, deleteRun, listRuns, newRunId, readRun, readTrials, saveRun } from './v7Store.js';
import { createMarketHub } from './v6Exchanges.js';
import { createBinanceClient, runBinanceCheck } from './v7Binance.js';
import { deleteKeys, keyStatus, loadKeys, saveKeys } from './v7Keys.js';
import { CUSTOM_INDICATORS, CUSTOM_OPS, FIELD_LABELS, MAX_CUSTOM, deleteCustom, getCustom, readCustom, rulesText, saveCustom } from './v7Custom.js';
import {
  MIN_ORDER_USD, VENUES, createDeployments, readKill, setKill, updateRisk, deleteDeployment, listDeploymentRecords, readDeployment, readFills, setStatus, summarise, tickAll,
} from './v7Deploy.js';

// The same hub as the V6 functions when one exists, so backoff is shared across the process.
const HUB = Symbol.for('cryptomate.v6.hub');
function sharedHub() {
  const held = globalThis[HUB];
  if (held?.hub) return held.hub;
  const hub = createMarketHub({});
  globalThis[HUB] = { key: '', hub };
  return hub;
}

/** Settings for a deployment, from a saved run or given directly. */
function deployInput(body) {
  if (!body.runId) return body;
  const run = readRun(body.runId);
  if (!run) throw new Error('Saved backtest not found');
  return {
    ...body, strategyId: run.strategyId, params: run.params, tf: run.tf,
    risk: body.risk ?? run.risk, fromRun: run.id,
    // A builder strategy deploys the rules the backtest used, even if edited since.
    customDef: run.customDef ?? null,
  };
}

const DAY = 86400000;

function toTime(v, fallback) {
  if (v === undefined || v === null || v === '') return fallback;
  const t = typeof v === 'number' ? v : Date.parse(v);
  if (!Number.isFinite(t)) throw new Error(`Bad date ${v}`);
  return t;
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
    ts: now, id, strategyId: strategy.id, tf, params, risk, costs, from: s.from, to: s.to, venue,
    sharpe: Number.isFinite(s.sharpe) ? s.sharpe : null, periodsPerYear: s.periodsPerYear,
    totalReturn: s.totalReturn, maxDrawdown: s.maxDrawdown, closedTrades: s.closedTrades,
  };
  appendTrial(trial);
  const card = scorecard({ result, trials: readTrials(), ...args });

  const run = {
    id, ts: now, strategyId: strategy.id, strategyName: strategy.name, family: strategy.family,
    tf, venue, params, costs, risk, initialEquity,
    customDef: strategy.custom ? getCustom(strategy.id) : undefined,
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
  const hub = opts.hub || sharedHub();
  switch (body.action ?? 'tick') {
    case 'customList':
      return {
        strategies: readCustom().map((d) => ({ ...d, text: rulesText(d) })),
        indicators: CUSTOM_INDICATORS, ops: CUSTOM_OPS, fieldLabels: FIELD_LABELS, max: MAX_CUSTOM,
      };
    case 'customSave': {
      const def = saveCustom(body.strategy, { now: opts.now });
      return { strategy: { ...def, text: rulesText(def) } };
    }
    case 'customDelete':
      deleteCustom(body.id);
      return { deleted: body.id };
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
    case 'venues':
      return { venues: Object.entries(VENUES).map(([id, v]) => ({ id, ...v })), minOrderUsd: MIN_ORDER_USD };
    case 'deploy':
      return { deployments: (await createDeployments(deployInput(body), opts)).map(summarise) };
    case 'deployments':
      return { deployments: listDeploymentRecords().map(summarise) };
    case 'deployment': {
      const d = readDeployment(body.id);
      if (!d) throw new Error('Deployment not found');
      return { deployment: d, fills: readFills(d.id, 500) };
    }
    case 'pause':
      return { deployment: summarise(await setStatus(body.id, 'paused', { hub, clientFor: opts.clientFor, now: opts.now })) };
    case 'resume':
      return { deployment: summarise(await setStatus(body.id, 'running', { hub, clientFor: opts.clientFor, now: opts.now })) };
    case 'stop':
      return { deployment: summarise(await setStatus(body.id, 'stopped', { hub, clientFor: opts.clientFor, now: opts.now })) };
    case 'deleteDeployment':
      await deleteDeployment(body.id);
      return { deleted: body.id };
    case 'risk':
      return {
        kill: readKill(),
        // Set read-only by server/functionRuntime.js; missing means locked.
        realMoneyLocked: globalThis.__CRYPTOMATE_PAPER_LOCK__?.locked !== false,
        riskBounds: RISK_BOUNDS, defaults: DEFAULT_RISK,
        deployments: listDeploymentRecords().map(summarise),
      };
    case 'kill':
      return { kill: await setKill({ active: true, flatten: Boolean(body.flatten), reason: body.reason }, { hub, clientFor: opts.clientFor, now: opts.now }) };
    case 'release':
      return { kill: await setKill({ active: false }, { hub, clientFor: opts.clientFor, now: opts.now }) };
    case 'updateRisk':
      return { deployment: summarise(await updateRisk(body.id, body.risk || {}, { now: opts.now })) };
    case 'keys':
      return { keys: keyStatus() };
    case 'saveKeys':
      return { keys: saveKeys({ venue: body.venue, env: body.env, apiKey: body.apiKey, apiSecret: body.apiSecret }) };
    case 'deleteKeys':
      return { keys: deleteKeys({ venue: body.venue, env: body.env }) };
    case 'binanceCheck': {
      const client = opts.clientFor ? opts.clientFor('binance', 'testnet') : (() => {
        const k = loadKeys('binance', 'testnet');
        if (!k) throw new Error('Save a Binance test exchange key first');
        return createBinanceClient({ ...k, env: 'testnet' });
      })();
      const result = await runBinanceCheck(client, { symbol: body.symbol || 'BTCUSDT', quoteUsd: Math.min(100, Math.max(10, Number(body.quoteUsd) || 20)) });
      return { check: { ...result, env: 'testnet', at: opts.now ?? Date.now() } };
    }
    case 'tick': {
      const ticked = await tickAll({ hub, now: opts.now, fetchFn: opts.fetchFn, ids: body.ids, clientFor: opts.clientFor });
      const fills = ticked.reduce((a, t) => a + t.fills, 0);
      const errors = ticked.filter((t) => t.error);
      // The scheduler writes logLine to the server log; quiet unless something happened.
      const logLine = fills || errors.length ? `${ticked.length} running, ${fills} paper fills${errors.length ? `, errors: ${errors.map((e) => `${e.id}: ${e.error}`).join('; ')}` : ''}` : undefined;
      const recon = ticked.reconciliation;
      return { ticked: [...ticked], reconciliation: recon, logLine: logLine || (recon && !recon.ok ? `test exchange reconciliation: ${recon.error || recon.short.map((x) => `${x.asset} short`).join(', ')}` : undefined) };
    }
    default:
      throw new Error(`Unknown action ${body.action}`);
  }
}
