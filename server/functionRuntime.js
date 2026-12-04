/**
 * Deno-to-Node function runtime.
 *
 * The 16 backend functions were written for Base44's Deno runtime. Rather than
 * rewrite them — 16 files that would then drift from the hosted versions — this
 * provides the environment they expect, so they run unmodified:
 *
 *  - `Deno.serve(handler)` is captured at import time instead of starting a
 *    server. Ten of the functions register their handler this way; the other
 *    six use `export default`, and both are supported.
 *  - `Deno.env.get(k)` reads process.env.
 *  - `npm:@base44/sdk` is intercepted by a loader hook and resolved to the
 *    local shim below, which implements the entity and auth surface the
 *    functions actually call.
 *
 * TypeScript: the functions are .ts but use only type annotations, which Node
 * 22's built-in type stripping handles. No build step, no transpiler.
 */

import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { readdirSync, existsSync, readFileSync } from 'node:fs';

import { LOCAL_USER_EMAIL } from './entityStore.js';

const LOCAL_USER = {
  id: 'local-operator',
  email: LOCAL_USER_EMAIL,
  full_name: process.env.OPERATOR_NAME || 'Administrator',
  role: 'admin',
};

// ---------------------------------------------------------------------------
// LOCAL CHANGE: PAPER_ONLY lock (V6 rebuild, docs/rebuild/paper-lock.md).
//
// Paper used to be paper only because no ExchangeConnection row existed. This
// makes it a property of the code. On by default. Release needs BOTH the env
// var AND the marker file, each holding the exact phrase, and is decided once
// here at import: index.js has loaded .env by then, and nothing a function does
// later (Deno.env.set included) can change the frozen result. There is
// deliberately no API, entity or GUI path to either half.
// ---------------------------------------------------------------------------

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const PAPER_LOCK_RELEASE_ENV = 'CRYPTOMATE_PAPER_LOCK_RELEASE';
export const PAPER_LOCK_MARKER_FILE = 'PAPER_LOCK_RELEASED';
export const PAPER_LOCK_RELEASE_PHRASE = 'I_ACCEPT_REAL_MONEY_RISK';

export function resolvePaperLock({ env = process.env, root = ROOT } = {}) {
  const envSet = env[PAPER_LOCK_RELEASE_ENV] === PAPER_LOCK_RELEASE_PHRASE;
  let markerSet = false;
  try {
    const text = readFileSync(path.join(root, PAPER_LOCK_MARKER_FILE), 'utf8');
    markerSet = text.replace(/^﻿/, '').trim() === PAPER_LOCK_RELEASE_PHRASE;
  } catch { /* no readable marker: stays locked */ }
  return Object.freeze({ locked: !(envSet && markerSet), envSet, markerSet });
}

const PAPER_LOCK = resolvePaperLock();

// Read by the order path inside the functions, which must not import from
// server/. They treat a missing value as locked, so this only ever matters for
// a release, and non-writable means a function cannot forge one.
Object.defineProperty(globalThis, '__CRYPTOMATE_PAPER_LOCK__', {
  value: PAPER_LOCK, writable: false, configurable: false, enumerable: false,
});

/**
 * Functions refused while locked, with the actions that stay allowed.
 *
 * Only these two can reach a signed order or arm one. executeApprovedTrade and
 * autoTradingWorker are deliberately absent: both are also the PAPER path, and
 * their only route to an order is liveOrderExecution. exchangeCredentials is
 * absent because it signs read-only Balance calls and nothing else. Disarming
 * stays available so a human can clear live state while locked.
 */
const PAPER_LOCK_DENY = new Map([
  ['liveOrderExecution', new Set()],
  ['liveTradingControl', new Set(['disable', 'cancel'])],
]);

export function paperLockRefusal(name, payload) {
  if (!PAPER_LOCK.locked || !PAPER_LOCK_DENY.has(name)) return null;
  if (PAPER_LOCK_DENY.get(name).has(payload?.action)) return null;
  return `PAPER_ONLY lock is on: "${name}" is refused. Orders are paper. See docs/rebuild/paper-lock.md.`;
}

