// GENERATED FILE — DO NOT EDIT.
// Copied from /shared/trading by scripts/sync-shared.mjs.
// Edit the source in /shared/trading and re-run: npm run sync:functions
/**
 * V7 user-built strategies (the Strategy builder page).
 *
 * A custom strategy is DATA, never code: a list of buy rules and sell rules, each
 * "indicator  comparison  number-or-indicator", checked here against a fixed catalogue
 * and compiled into an ordinary V7 strategy. Nothing the user types is ever executed.
 *
 * Stored in data/v7/custom-strategies.json as a list of
 *   { id, name, description, symbols, buy: { match, conds }, sell: { match, conds }, createdAt, updatedAt }
 * where a condition is { left: Operand, op, right: Operand } and an Operand is
 *   { ind: 'rsi', len: 14 }  (an indicator with its settings)   or   { num: 30 }.
 *
 * Every number in the rules is also exposed as a strategy setting (e.g. "Buy 1: RSI
 * length"), so the Workbench can adjust it and the scorecard can nudge it.
 *
 * Rules: buy a coin when the buy rules match (all of them, or any one). Sell when the sell
 * rules match; with no sell rules, sell once the buy rules stop matching. Equal weight per
 * coin. Deployments keep a copy of the rules they started with (d.customDef), so editing
 * or deleting a strategy never changes a running deployment.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { v7DataRoot } from './v7Bars.js';
import {
  DEFAULT_SYMBOLS, atr, defineV7Strategy, ema, emaFinite, priorMax, priorMin, roc, rollingStd, rsi, sessionVwap, setStrategySource, sma,
} from './v7Strategies.js';

// ---------- catalogue ----------

/** Indicators the builder offers. fields: the settings each needs, with defaults. short: name in rule text. */
export const CUSTOM_INDICATORS = Object.freeze({
  close: { label: 'Close', short: 'close', fields: {} },
  open: { label: 'Open', short: 'open', fields: {} },
  high: { label: 'High', short: 'high', fields: {} },
  low: { label: 'Low', short: 'low', fields: {} },
  volume: { label: 'Volume', short: 'volume', fields: {} },
  sma: { label: 'SMA (simple average)', short: 'SMA', fields: { len: 20 } },
  ema: { label: 'EMA (exponential average)', short: 'EMA', fields: { len: 20 } },
  rsi: { label: 'RSI', short: 'RSI', fields: { len: 14 } },
  macd: { label: 'MACD line', short: 'MACD', fields: { fast: 12, slow: 26 } },
  macd_signal: { label: 'MACD signal line', short: 'MACD signal', fields: { fast: 12, slow: 26, signal: 9 } },
  macd_hist: { label: 'MACD histogram', short: 'MACD histogram', fields: { fast: 12, slow: 26, signal: 9 } },
  bb_upper: { label: 'Bollinger upper band', short: 'upper band', fields: { len: 20, mult: 2 } },
  bb_mid: { label: 'Bollinger middle band', short: 'middle band', fields: { len: 20 } },
  bb_lower: { label: 'Bollinger lower band', short: 'lower band', fields: { len: 20, mult: 2 } },
  atr: { label: 'ATR (average true range)', short: 'ATR', fields: { len: 14 } },
  roc: { label: 'Rate of change (%)', short: 'ROC%', fields: { len: 10 } },
  highest: { label: 'Highest high of the previous N bars', short: 'highest high', fields: { len: 20 } },
  lowest: { label: 'Lowest low of the previous N bars', short: 'lowest low', fields: { len: 20 } },
  vwap: { label: "Day's VWAP (from midnight UTC)", short: 'VWAP', fields: {} },
});

export const FIELD_LABELS = Object.freeze({ len: 'length', fast: 'fast length', slow: 'slow length', signal: 'signal length', mult: 'width (std devs)' });

export const CUSTOM_OPS = Object.freeze({
  '>': 'is above',
  '<': 'is below',
  '>=': 'is at or above',
  '<=': 'is at or below',
  crosses_above: 'crosses above',
  crosses_below: 'crosses below',
});

export const MAX_CUSTOM = 100;
const MAX_CONDS = 10;

// ---------- validation ----------

const bad = (msg) => { throw new Error(msg); };

