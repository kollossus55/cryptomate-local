// GENERATED FILE — DO NOT EDIT.
// Copied from /shared/trading by scripts/sync-shared.mjs.
// Edit the source in /shared/trading and re-run: npm run sync:functions
/**
 * V7 Binance spot client (docs/rebuild/v7-plan.md, stage 4).
 *
 * Signed REST calls (HMAC-SHA256 over the query string, X-MBX-APIKEY header) for:
 * balances, symbol rules, market and limit orders, cancel, order status, open orders
 * and trades. Quantities are floored to the symbol's step size and checked against its
 * minimum order value before anything is sent; an order that is too small is refused
 * locally, never rounded up.
 *
 * STAGE 4: the Binance spot TEST exchange only (testnet.binance.vision, free test money).
 * env 'live' is refused here until stage 5. Separately, while the app's PAPER_ONLY lock
 * is on, server/functionRuntime.js refuses every signed call to a real Binance host.
 */
import { createHmac } from 'node:crypto';

export const BINANCE_BASES = Object.freeze({ testnet: 'https://testnet.binance.vision' });

export class BinanceError extends Error {
  constructor(message, { code = null, status = null } = {}) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export function signQuery(query, secret) {
  return createHmac('sha256', secret).update(query).digest('hex');
}

/** Decimal places of a step such as "0.00001000". */
export function stepDecimals(step) {
  const s = String(step);
  if (/e-/i.test(s)) return Number(s.split(/e-/i)[1]);
  const frac = s.split('.')[1] || '';
  return frac.replace(/0+$/, '').length;
}

/** qty floored to the step, as a plain decimal string Binance accepts. */
export function floorToStep(qty, step) {
  const d = stepDecimals(step);
  const st = Number(step);
  if (!(st > 0)) return String(qty);
  const n = Math.floor(qty / st + 1e-9) * st;
  return n.toFixed(d);
}

function filtersOf(sym) {
  const f = Object.fromEntries((sym.filters || []).map((x) => [x.filterType, x]));
  const lot = f.LOT_SIZE || {};
  const market = f.MARKET_LOT_SIZE || {};
  const notional = f.NOTIONAL || f.MIN_NOTIONAL || {};
  return {
    symbol: sym.symbol, status: sym.status, baseAsset: sym.baseAsset, quoteAsset: sym.quoteAsset,
    stepSize: lot.stepSize, minQty: Number(lot.minQty || 0), maxQty: Number(lot.maxQty || Infinity),
    marketStepSize: Number(market.stepSize) > 0 ? market.stepSize : lot.stepSize,
    minNotional: Number(notional.minNotional || 0), tickSize: f.PRICE_FILTER?.tickSize,
    quotePrecision: sym.quoteAssetPrecision ?? sym.quotePrecision ?? 8,
  };
}

/** Order result normalised: average price, base and quote amounts, fees by asset. */
export function normaliseOrder(o) {
  const executedQty = Number(o.executedQty || 0);
  const quoteQty = Number(o.cummulativeQuoteQty || 0);
  const fees = {};
  for (const f of o.fills || []) fees[f.commissionAsset] = (fees[f.commissionAsset] || 0) + Number(f.commission);
  return {
    orderId: o.orderId, clientOrderId: o.clientOrderId, symbol: o.symbol, side: o.side, type: o.type, status: o.status,
    executedQty, quoteQty, avgPrice: executedQty > 0 ? quoteQty / executedQty : null, fees, time: o.transactTime ?? o.updateTime ?? o.time ?? null,
  };
}

export function createBinanceClient({ apiKey, apiSecret, env = 'testnet', fetchFn = globalThis.fetch, now = () => Date.now() } = {}) {
  if (env !== 'testnet') throw new BinanceError('Real Binance trading arrives in stage 5; only the test exchange is available now');
  const base = BINANCE_BASES[env];
  let offset = null;
  const rules = new Map();

  async function request(method, pathName, params = {}, { signed = false } = {}) {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) q.set(k, String(v));
    const headers = {};
    if (signed) {
      if (!apiKey || !apiSecret) throw new BinanceError('No Binance test exchange key saved');
      if (offset === null) await syncTime();
      q.set('recvWindow', '5000');
      q.set('timestamp', String(Math.round(now() + offset)));
      q.set('signature', signQuery(q.toString(), apiSecret));
      headers['X-MBX-APIKEY'] = apiKey;
    }
    const url = `${base}${pathName}${q.toString() ? `?${q}` : ''}`;
    let res;
    try {
      res = await fetchFn(url, { method, headers, signal: AbortSignal.timeout(10000) });
    } catch (e) {
      throw new BinanceError(`Binance did not answer: ${e.message}`);
    }
    const text = await res.text();
    let body;
    try { body = text ? JSON.parse(text) : null; } catch { body = text; }
    if (!res.ok) throw new BinanceError(`Binance ${res.status}${body?.code ? ` (${body.code})` : ''}: ${body?.msg || text || 'error'}`, { code: body?.code ?? null, status: res.status });
    return body;
  }