/** A stored value that could arm live trading. Disarming values always pass. */
function isArmingValue(entity, field, value) {
  const e = String(entity).toLowerCase();
  const f = String(field).toLowerCase();
  const empty = value === null || value === undefined;
  if (e === 'autotradingsettings') {
    return (f.startsWith('live_') || f === 'exchange_connection_id') && !empty && value !== false;
  }
  if (e === 'exchangeconnection') {
    return f === 'trading_mode' && !empty && value !== 'simulated';
  }
  return false;
}

const guardedStores = new WeakSet();

/**
 * Refuse arming writes at the store, the one point the entity API and every
 * function share. Entity names compare case-insensitively because on Windows
 * "autotradingsettings.json" IS AutoTradingSettings.json. Rewriting a value
 * already stored is allowed: a whole-row settings save must still work, so
 * that a kill switch can be set even while live state exists.
 *
 * An update can also carry a stale arming value: a settings page loaded
 * before liveTradingControl cleared exchange_connection_id still sends the
 * old id with every save. Refusing the whole row would lose the kill switch,
 * so an update drops those fields (the stored value stays) and writes the
 * rest. An update made of nothing but arming fields is still refused.
 */
export function guardStoreForPaperLock(store) {
  if (!PAPER_LOCK.locked || guardedStores.has(store)) return store;
  guardedStores.add(store);

  const check = (name, data, current) => {
    for (const field of Object.keys(data ?? {})) {
      if (!isArmingValue(name, field, data[field])) continue;
      if (current && current[field] === data[field]) continue;
      throw Object.assign(
        new Error(`PAPER_ONLY lock is on: write to ${name}.${field} refused.`),
        { status: 403 }
      );
    }
  };

  // For an update: the data minus arming fields that differ from the stored
  // row. Refuses when only such fields were sent, so an attempt to arm is
  // never answered with a success that changed nothing.
  const strip = (name, data, current) => {
    const kept = {};
    const dropped = [];
    for (const field of Object.keys(data ?? {})) {
      if (isArmingValue(name, field, data[field]) && !(current && current[field] === data[field])) dropped.push(field);
      else kept[field] = data[field];
    }
    if (!dropped.length) return data;
    if (!Object.keys(kept).length) check(name, data, current);
    console.warn(`PAPER_ONLY lock is on: ${name} update kept the stored ${dropped.join(', ')}.`);
    return kept;
  };

  const { create, bulkCreate, update, bulkUpdate, updateMany } = store;
  store.create = (name, data) => {
    check(name, data);
    return create.call(store, name, data);
  };
  store.bulkCreate = (name, items) => {
    for (const data of items ?? []) check(name, data);
    return bulkCreate.call(store, name, items);
  };
  store.update = (name, id, data) => update.call(store, name, id, strip(name, data, store.get(name, id)));
  store.bulkUpdate = (name, updates) => bulkUpdate.call(
    store, name, (updates ?? []).map((u) => ({ ...u, data: strip(name, u.data, store.get(name, u.id)) }))
  );
  store.updateMany = (name, query, data) => {
    for (const row of store.list(name, { filter: query })) check(name, data, row);
    return updateMany.call(store, name, query, data);
  };
  return store;
}

/**
 * What functions read while locked. A stored ready_for_live must look like
 * simulated, or the worker would treat itself as live, see its order refused,
 * and "continue" past the exit: a paper stop that never fires. Only this field
 * is masked, so AutoTradingSettings stays truthful for the V6 banner.
 */
function maskConnection(entity, row) {
  if (!PAPER_LOCK.locked || String(entity).toLowerCase() !== 'exchangeconnection') return row;
  return row?.trading_mode === 'ready_for_live' ? { ...row, trading_mode: 'simulated' } : row;
}

/**
 * Last line of defence: a future caller could sign an order without going
 * through any function above. Only the two read-only Balance calls that
 * credential testing uses may carry a signature while locked. Every signed
 * Binance call to a real Binance host is refused; Binance's spot test exchange
 * (testnet.binance.vision, test money only) is not an exchange host here.
 */