function cleanOperand(o, where, allowNumber) {
  if (o && o.num !== undefined && o.ind === undefined) {
    if (!allowNumber) bad(`${where}: the left side must be an indicator`);
    const n = Number(o.num);
    if (o.num === '' || !Number.isFinite(n) || Math.abs(n) > 1e9) bad(`${where}: not a usable number`);
    return { num: n };
  }
  const spec = CUSTOM_INDICATORS[o?.ind];
  if (!spec) bad(`${where}: unknown indicator ${o?.ind}`);
  const out = { ind: o.ind };
  for (const [f, d] of Object.entries(spec.fields)) {
    const v = o[f] === undefined || o[f] === '' ? d : Number(o[f]);
    if (f === 'mult') {
      if (!(v >= 0.1 && v <= 10)) bad(`${where}: ${FIELD_LABELS[f]} must be 0.1 to 10`);
    } else if (!(Number.isInteger(v) && v >= 1 && v <= 1000)) {
      bad(`${where}: ${spec.short} ${FIELD_LABELS[f]} must be a whole number from 1 to 1000`);
    }
    out[f] = v;
  }
  if (spec.fields.fast !== undefined && !(out.fast < out.slow)) bad(`${where}: MACD fast length must be shorter than slow`);
  return out;
}

function cleanGroup(g, label, required) {
  const match = g?.match === 'any' ? 'any' : 'all';
  const conds = Array.isArray(g?.conds) ? g.conds : [];
  if (required && !conds.length) bad(`Add at least one ${label} rule`);
  if (conds.length > MAX_CONDS) bad(`At most ${MAX_CONDS} ${label} rules`);
  return {
    match,
    conds: conds.map((c, i) => {
      const where = `${label[0].toUpperCase()}${label.slice(1)} rule ${i + 1}`;
      if (!CUSTOM_OPS[c?.op]) bad(`${where}: unknown comparison ${c?.op}`);
      return { left: cleanOperand(c.left, where, false), op: c.op, right: cleanOperand(c.right, where, true) };
    }),
  };
}

const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 30) || 'strategy';

/** Checks and normalises a definition from the UI. Throws a plain message on anything invalid. */
export function validateCustom(input, { now = Date.now(), existing = [] } = {}) {
  const name = String(input?.name ?? '').trim();
  if (name.length < 2 || name.length > 60) bad('Give the strategy a name of 2 to 60 characters');
  const symbols = [...new Set((Array.isArray(input.symbols) ? input.symbols : String(input.symbols || '').split(/[\s,]+/))
    .map((x) => String(x).trim().toUpperCase()).filter(Boolean).map((x) => (x.endsWith('USDT') ? x : `${x}USDT`))
    .filter((x) => /^[A-Z0-9]{2,20}USDT$/.test(x)))].slice(0, 30);
  let id = input.id;
  if (id !== undefined && id !== null) {
    if (!/^custom_[a-z0-9_]{1,40}$/.test(id)) bad('Bad strategy id');
  } else {
    const base = `custom_${slug(name)}`;
    id = base;
    for (let n = 2; existing.some((d) => d.id === id); n++) id = `${base}_${n}`;
  }
  const prev = existing.find((d) => d.id === id);
  return {
    id, name,
    description: String(input.description ?? '').trim().slice(0, 500),
    symbols: symbols.length ? symbols : ['BTCUSDT', 'ETHUSDT'],
    buy: cleanGroup(input.buy, 'buy', true),
    sell: cleanGroup(input.sell, 'sell', false),
    createdAt: prev?.createdAt ?? now,
    updatedAt: now,
  };
}

// ---------- plain-English description ----------

export function operandText(o) {
  if (o.num !== undefined) return String(o.num);
  const spec = CUSTOM_INDICATORS[o.ind];
  const f = Object.keys(spec.fields).map((k) => o[k]);
  return f.length ? `${spec.short}(${f.join(', ')})` : spec.short;
}

export function rulesText(def) {
  const g = (grp) => grp.conds.map((c) => `${operandText(c.left)} ${CUSTOM_OPS[c.op]} ${operandText(c.right)}`).join(grp.match === 'any' ? ' OR ' : ' AND ');
  const sell = def.sell.conds.length ? `Sell when ${g(def.sell)}.` : 'Sell when the buy rules stop matching.';
  return `Buy when ${g(def.buy)}. ${sell}`;
}