  async function syncTime() {
    const t0 = now();
    const r = await request('GET', '/api/v3/time');
    offset = Number(r.serverTime) - Math.round((t0 + now()) / 2);
  }

  async function symbolRules(symbol) {
    if (!rules.has(symbol)) {
      const r = await request('GET', '/api/v3/exchangeInfo', { symbol });
      const sym = r?.symbols?.[0];
      if (!sym) throw new BinanceError(`${symbol} is not listed on the Binance ${env === 'testnet' ? 'test exchange' : 'exchange'}`);
      rules.set(symbol, filtersOf(sym));
    }
    return rules.get(symbol);
  }

  /** Refuses locally when an order is below the symbol's minimums. Returns a reason or null. */
  function tooSmall(rule, { quantity, quoteOrderQty, price }) {
    if (rule.status && rule.status !== 'TRADING') return `${rule.symbol} is not trading (${rule.status})`;
    const value = quoteOrderQty ?? quantity * price;
    if (quantity !== undefined && quantity < rule.minQty) return `quantity ${quantity} is below ${rule.symbol}'s minimum ${rule.minQty}`;
    if (rule.minNotional && value < rule.minNotional) return `order value $${value.toFixed(2)} is below ${rule.symbol}'s minimum $${rule.minNotional}`;
    return null;
  }