const EXCHANGE_HOST = /(^|\.)(kraken|okx|binance|bybit|coinbase|kucoin|gate|gateio|bitget|mexc|bitfinex|htx|huobi)\.(com|io|us)$/i;

export function paperLockFetchRefusal(input, init = {}) {
  let url;
  try { url = new URL(typeof input === 'string' ? input : (input?.url ?? String(input))); }
  catch { return null; }
  if (!EXCHANGE_HOST.test(url.hostname)) return null;

  const method = String(init.method ?? input?.method ?? 'GET').toUpperCase();
  const hdrs = new Headers(init.headers ?? input?.headers ?? {});
  // OKX signs in a header; Binance sends its key in a header and the signature in the query.
  const binanceSigned = hdrs.has('X-MBX-APIKEY') || url.searchParams.has('signature');
  const signed = hdrs.has('OK-ACCESS-SIGN') || binanceSigned;
  const krakenPrivate = /(^|\.)kraken\.com$/i.test(url.hostname) && url.pathname.startsWith('/0/private/');

  if (krakenPrivate && url.pathname === '/0/private/Balance') return null;
  if (signed && !binanceSigned && method === 'GET' && url.pathname === '/api/v5/account/balance') return null;
  if (!krakenPrivate && !signed && method === 'GET') return null;
  return `PAPER_ONLY lock is on: ${method} ${url.hostname}${url.pathname} refused.`;
}

if (PAPER_LOCK.locked) {
  const nextFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const refusal = paperLockFetchRefusal(input, init);
    if (!refusal) return nextFetch(input, init);
    console.error(refusal);
    return Promise.reject(Object.assign(new Error(refusal), { paperLock: true }));
  };
}

let paperLockFindings = [];

/** For /api/health and so the Trading page. Field names only, never values. */
export function paperLockStatus() {
  return { locked: PAPER_LOCK.locked, liveStateFound: paperLockFindings };
}

/**
 * Boot check. Logs, never throws and never stops the scheduler: exits and paper
 * trading must carry on, and the guards above already make the state inert.
 * Stored rows are left as found, so the evidence survives for a human.
 */
export function assertPaperLockAtBoot({ store, log }) {
  if (!PAPER_LOCK.locked) {
    log.error('!'.repeat(58));
    log.error('PAPER_ONLY lock RELEASED by env var and marker file.');
    log.error('REAL ORDERS ARE POSSIBLE on this server.');
    log.error('!'.repeat(58));
    return paperLockStatus();
  }

  log.info('PAPER_ONLY lock: ON. No order can reach an exchange.');
  if (PAPER_LOCK.envSet !== PAPER_LOCK.markerSet) {
    log.warn(`PAPER_ONLY lock: only ${PAPER_LOCK.envSet ? 'the env var' : 'the marker file'} is set. Both are required, so it stays ON.`);
  }

  const findings = [];
  try {
    for (const name of ['AutoTradingSettings', 'ExchangeConnection']) {
      for (const row of store.list(name, {})) {
        for (const field of Object.keys(row)) {
          if (isArmingValue(name, field, row[field])) findings.push(`${name}.${field}`);
        }
      }
    }
    const keys = store.list('ExchangeConnection', {}).length;
    if (keys) log.warn(`PAPER_ONLY lock: ${keys} stored exchange connection(s). Read-only use only.`);
  } catch (err) {
    findings.push('scan failed');
    log.error(`PAPER_ONLY lock: could not scan for live state: ${err.message}`);
  }

  paperLockFindings = [...new Set(findings)];
  if (paperLockFindings.length) {
    log.error('!'.repeat(58));
    log.error(`LIVE STATE FOUND while PAPER_ONLY is on: ${paperLockFindings.join(', ')}`);
    log.error('Refusing to arm. It is ignored: trading stays paper, exits keep running.');
    log.error('Clear it with the liveTradingControl "cancel" action once reviewed.');
    log.error('!'.repeat(58));
  }
  return paperLockStatus();
}

