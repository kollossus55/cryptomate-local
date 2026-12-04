# V7 rebuild plan: strategy workbench on every exchange

Status: **DRAFT for approval** (2026-12-04). No code changes until the user approves this plan.

## The request

> "I think looking at this app, it is far too strict for trading any strategies, and I think a
> rebuild needs to be done, where strategies can be taken on and tried and put through to each
> exchange connected." (user, 2026-12-04)

Decisions the user took on 2026-12-04:

| Question | Decision |
|---|---|
| Real money | **Paper first, live opt-in.** Everything paper trades on each exchange's real prices; the user can switch a strategy to real orders per exchange, with their own limits. |
| What to loosen | **Remove the D1-D8 pass gate** (results become a scorecard), **make the drawdown floor adjustable**, **loosen position and risk limits.** |
| Not loosened | The research freeze was not chosen. The frozen forward test (F1-F4) keeps running untouched to the 2027-05-14 review. |
| Approach | Plan doc first. |

## What exists today (checked 2026-12-04)

| Area | Today | Where |
|---|---|---|
| Market data | All 8 venues answer bars, ticker and order book (Binance, OKX, Bybit, KuCoin, Bitget, Gate, Kraken, Coinbase). Public, unsigned. | `shared/trading/v6Exchanges.js` |
| Signed orders | Only **OKX** (demo only: a Phase 1 guard refuses live OKX) and **Kraken** (no testnet, all live). The other 6 venues have no order code. | `base44/shared/okxExchange.ts`, `krakenExchange.ts`, `base44/functions/liveOrderExecution` |
| Stored exchange keys | **None.** There is no `ExchangeConnection` file in `data/entities`. | `base44/functions/exchangeCredentials` (encrypts keys) |
| Real-money lock | PAPER_ONLY, 9 layers; released only by an env var plus a marker file plus a restart. | `docs/rebuild/paper-lock.md` |
| Strategy shape | `defineStrategy({ id, name, timeframe: '1d'/'4h', universe, signals(ctx) })` | `shared/trading/v6Strategies.js` |
| Backtest engine | Walk-forward simulator with costs, exits and stats. | `v6Sim.js`, `v6Core.js`, `v6Stats.js` |
| Paper fills | Fills walk the real order book, with fees, slippage and funding. | `v6Paper.js` |
| Risk | Per-trade risk 0.5%, max position 20%, daily loss 2%, drawdown ladder, permanent -30% floor. `HARD_CEILINGS` caps every setting (e.g. per-trade risk ≤ 1%, position ≤ 25%). | `v6Risk.js`, `v6Floor.js` |
| Gate | A strategy trades only if it passes D1-D8. None of 524 trials has, so V6 holds cash. | `docs/rebuild/CONTRACT.md` |
| Strategy Lab | 4 paper accounts (trend, composite, exposure), hourly, separate from V6. | `strategyLab.js`, `strategyLabWorker` |

**Honest context.** The gate did not block good strategies: every one of 524 backtested trials
failed it, and the legacy engine that traded freely lost $319.93 on 2026-11-05 (12 of 12 trades
stopped out). Removing the gate makes strategies tradeable, not profitable. The plan below keeps
the scorecard visible so this stays in view, and keeps real money behind switches only the user
can turn on.

## Target design

### 1. Strategy library (plug-ins)

- One strategy interface, extended from `defineStrategy`: universe (fixed list, top-N by volume,
  or a screen), timeframe (1d, 4h, 1h and 15m), `signals(ctx)` returning targets or
  orders, exits, sizing rule, and parameters with defaults.
- Starting library: everything already written. The Strategy Lab strategies (trend BTC/ETH,
  composite, exposure), the V6 reference strategies, and the research families (breakout, trend,
  cross-sectional momentum, mean reversion, low vol, carry...) as templates the user can turn on.
- Long-only spot first. The perp-short code on `research/perp-shorts` can be merged later as an
  option.

### 2. Backtest with a scorecard, not a gate

- Run any strategy on demand over any date range and any venue's history.
- Results page: return, drawdown, Sharpe, trades, costs, and the D1-D8 checks shown as
  **information** (pass/fail badges), plus the global trial count. Nothing is blocked by them.
- Every backtest is logged, so the trial count stays honest.

### 3. Deployments: strategy x exchange x mode

A **deployment** is one strategy running on one exchange with its own account:

| Field | Meaning |
|---|---|
| strategy + params | Which strategy, with which settings |
| exchange | Any of the 8 venues |
| mode | `paper` (default) or `live` |
| capital | Paper: any amount. Live: the amount the user allocates on that exchange |
| limits | Per-deployment risk settings (section 5) |
| state | running / paused / stopped, with equity curve, positions, orders, fills |

- Paper deployments use that exchange's own prices and order book (the hub already reads all 8),
  so paper results show each venue's real costs.
- The same strategy can run on several exchanges at once, side by side.
- One scheduler runs all deployments on their timeframe; fills go through the existing outbox
  pattern so a crash never double-writes.

### 4. Exchange adapters

One interface per venue: `balances()`, `markets()` (min size, lot, tick), `placeOrder()`,
`cancelOrder()`, `order()`, `openOrders()`, `fills(since)`.

| Venue | Paper | Live | Testnet for live checks |
|---|---|---|---|
| OKX | Phase 2 | Exists (demo); remove the Phase 1 guard behind the live switch | Yes (demo trading) |
| Kraken | Phase 2 | Exists | No |
| Binance | Phase 2 | New | Yes (spot testnet) |
| Bybit | Phase 2 | New | Yes |
| KuCoin, Bitget, Gate, Coinbase | Phase 2 | New, only where the user has an account | Partly |

