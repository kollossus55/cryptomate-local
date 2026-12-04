// GENERATED FILE — DO NOT EDIT.
// Copied from /shared/trading by scripts/sync-shared.mjs.
// Edit the source in /shared/trading and re-run: npm run sync:functions
/**
 * V7 workbench storage: the trial log and saved backtest runs, under data/v7/.
 *
 *   trials.jsonl     one line per backtest the user runs, failures included, so the
 *                    D2 trial count stays honest: { ts, id, strategyId, tf, params,
 *                    from, to, sharpe, periodsPerYear, totalReturn, maxDrawdown, closedTrades }
 *   runs/<id>.json   the full saved run (summary, scorecard, thinned curve, last fills)
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { v7DataRoot } from './v7Bars.js';

const ID_RE = /^[a-z0-9_-]{6,80}$/;

export function newRunId(strategyId, now = Date.now()) {
  return `${strategyId}-${now}-${Math.random().toString(36).slice(2, 8)}`.toLowerCase();
}

export function readTrials() {
  const f = path.join(v7DataRoot(), 'trials.jsonl');
  if (!existsSync(f)) return [];
  return readFileSync(f, 'utf8').split('\n').filter(Boolean).flatMap((l) => {
    try { return [JSON.parse(l)]; } catch { return []; }
  });
}

export function appendTrial(trial) {
  mkdirSync(v7DataRoot(), { recursive: true });
  appendFileSync(path.join(v7DataRoot(), 'trials.jsonl'), `${JSON.stringify(trial)}\n`);
}

const runsDir = () => path.join(v7DataRoot(), 'runs');

export function saveRun(run) {
  if (!ID_RE.test(run.id)) throw new Error(`Bad run id ${run.id}`);
  mkdirSync(runsDir(), { recursive: true });
  const f = path.join(runsDir(), `${run.id}.json`);
  writeFileSync(`${f}.tmp`, JSON.stringify(run));
  renameSync(`${f}.tmp`, f);
  return run.id;
}

export function readRun(id) {
  if (!ID_RE.test(id || '')) throw new Error('Bad run id');
  const f = path.join(runsDir(), `${id}.json`);
  if (!existsSync(f)) return null;
  return JSON.parse(readFileSync(f, 'utf8'));
}

export function deleteRun(id) {
  if (!ID_RE.test(id || '')) throw new Error('Bad run id');
  const f = path.join(runsDir(), `${id}.json`);
  if (existsSync(f)) unlinkSync(f);
}

/** Saved runs, newest first, without curves and fills. */
export function listRuns(limit = 100) {
  if (!existsSync(runsDir())) return [];
  return readdirSync(runsDir()).filter((f) => f.endsWith('.json'))
    .flatMap((f) => {
      try {
        const r = JSON.parse(readFileSync(path.join(runsDir(), f), 'utf8'));
        return [{ id: r.id, ts: r.ts, strategyId: r.strategyId, strategyName: r.strategyName, tf: r.tf, params: r.params, risk: r.risk,
          summary: r.summary && { totalReturn: r.summary.totalReturn, sharpe: r.summary.sharpe, maxDrawdown: r.summary.maxDrawdown, closedTrades: r.summary.closedTrades, from: r.summary.from, to: r.summary.to },
          passed: r.scorecard?.passed ?? null }];
      } catch { return []; }
    })
    .sort((a, b) => b.ts - a.ts)
    .slice(0, limit);
}