/**
 * The SDK surface the functions use.
 *
 * Deliberately the same object for `entities` and `asServiceRole.entities`:
 * Base44 used that split for row-level security across users, and there is
 * exactly one user here. Keeping both names means the function code needs no
 * edits.
 */
export function makeBase44Shim(store, { getRegistry } = {}) {
  // LOCAL CHANGE: PAPER_ONLY lock, see guardStoreForPaperLock and maskConnection.
  guardStoreForPaperLock(store);

  const collection = (name) => ({
    list: async (sort, limit) => store.list(name, { sort, limit }).map((r) => maskConnection(name, r)),
    filter: async (query, sort, limit) => store.list(name, { filter: query, sort, limit }).map((r) => maskConnection(name, r)),
    get: async (id) => maskConnection(name, store.get(name, id)),
    create: async (data) => store.create(name, data),
    bulkCreate: async (rows) => store.bulkCreate(name, rows),
    update: async (id, data) => store.update(name, id, data),
    updateMany: async (query, data) => store.updateMany(name, query, data),
    // LOCAL CHANGE (agent committee): local-only batch update, one file write.
    bulkUpdate: async (updates) => store.bulkUpdate(name, updates),
    delete: async (id) => store.delete(name, id),
    deleteMany: async (query) => store.deleteMany(name, query),
  });

  const entities = new Proxy({}, {
    get: (target, name) => {
      if (typeof name !== 'string') return undefined;
      if (!target[name]) target[name] = collection(name);
      return target[name];
    },
  });

  /**
   * Function-to-function invocation.
   *
   * Three call sites need this: tradingScheduler invokes autoTradingWorker,
   * and both autoTradingWorker and executeApprovedTrade invoke
   * liveOrderExecution. Without it, base44.functions.invoke is undefined and
   * the scheduler fails every cycle with "Cannot read properties of undefined
   * (reading 'invoke')" — which is a bot that scans but never trades.
   *
   * The registry is passed lazily because the shim is built before any function
   * module is loaded.
   *
   * Returns the SDK's { data, status } shape, which is what the callers
   * destructure (`response?.data ?? response`, `response?.status >= 400`).
   */
  const invoke = async (name, payload = {}) => {
    const registry = getRegistry?.();
    if (!registry) {
      throw new Error('Function registry is not available yet');
    }

    // Guard against a cycle: a function invoking something that invokes it
    // back would recurse until the stack blew, with no useful error.
    invokeDepth++;
    try {
      if (invokeDepth > MAX_INVOKE_DEPTH) {
        throw new Error(
          `Function invocation nested more than ${MAX_INVOKE_DEPTH} deep (at "${name}") — ` +
          `this looks like a loop`
        );
      }

      const data = await registry.invoke(name, payload);
      return { data, status: 200 };
    } catch (err) {
      // Mirror the SDK's axios-style error so the callers' existing
      // `invokeErr.response?.status` handling works unchanged.
      const status = err.status ?? 500;
      const wrapped = new Error(err.message);
      wrapped.response = { status, data: err.body ?? { error: err.message } };
      throw wrapped;
    } finally {
      invokeDepth--;
    }
  };

  const functions = { invoke };

  /**
   * Core integrations.
   *
   * InvokeLLM was a Base44 platform service billed in credits. There is no
   * local equivalent, so this routes to YOUR OWN provider, configured in .env:
   *
   *   LLM_PROVIDER=anthropic|openai|google
   *   LLM_API_KEY=...
   *   LLM_MODEL=claude-sonnet-4-5   (optional; a sensible default per provider)
   *
   * This matters more than it looks. The AI confirmation gate in
   * autoTradingWorker FAILS CLOSED: when ai_confirmation_mode is 'auto' and the
   * LLM call throws, every trade is rejected. So an unconfigured provider plus
   * that setting equals a bot that scans busily and never trades — with only
   * one log line to say why. Hence the loud error here and the startup warning
   * in index.js.
   */
  const integrations = {
    Core: {
      InvokeLLM: async ({ prompt, response_json_schema, model, add_context_from_internet } = {}) => {
        // add_context_from_internet was a Base44 platform feature (hosted web
        // browsing). There is no local equivalent, and previously it was
        // silently dropped — which turned "base every number on live web
        // search" system prompts into unqualified model guesswork. A function
        // that needs live search should not get hallucinated sentiment
        // labelled as sourced-from-web, so this is at least named rather than
        // swallowed. No local web-search source exists to feed it.
        if (add_context_from_internet) {
          console.warn('InvokeLLM: add_context_from_internet is not supported locally — the model will only see the prompt.');
        }

        const provider = process.env.LLM_PROVIDER;
        const apiKey = process.env.LLM_API_KEY;

        if (!provider || !apiKey) {
          throw new Error(
            'No LLM provider configured. Base44 supplied this as a hosted service; ' +
            'locally it needs your own key. Set LLM_PROVIDER and LLM_API_KEY in .env, ' +
            "or set AI confirmation to 'off' in Auto-Trading settings."
          );
        }

        const defaults = {
          anthropic: 'claude-sonnet-4-5',
          openai: 'gpt-4o-mini',
          // LOCAL FIX: was 'gemini-2.0-flash' — sunset by Google (404 on every
          // call). The alias tracks Google's current flash model and cannot
          // 404; a specific version can. .env's LLM_MODEL, when set, wins.
          google: 'gemini-flash-latest',
        };

        // LOCAL FIX: Base44-billing-era model names. aiMarketIntelligence and
        // aiTradingRecommendations still pass model: 'gemini_3_flash', which
        // is not a real Google generateContent model ID — the Google API 404s
        // it and every call from those functions failed. Map stale platform
        // aliases back to the provider's sensible default instead of failing.
        const STALE_ALIASES = new Set(['gemini_3_flash']);

        const requested = model || process.env.LLM_MODEL || defaults[provider];
        const modelName = STALE_ALIASES.has(requested)
          ? (process.env.LLM_MODEL || defaults[provider])
          : requested;
        if (!modelName) {
          throw new Error(`No model for LLM_PROVIDER="${provider}". Set LLM_MODEL in .env.`);
        }

        // Reuse the app's own provider client rather than a second
        // implementation that could drift from it.
        const { callCustomLLM } = await import('../base44/shared/customLLM.ts');
        return callCustomLLM({ provider, modelName, apiKey }, prompt, response_json_schema);
      },

      // File uploads are not implemented locally; nothing in the trading path
      // uses them, and failing clearly beats returning a broken URL.
      UploadPublicFile: async () => { throw new Error('File upload is not available in the local build'); },
      UploadPrivateFile: async () => { throw new Error('File upload is not available in the local build'); },
      CreateFileSignedUrl: async ({ file_uri }) => ({ signed_url: file_uri }),
    },
  };

  const client = {
    entities,
    functions,
    integrations,
    asServiceRole: { entities, functions, integrations },
    auth: {
      me: async () => LOCAL_USER,
      isAuthenticated: async () => true,
    },
  };

  return client;
}