Live adapters are built **only for exchanges the user actually has accounts with**, one at a
time, each tested on its testnet (or with a tiny real order where none exists) before use.

### 5. Risk: user-set, not hard-coded

- `HARD_CEILINGS` widened so the user can choose (e.g. per-trade risk up to 5%, position up to
  100%, gross exposure up to 100% spot). Defaults stay at today's values; the user loosens them per
  deployment.
- **Drawdown floor**: per deployment, adjustable from -5% to -90% or off. In paper it can be
  off; in live it defaults on at -30% and the user can change it.
- Kept for every live deployment (these are tools, not gates; the user sets the numbers):
  a daily loss stop, a max order size, and a **global kill switch** that cancels open orders and
  pauses every live deployment in one click.
- The drift monitor and signal gate become warnings on the deployment page, not demotions.

### 6. Going live (opt-in)

1. The master switch stays as it is today: env var plus marker file plus restart, set by the user
   only. Without it, every deployment is paper whatever the UI says.
2. Per exchange: the user enters API keys on the Exchanges page. The app checks the key cannot
   withdraw (where the exchange reports it) and shows the balance.
3. Per deployment: the user switches mode to live, confirms capital and limits, and types a
   confirmation. The first live order is capped small (user-set) until a fill is reconciled.
4. Every live order is logged before it is sent, reconciled against the exchange's fills each
   run, and shown on one Orders page. A mismatch pauses that deployment and alerts.

Claude does not enter keys, place orders or flip the switch; those steps stay with the user.

### 7. Pages

| Page | Contents |
|---|---|
| Strategies | Library, parameters, add or copy a strategy |
| Backtest | Run, compare, scorecard |
| Deployments | Every deployment by exchange: mode, equity, positions, limits, start/pause/stop |
| Orders | Every order and fill, paper and live, with reconciliation status |
| Exchanges | Keys, balances, health, live-ready status per venue |
| Risk | Global kill switch, master switch status, per-deployment limit overview |

V6 Mission Control and Strategy Lab stay readable during the move; Legacy stays paused.

## What changes and what stays

| Changed | Stays as is |
|---|---|
| D1-D8 gate becomes a scorecard | PAPER_ONLY master switch (env + marker) |
| `HARD_CEILINGS` widened, limits per deployment | Forward test F1-F4 to 2027-05-14 |
| Drawdown floor adjustable or off per deployment | Exposure account and its pre-registered rules |
| Drift and signal gate become warnings | Arb logger, research history and trial count |
| New: deployments, adapters, Orders page, kill switch | Legacy engine paused; never run two engines on one portfolio |

## Phases

Each phase ends with tests green, a PR, and the user's OK before the next starts.

| # | Phase | Done when |
|---|---|---|
| 1 | Strategy interface + library + backtest scorecard | Any library strategy backtests from the UI; scorecard shows D1-D8 as badges; trial log works |
| 2 | Paper deployments on all 8 venues | A strategy runs paper on several exchanges at once using each venue's book; equity and fills shown |
| 3 | Risk settings per deployment | Widened ceilings, adjustable floor, daily loss stop, kill switch; tests cover each |
| 4 | Live adapters, one exchange at a time, **Binance first** | Each adapter passes its testnet run: place, cancel, fill, reconcile, minimum-order handling |
| 5 | Live opt-in flow + Orders page + reconciliation | User can arm one deployment on one exchange; a forced mismatch pauses it |
| 6 | Retire the old V6 gate path; merge Mission Control into the new pages | Mission Control panels live in Deployments, Exchanges and Risk; old pages removed with the user's OK |

Rough size: phases 1-3 are the bulk of the work and touch no real money. Phases 4-5 depend on
which exchanges the user has accounts with.

## Rollback

- Each phase is its own branch and PR; reverting the merge commit undoes it.
- Before phase 2 and phase 5, back up `data/entities` to `data/snapshots/pre-v7-phaseN`.
- The PAPER_ONLY master switch is not touched until phase 5, so phases 1-4 cannot place a real
  order.

## User answers (2026-12-04)

| Question | Answer | Effect on the plan |
|---|---|---|
| Exchange accounts | **Binance only** for now; others to be opened later | Phase 4 builds the **Binance** live adapter first, tested on the Binance spot testnet. OKX and Kraken (code exists) and the rest follow only when the user opens accounts there. Paper still runs on all 8. |
| Live capital | **$100 to $500 per exchange** | Live sizing must respect each exchange's minimum order (Binance: about $5 to $10 notional per order, per symbol filters read from `exchangeInfo`). At $100 the per-trade risk and position settings are checked against those minimums, and an order that would fall below a minimum is skipped and logged, not rounded up. Live capital per deployment is capped at what the user allocates. |
| 1h and 15m timeframes | **Yes, in phase 1** | `defineStrategy` accepts `1d`, `4h`, `1h`, `15m`. Phase 1 adds intraday history (Binance klines first, OKX/Bybit for cross-venue) and the scheduler runs each deployment on its own bar close. Costs matter more on short bars, so the scorecard shows cost per trade and turnover. |
| V6 Mission Control | **Merge into the new pages** | Phase 6 moves its panels (engine status, exchange health, risk events, equity) into Deployments, Exchanges and Risk, then removes the old page. |