  return {
    env,
    base,
    ping: () => request('GET', '/api/v3/ping'),
    serverTime: async () => { await syncTime(); return { offsetMs: offset }; },
    symbolRules,
    tooSmall,
    bookTicker: async (symbol) => {
      const t = await request('GET', '/api/v3/ticker/bookTicker', { symbol });
      return { bid: Number(t.bidPrice), ask: Number(t.askPrice), mid: (Number(t.bidPrice) + Number(t.askPrice)) / 2 };
    },
    /** Free and locked amount per asset with anything in it. */
    balances: async () => {
      const r = await request('GET', '/api/v3/account', { omitZeroBalances: 'true' }, { signed: true });
      const out = {};
      for (const b of r.balances || []) {
        const free = Number(b.free), locked = Number(b.locked);
        if (free + locked > 0) out[b.asset] = { free, locked };
      }
      return { balances: out, canTrade: r.canTrade !== false, canWithdraw: r.canWithdraw ?? null, accountType: r.accountType ?? null };
    },
    /**
     * Market order. Buys take quoteOrderQty (dollars), sells take quantity (coins, floored
     * to the step). Refused locally when below the minimums.
     */
    marketOrder: async ({ symbol, side, quoteOrderQty, quantity, clientOrderId, price }) => {
      const rule = await symbolRules(symbol);
      const params = { symbol, side: side.toUpperCase(), type: 'MARKET', newClientOrderId: clientOrderId, newOrderRespType: 'FULL' };
      if (quoteOrderQty !== undefined) {
        const q = Math.floor(quoteOrderQty * 100) / 100;
        const why = tooSmall(rule, { quoteOrderQty: q });
        if (why) throw new BinanceError(`Not sent: ${why}`, { code: 'TOO_SMALL' });
        params.quoteOrderQty = q.toFixed(2);
      } else {
        const qs = floorToStep(quantity, rule.marketStepSize);
        const why = tooSmall(rule, { quantity: Number(qs), price: price ?? 0 });
        if (why || !(Number(qs) > 0)) throw new BinanceError(`Not sent: ${why || 'quantity rounds to zero'}`, { code: 'TOO_SMALL' });
        params.quantity = qs;
      }
      return normaliseOrder(await request('POST', '/api/v3/order', params, { signed: true }));
    },
    /** Resting limit order, GTC. */
    limitOrder: async ({ symbol, side, quantity, price, clientOrderId }) => {
      const rule = await symbolRules(symbol);
      const px = floorToStep(price, rule.tickSize);
      const qs = floorToStep(quantity, rule.stepSize);
      const why = tooSmall(rule, { quantity: Number(qs), price: Number(px) });
      if (why) throw new BinanceError(`Not sent: ${why}`, { code: 'TOO_SMALL' });
      return normaliseOrder(await request('POST', '/api/v3/order', {
        symbol, side: side.toUpperCase(), type: 'LIMIT', timeInForce: 'GTC', quantity: qs, price: px, newClientOrderId: clientOrderId, newOrderRespType: 'FULL',
      }, { signed: true }));
    },
    cancelOrder: async ({ symbol, clientOrderId }) => normaliseOrder(await request('DELETE', '/api/v3/order', { symbol, origClientOrderId: clientOrderId }, { signed: true })),
    /** The order, or null when Binance has no order with that id. */
    getOrder: async ({ symbol, clientOrderId }) => {
      try {
        return normaliseOrder(await request('GET', '/api/v3/order', { symbol, origClientOrderId: clientOrderId }, { signed: true }));
      } catch (e) {
        if (e.code === -2013) return null;
        throw e;
      }
    },
    openOrders: async (symbol) => (await request('GET', '/api/v3/openOrders', { symbol }, { signed: true })).map(normaliseOrder),
    myTrades: async ({ symbol, orderId }) => (await request('GET', '/api/v3/myTrades', { symbol, orderId }, { signed: true }))
      .map((t) => ({ id: t.id, orderId: t.orderId, price: Number(t.price), qty: Number(t.qty), quoteQty: Number(t.quoteQty), commission: Number(t.commission), commissionAsset: t.commissionAsset, isBuyer: t.isBuyer, time: t.time })),
  };
}

/**
 * Coins and dollars an order moved, net of fees, with the fee valued in dollars.
 * A fee paid in a third asset (BNB) is reported in feeOther and not valued.
 */
export function orderEffect(o, rule) {
  const base = rule.baseAsset, quote = rule.quoteAsset;
  const feeBase = o.fees[base] || 0, feeQuote = o.fees[quote] || 0;
  const feeOther = Object.fromEntries(Object.entries(o.fees).filter(([a]) => a !== base && a !== quote));
  const price = o.avgPrice || 0;
  if (o.side === 'BUY') {
    return { baseDelta: o.executedQty - feeBase, quoteDelta: -(o.quoteQty + feeQuote), feeUsd: feeBase * price + feeQuote, feeOther };
  }
  return { baseDelta: -(o.executedQty + feeBase), quoteDelta: o.quoteQty - feeQuote, feeUsd: feeBase * price + feeQuote, feeOther };
}

/**
 * Step-by-step check of the whole order path on the test exchange: time, balances, rules,
 * the local minimum-order refusal, a small market buy, reconciling it, a far-away limit
 * order that is cancelled, and selling back. Each step reports ok and a plain detail.
 */