// Shared across the single shim instance in this process.
let invokeDepth = 0;
const MAX_INVOKE_DEPTH = 5;

/**
 * Install the Deno globals the functions expect.
 *
 * Called once before any function module is imported. `Deno.serve` records the
 * handler rather than binding a port — the local server dispatches to it.
 */
let capturedHandler = null;

export function installDenoShim() {
  if (globalThis.Deno) return;

  globalThis.Deno = {
    serve: (handlerOrOptions, maybeHandler) => {
      capturedHandler = typeof handlerOrOptions === 'function' ? handlerOrOptions : maybeHandler;
      // Base44's runtime returns a server object; nothing calls into it, but
      // returning a shape rather than undefined avoids surprises.
      return { finished: Promise.resolve(), shutdown: async () => {} };
    },
    env: {
      get: (key) => process.env[key],
      set: (key, value) => { process.env[key] = value; },
      has: (key) => key in process.env,
      toObject: () => ({ ...process.env }),
    },
    exit: (code = 0) => process.exit(code),
  };
}

/**
 * Load every function once and index its handler by name.
 */
export class FunctionRegistry {
  constructor({ functionsDir, store, log }) {
    this.dir = functionsDir;
    this.store = store;
    this.log = log;
    this.handlers = new Map();
    this.libraries = new Set();
    this.loadErrors = new Map();
  }