// ---------- compile ----------

/** One indicator series over a symbol's bars (causal: index i uses bars 0..i). */
function series(bars, o) {
  const c = bars.map((b) => b.c);
  switch (o.ind) {
    case 'close': return c;
    case 'open': return bars.map((b) => b.o);
    case 'high': return bars.map((b) => b.h);
    case 'low': return bars.map((b) => b.l);
    case 'volume': return bars.map((b) => b.v ?? 0);
    case 'sma': case 'bb_mid': return sma(c, o.len);
    case 'ema': return ema(c, o.len);
    case 'rsi': return rsi(c, o.len);
    case 'atr': return atr(bars.map((b) => b.h), bars.map((b) => b.l), c, o.len);
    case 'roc': return Float64Array.from(roc(c, o.len), (x) => x * 100);
    case 'highest': return priorMax(bars.map((b) => b.h), o.len);
    case 'lowest': return priorMin(bars.map((b) => b.l), o.len);
    case 'vwap': return sessionVwap(bars).vwap;
    case 'bb_upper': case 'bb_lower': {
      const m = sma(c, o.len), sd = rollingStd(c, o.len), k = o.ind === 'bb_upper' ? o.mult : -o.mult;
      return Float64Array.from(m, (x, i) => x + k * sd[i]);
    }
    case 'macd': case 'macd_signal': case 'macd_hist': {
      const f = ema(c, o.fast), s = ema(c, o.slow);
      const line = Float64Array.from(c, (_, i) => f[i] - s[i]);
      if (o.ind === 'macd') return line;
      const sig = emaFinite(line, o.signal);
      return o.ind === 'macd_signal' ? sig : Float64Array.from(line, (x, i) => x - sig[i]);
    }
    default: throw new Error(`unknown indicator ${o.ind}`);
  }
}

const GROUPS = [['b', 'Buy', 'buy'], ['s', 'Sell', 'sell']];

/** The settings a definition exposes: one per number in its rules. Keys like b1_l_len, s2_r_num. */
function paramsFor(def) {
  const out = {};
  for (const [g, label, key] of GROUPS) {
    def[key].conds.forEach((cond, i) => {
      for (const side of ['l', 'r']) {
        const o = side === 'l' ? cond.left : cond.right;
        const pre = `${g}${i + 1}_${side}`;
        const what = `${label} rule ${i + 1}`;
        if (o.num !== undefined) {
          const step = o.num === 0 ? 1 : +Math.max(0.01, Math.abs(o.num) * 0.1).toPrecision(2);
          out[`${pre}_num`] = { label: `${what}: value`, type: 'number', default: o.num, min: -1e9, max: 1e9, step };
          continue;
        }
        const spec = CUSTOM_INDICATORS[o.ind];
        for (const f of Object.keys(spec.fields)) {
          const v = o[f];
          out[`${pre}_${f}`] = f === 'mult'
            ? { label: `${what}: ${spec.short} ${FIELD_LABELS[f]}`, type: 'number', default: v, min: 0.1, max: 10, step: 0.25 }
            : { label: `${what}: ${spec.short} ${FIELD_LABELS[f]}`, type: 'int', default: v, min: 1, max: 1000, step: Math.max(1, Math.round(v * 0.1)) };
        }
      }
    });
  }
  return out;
}

/** The rules with the current settings applied. */
function withParams(def, p) {
  const out = {};
  for (const [g, , key] of GROUPS) {
    out[key] = {
      match: def[key].match,
      conds: def[key].conds.map((cond, i) => {
        const op = (side, o) => {
          const pre = `${g}${i + 1}_${side}`;
          if (o.num !== undefined) return { num: p[`${pre}_num`] ?? o.num };
          const r = { ind: o.ind };
          for (const f of Object.keys(CUSTOM_INDICATORS[o.ind].fields)) r[f] = p[`${pre}_${f}`] ?? o[f];
          return r;
        };
        return { left: op('l', cond.left), op: cond.op, right: op('r', cond.right) };
      }),
    };
  }
  return out;
}