export async function runBinanceCheck(client, { symbol = 'BTCUSDT', quoteUsd = 20, idPrefix = `v7chk${Date.now().toString(36)}` } = {}) {
  const steps = [];
  const step = async (name, fn) => {
    try {
      const detail = await fn();
      steps.push({ name, ok: true, detail });
      return true;
    } catch (e) {
      steps.push({ name, ok: false, detail: e.message });
      return false;
    }
  };
  let rule, bought, buyId = `${idPrefix}b`;
  const ok = await step('Connect and sync the clock', async () => { await client.ping(); const { offsetMs } = await client.serverTime(); return `clock difference ${offsetMs} ms`; })
    && await step('Read balances with the key', async () => {
      const { balances, canTrade } = await client.balances();
      if (!canTrade) throw new Error('this key is not allowed to trade');
      const usdt = balances.USDT?.free ?? 0;
      if (usdt < quoteUsd * 2) throw new Error(`only ${usdt.toFixed(2)} test USDT free; need ${quoteUsd * 2}`);
      return `${usdt.toFixed(2)} test USDT free, ${(balances[symbol.replace('USDT', '')]?.free ?? 0)} ${symbol.replace('USDT', '')}`;
    })
    && await step(`Read ${symbol} order rules`, async () => { rule = await client.symbolRules(symbol); return `step ${rule.stepSize}, minimum order $${rule.minNotional}, tick ${rule.tickSize}`; })
    && await step('Refuse an order below the minimum, without sending it', async () => {
      try {
        await client.marketOrder({ symbol, side: 'buy', quoteOrderQty: Math.max(0.01, rule.minNotional / 2), clientOrderId: `${idPrefix}x` });
      } catch (e) {
        if (e.code === 'TOO_SMALL') return e.message;
        throw e;
      }
      throw new Error('an order below the minimum was sent');
    })
    && await step(`Market buy $${quoteUsd} of ${symbol}`, async () => {
      bought = await client.marketOrder({ symbol, side: 'buy', quoteOrderQty: quoteUsd, clientOrderId: buyId });
      if (bought.status !== 'FILLED') throw new Error(`status ${bought.status}`);
      return `filled ${bought.executedQty} at ${bought.avgPrice?.toFixed(2)}, fees ${JSON.stringify(bought.fees)}`;
    })
    && await step('Reconcile the buy against Binance', async () => {
      const o = await client.getOrder({ symbol, clientOrderId: buyId });
      if (!o || o.status !== 'FILLED') throw new Error(`order lookup says ${o?.status ?? 'not found'}`);
      const trades = await client.myTrades({ symbol, orderId: bought.orderId });
      const qty = trades.reduce((a, t) => a + t.qty, 0);
      if (Math.abs(qty - bought.executedQty) > 1e-9) throw new Error(`trades add up to ${qty}, the order says ${bought.executedQty}`);
      return `order and ${trades.length} trade(s) agree: ${qty}`;
    })
    && await step('Place a far-away limit order, then cancel it', async () => {
      const t = await client.bookTicker(symbol);
      const price = t.bid * 0.6;
      const qty = Math.max(rule.minQty, (rule.minNotional * 1.5) / price);
      const id = `${idPrefix}l`;
      const o = await client.limitOrder({ symbol, side: 'buy', quantity: qty, price, clientOrderId: id });
      if (o.status !== 'NEW') throw new Error(`limit order status ${o.status}`);
      const c = await client.cancelOrder({ symbol, clientOrderId: id });
      if (c.status !== 'CANCELED') throw new Error(`cancel status ${c.status}`);
      const open = await client.openOrders(symbol);
      if (open.some((x) => x.clientOrderId === id)) throw new Error('still listed as open after cancelling');
      return `placed at ${o.avgPrice ?? price.toFixed(2)} and cancelled`;
    })
    && await step(`Sell the ${symbol.replace('USDT', '')} back`, async () => {
      const eff = orderEffect(bought, rule);
      const t = await client.bookTicker(symbol);
      const s = await client.marketOrder({ symbol, side: 'sell', quantity: eff.baseDelta, price: t.bid, clientOrderId: `${idPrefix}s` });
      if (s.status !== 'FILLED') throw new Error(`status ${s.status}`);
      return `sold ${s.executedQty} at ${s.avgPrice?.toFixed(2)}; round trip cost $${(bought.quoteQty - s.quoteQty).toFixed(4)} plus fees`;
    });
  return { ok, steps, symbol };
}