  async loadAll() {
    installDenoShim();

    if (!existsSync(this.dir)) {
      throw new Error(`Functions directory not found: ${this.dir}`);
    }

    const names = readdirSync(this.dir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);

    for (const name of names) {
      const entry = path.join(this.dir, name, 'entry.ts');
      if (!existsSync(entry)) continue;

      // LOCAL CHANGE: PAPER_ONLY lock. A fully denied function is never even
      // imported, so no handler for it exists in this process.
      if (paperLockRefusal(name, {}) && PAPER_LOCK_DENY.get(name).size === 0) continue;

      try {
        capturedHandler = null;
        const mod = await import(pathToFileURL(entry).href);

        // Deno.serve registers during import; export default is on the module.
        const handler = capturedHandler || mod.default;

        if (typeof handler !== 'function') {
          // Not every directory is an HTTP endpoint — some are shared helper
          // modules the other functions import (autoTradingEngineBackend is
          // one). Importing cleanly with no handler is success, not failure.
          this.libraries.add(name);
          continue;
        }

        this.handlers.set(name, handler);
      } catch (err) {
        // One broken function must not stop the other fifteen from loading.
        this.loadErrors.set(name, err.message);
        this.log?.warn(`Function "${name}" failed to load: ${err.message}`);
      }
    }

    capturedHandler = null;
    this.log?.info(`Loaded ${this.handlers.size} backend functions` +
      (this.libraries.size ? `, ${this.libraries.size} shared module(s)` : '') +
      (this.loadErrors.size ? ` — ${this.loadErrors.size} FAILED` : ''));

    return { loaded: [...this.handlers.keys()], failed: [...this.loadErrors.entries()] };
  }

  has(name) {
    return this.handlers.has(name);
  }

  /**
   * Invoke a function with a Request built to look like Base44's.
   *
   * The functions call createClientFromRequest(req), which the loader hook
   * resolves to the shim. The request carries no credentials because there is
   * nothing to authenticate against locally.
   */
  async invoke(name, payload) {
    // LOCAL CHANGE: PAPER_ONLY lock. Every route in (HTTP, scheduler, function to
    // function) comes through here. Checked before the handler lookup.
    const refusal = paperLockRefusal(name, payload);
    if (refusal) {
      this.log?.warn(refusal);
      throw Object.assign(new Error(refusal), {
        status: 403,
        body: { success: false, error: refusal, paper_lock: true },
      });
    }

    const handler = this.handlers.get(name);
    if (!handler) {
      const reason = this.loadErrors.get(name);
      throw Object.assign(
        new Error(reason ? `Function "${name}" failed to load: ${reason}` : `Unknown function: ${name}`),
        { status: reason ? 500 : 404 }
      );
    }

    const request = new Request(`http://localhost/functions/${name}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload ?? {}),
    });

    let response;
    try {
      response = await handler(request);
    } catch (err) {
      // A function that throws before returning a Response produces a bare
      // message with no origin, which is nearly undiagnosable once it has been
      // relayed through a caller's catch block. Log the stack here, at the
      // point it happened.
      this.log?.error(`Function "${name}" threw: ${err.message}`);
      this.log?.error(`  at ${(err.stack || '').split('\n').slice(1, 5).join('\n  at ').trim()}`);
      throw Object.assign(new Error(err.message), { status: 500, body: { error: err.message } });
    }

    if (!(response instanceof Response)) {
      // A function that returns a plain object rather than a Response.
      return response;
    }

    const text = await response.text();
    let body = null;
    if (text) {
      try { body = JSON.parse(text); } catch { body = text; }
    }

    if (!response.ok) {
      const message = (body && body.error) || `Function "${name}" failed (${response.status})`;
      throw Object.assign(new Error(message), { status: response.status, body });
    }
    return body;
  }
}