function condHolds(cond, get, i) {
  const a = get(cond.left), b = get(cond.right);
  const av = a(i), bv = b(i);
  if (!Number.isFinite(av) || !Number.isFinite(bv)) return false;
  switch (cond.op) {
    case '>': return av > bv;
    case '<': return av < bv;
    case '>=': return av >= bv;
    case '<=': return av <= bv;
    case 'crosses_above': case 'crosses_below': {
      if (i < 1) return false;
      const ap = a(i - 1), bp = b(i - 1);
      if (!Number.isFinite(ap) || !Number.isFinite(bp)) return false;
      return cond.op === 'crosses_above' ? av > bv && ap <= bp : av < bv && ap >= bp;
    }
    default: return false;
  }
}

const groupMatches = (grp, get, i) => (grp.match === 'any' ? grp.conds.some((c) => condHolds(c, get, i)) : grp.conds.every((c) => condHolds(c, get, i)));

const compiled = new Map();

/** A V7 strategy from a (validated) definition. Cached per id and version. */
export function compileCustom(def) {
  const key = `${def.id}@${def.updatedAt}`;
  if (compiled.has(key)) return compiled.get(key);
  const strategy = defineV7Strategy({
    id: def.id,
    name: def.name,
    family: 'My strategies',
    description: `${def.description ? `${def.description} ` : ''}${rulesText(def)}`,
    defaultTimeframe: '1d',
    custom: true,
    params: { symbols: { label: 'Coins', type: 'symbols', default: def.symbols?.length ? def.symbols : DEFAULT_SYMBOLS.slice(0, 2) }, ...paramsFor(def) },
    prepare: (bars, p) => {
      const out = { rules: withParams(def, p) };
      for (const s of p.symbols) {
        const b = bars.get(s);
        if (!b) continue;
        const cache = new Map();
        out[s] = (o) => {
          if (o.num !== undefined) return () => o.num;
          const k = JSON.stringify(o);
          if (!cache.has(k)) { const arr = series(b, o); cache.set(k, (i) => arr[i]); }
          return cache.get(k);
        };
      }
      return out;
    },
    decide: (ctx) => {
      const { rules } = ctx.prep;
      const n = ctx.params.symbols.length;
      const targets = {};
      for (const s of ctx.params.symbols) {
        const i = ctx.idx(s);
        const get = ctx.prep[s];
        if (i < 0 || !get) { targets[s] = 0; continue; }
        let on;
        if (!ctx.held(s)) on = groupMatches(rules.buy, get, i);
        else on = rules.sell.conds.length ? !groupMatches(rules.sell, get, i) : groupMatches(rules.buy, get, i);
        targets[s] = on ? 1 / n : 0;
      }
      return targets;
    },
  });
  compiled.set(key, strategy);
  if (compiled.size > 500) compiled.delete(compiled.keys().next().value);
  return strategy;
}

// ---------- storage ----------

const file = () => path.join(v7DataRoot(), 'custom-strategies.json');

export function readCustom() {
  if (!existsSync(file())) return [];
  try {
    const list = JSON.parse(readFileSync(file(), 'utf8'));
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function writeCustom(list) {
  mkdirSync(v7DataRoot(), { recursive: true });
  writeFileSync(`${file()}.tmp`, JSON.stringify(list, null, 1));
  renameSync(`${file()}.tmp`, file());
}

export function getCustom(id) {
  return readCustom().find((d) => d.id === id) || null;
}

/** Creates (no id) or replaces (with id) a definition. Returns the saved definition. */
export function saveCustom(input, { now = Date.now() } = {}) {
  const list = readCustom();
  const editing = input?.id !== undefined && input?.id !== null;
  if (editing && !list.some((d) => d.id === input.id)) bad('That strategy no longer exists');
  if (!editing && list.length >= MAX_CUSTOM) bad(`At most ${MAX_CUSTOM} strategies; delete some first`);
  const def = validateCustom(input, { now, existing: list });
  compileCustom(def); // proves it compiles before saving
  writeCustom([...list.filter((d) => d.id !== def.id), def].sort((a, b) => a.createdAt - b.createdAt));
  return def;
}

export function deleteCustom(id) {
  const list = readCustom();
  if (!list.some((d) => d.id === id)) bad('That strategy no longer exists');
  writeCustom(list.filter((d) => d.id !== id));
}

// Lets getV7Strategy and describeStrategies find saved strategies.
setStrategySource({
  get: (id) => { const d = getCustom(id); return d ? compileCustom(d) : null; },
  list: () => readCustom().map(compileCustom),
});
