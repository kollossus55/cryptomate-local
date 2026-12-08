// V7 strategy workbench (docs/rebuild/v7-plan.md, phase 1): pick a strategy from the
// library, set it up, backtest it on Binance history (5m, 15m, 1h, 4h or 1d) and read the
// scorecard. The scorecard is information only: it never blocks a strategy.
import React, { useEffect, useMemo, useState } from "react";
import { base44 } from "@/api/base44Client";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Wrench, Play, Trash2, Info, AlertTriangle, Rocket } from "lucide-react";
import { Link } from "react-router-dom";
import { createPageUrl } from "@/components/utils";
import { format } from "date-fns";
import { LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from "recharts";

const call = async (payload) => {
  const { data } = await base44.functions.invoke("v7Workbench", payload);
  if (data?.success === false) throw new Error(data.error);
  return data;
};
const errText = (e) => e?.body?.error || e?.message || String(e);

const DAY = 86400000;
// Fee and slippage presets, in %. Binance's standard fee is 0.1% for limit and market orders alike;
// the BNB discount makes it 0.075%. A limit order pays no spread or slippage, but may not fill: the
// "limit, best case" preset assumes every one fills, so its results are an upper bound.
const COST_PRESETS = [
  { label: "Market orders", feePct: 0.1, slipPct: 0.05, hint: "Binance standard fee, small slippage (the default)" },
  { label: "Limit orders, best case", feePct: 0.075, slipPct: 0, hint: "BNB-discounted fee, no slippage, every order fills: an upper bound" },
  { label: "Zero costs (raw signal check)", feePct: 0, slipPct: 0, hint: "Shows whether the signal has any edge before costs. Not achievable." },
];
const costLabel = (c) => (c.feePct === 0 && c.slipPct === 0 ? "zero (raw signal check, not achievable)"
  : c.slipPct === 0 ? `fee ${(c.feePct * 100).toFixed(3)}%, no slippage (limit orders, best case)`
  : `fee ${(c.feePct * 100).toFixed(3)}%, slippage ${(c.slipPct * 100).toFixed(3)}%`);
const RANGE_DAYS = { "5m": 180, "15m": 365, "1h": 730, "4h": 1460, "1d": 1460 };
const isoDay = (t) => new Date(t).toISOString().slice(0, 10);
const pct = (v, d = 1) => (v == null || !Number.isFinite(v) ? "—" : `${v >= 0 ? "+" : ""}${(v * 100).toFixed(d)}%`);
const plain = (v, d = 1) => (v == null || !Number.isFinite(v) ? "—" : `${(v * 100).toFixed(d)}%`);
const num = (v, d = 2) => (v == null || !Number.isFinite(v) ? "—" : v.toFixed(d));
const money = (v) => (v == null || !Number.isFinite(v) ? "—" : `$${v.toLocaleString(undefined, { maximumFractionDigits: 0 })}`);
const pnlCls = (v) => (v > 0 ? "text-emerald-400" : v < 0 ? "text-red-400" : "text-slate-300");
const sel = "w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100";

function Field({ label, children, hint }) {
  return (
    <div className="space-y-1">
      <Label className="text-xs text-slate-300">{label}</Label>
      {children}
      {hint && <p className="text-[11px] text-slate-500">{hint}</p>}
    </div>
  );
}

function ParamInput({ spec, value, onChange }) {
  if (spec.type === "bool") {
    return (
      <label className="flex items-center gap-2 text-sm text-slate-200">
        <input type="checkbox" checked={Boolean(value)} onChange={(e) => onChange(e.target.checked)} />
        {spec.label}
      </label>
    );
  }
  if (spec.type === "symbols") {
    return (
      <Field label={spec.label} hint="Comma-separated, e.g. BTC, ETH, SOL (USDT pairs)">
        <Input className="bg-slate-950 border-slate-700" value={value} onChange={(e) => onChange(e.target.value)} />
      </Field>
    );
  }
  return (
    <Field label={spec.label} hint={`${spec.min} to ${spec.max}`}>
      <Input type="number" className="bg-slate-950 border-slate-700" min={spec.min} max={spec.max} step={spec.type === "int" ? 1 : spec.step} value={value} onChange={(e) => onChange(e.target.value)} />
    </Field>
  );
}

function Stat({ label, value, cls = "text-slate-100" }) {
  return (
    <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-3">
      <div className="text-xs text-slate-400">{label}</div>
      <div className={`text-lg font-semibold ${cls}`}>{value}</div>
    </div>
  );
}

function DeployPanel({ run }) {
  const qc = useQueryClient();
  const venues = useQuery({ queryKey: ["v7", "venues"], queryFn: () => call({ action: "venues" }) });
  const keys = useQuery({ queryKey: ["v7", "keys"], queryFn: () => call({ action: "keys" }) });
  const hasTestKey = Boolean(keys.data?.keys?.binance?.testnet?.saved);
  const [mode, setMode] = useState("paper");
  const [chosen, setChosen] = useState(["binance"]);
  const [capital, setCapital] = useState(500);
  const testnet = mode === "testnet";
  const targets = testnet ? ["binance"] : chosen;
  const deploy = useMutation({
    mutationFn: () => call({ action: "deploy", runId: run.id, mode, venues: targets, capital: Number(capital) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["v7", "deployments"] }),
  });
  const toggle = (id) => setChosen((c) => (c.includes(id) ? c.filter((x) => x !== id) : [...c, id]));
  return (
    <div className="space-y-3 rounded-md border border-sky-900 bg-sky-950/20 p-3">
      <div className="flex items-center gap-2 text-sm font-medium text-slate-100"><Rocket className="h-4 w-4 text-sky-400" /> Deploy these settings</div>
      <div className="flex flex-wrap gap-4 text-sm text-slate-200">
        <label className="flex items-center gap-1"><input type="radio" name="deploy-mode" checked={!testnet} onChange={() => setMode("paper")} /> Paper</label>
        <label className={`flex items-center gap-1 ${hasTestKey ? "" : "opacity-50"}`}><input type="radio" name="deploy-mode" disabled={!hasTestKey} checked={testnet} onChange={() => setMode("testnet")} /> Binance test exchange</label>
        {!hasTestKey && <Link className="text-xs text-sky-400 underline" to={createPageUrl("ExchangeKeys")}>add a test exchange key</Link>}
      </div>
      <p className="text-xs text-slate-400">{testnet
        ? "Real orders on Binance's test exchange, with free test money. Nothing touches your real Binance account."
        : "One paper account per exchange, filling against each exchange's real order book with its fee. No orders are sent."}</p>
      {!testnet && <div className="flex flex-wrap gap-3">
        {(venues.data?.venues || []).map((v) => (
          <label key={v.id} className="flex items-center gap-1 text-sm text-slate-200">
            <input type="checkbox" checked={chosen.includes(v.id)} onChange={() => toggle(v.id)} />
            {v.name} <span className="text-xs text-slate-500">{(v.takerFeePct * 100).toFixed(2)}%</span>
          </label>
        ))}
      </div>}
      <div className="flex flex-wrap items-end gap-3">
        <Field label={testnet ? "Test money for this deployment ($)" : "Paper money per exchange ($)"}><Input type="number" className="w-40 bg-slate-950 border-slate-700" value={capital} onChange={(e) => setCapital(e.target.value)} /></Field>
        <Button onClick={() => deploy.mutate()} disabled={deploy.isPending || !targets.length}>{deploy.isPending ? "Starting…" : testnet ? "Deploy to the Binance test exchange" : `Deploy to ${chosen.length} exchange${chosen.length === 1 ? "" : "s"}`}</Button>
      </div>
      {deploy.error && <div className="text-sm text-red-300">{errText(deploy.error)}</div>}
      {deploy.data && (
        <div className="text-sm text-emerald-300">
          Started {deploy.data.deployments.length} {deploy.data.deployments[0]?.mode === "testnet" ? "test exchange" : "paper"} deployment{deploy.data.deployments.length === 1 ? "" : "s"}. <Link className="text-sky-400 underline" to={createPageUrl("Deployments")}>Open Deployments</Link>
        </div>
      )}
    </div>
  );
}

const defaultsFor = (strategy) => Object.fromEntries(Object.entries(strategy.params).map(([k, p]) => [k, p.type === "symbols" ? p.default.map((s) => s.replace(/USDT$/, "")).join(", ") : p.default]));

export default function Workbench() {
  const qc = useQueryClient();
  const meta = useQuery({ queryKey: ["v7", "strategies"], queryFn: () => call({ action: "strategies" }) });
  const runs = useQuery({ queryKey: ["v7", "runs"], queryFn: () => call({ action: "runs" }) });
  const strategies = meta.data?.strategies || [];

  const [strategyId, setStrategyId] = useState("sma_trend");
  const strategy = useMemo(() => strategies.find((s) => s.id === strategyId), [strategies, strategyId]);
  const [tf, setTf] = useState("1d");
  const [params, setParams] = useState({});
  const [from, setFrom] = useState(isoDay(Date.now() - RANGE_DAYS["1d"] * DAY));
  const [to, setTo] = useState(isoDay(Date.now()));
  const [equity, setEquity] = useState(10000);
  const [costs, setCosts] = useState({ feePct: 0.1, slipPct: 0.05 });
  const [risk, setRisk] = useState({ stopLossPct: 0, takeProfitPct: 0, maxPositionPct: 100, floorPct: 0, dailyLossPct: 0, maxOrderUsd: 0, maxHoldBars: 0 });
  const [current, setCurrent] = useState(null);

  useEffect(() => {
    if (!strategy) return;
    setParams(defaultsFor(strategy));
    if (!strategy.timeframes.includes(tf)) setTf(strategy.defaultTimeframe);
  }, [strategy]); // eslint-disable-line react-hooks/exhaustive-deps

  const pickTf = (next) => {
    setTf(next);
    setFrom(isoDay(Date.now() - RANGE_DAYS[next] * DAY));
  };

  const run = useMutation({
    mutationFn: () => call({
      action: "backtest", strategyId, tf, params, from, to: `${to}T23:59:59Z`, initialEquity: Number(equity),
      costs: { feePct: costs.feePct / 100, slipPct: costs.slipPct / 100 },
      risk: { stopLossPct: risk.stopLossPct / 100, takeProfitPct: risk.takeProfitPct / 100, maxPositionPct: risk.maxPositionPct / 100, floorPct: risk.floorPct / 100, dailyLossPct: risk.dailyLossPct / 100, maxOrderUsd: Number(risk.maxOrderUsd), maxHoldBars: Number(risk.maxHoldBars) },
    }),
    onSuccess: (d) => { setCurrent(d.run); qc.invalidateQueries({ queryKey: ["v7"] }); },
  });
  const open = useMutation({ mutationFn: (id) => call({ action: "run", id }), onSuccess: (d) => setCurrent(d.run) });
  const del = useMutation({
    mutationFn: (id) => call({ action: "deleteRun", id }),
    onSuccess: (_, id) => { if (current?.id === id) setCurrent(null); qc.invalidateQueries({ queryKey: ["v7", "runs"] }); },
  });

  const s = current?.summary;
  const chart = useMemo(() => (current?.curve || []).map((p) => ({ t: p.t, equity: p.equity })), [current]);

  return (
    <div className="v7-form space-y-6 p-4 md:p-6">
      <div className="space-y-1">
        <h1 className="flex items-center gap-2 text-2xl font-bold text-slate-100"><Wrench className="h-6 w-6 text-sky-400" /> Strategy Workbench</h1>
        <p className="text-sm text-slate-400">
          Pick a strategy, set it up and backtest it on Binance history. The scorecard shows the old V6 pass tests for information only; nothing here stops you from trying a strategy. Paper and live trading on each exchange come in the next stages.
        </p>
        {meta.data && (
          <p className="text-xs text-slate-500">Strategies tried so far: {meta.data.trialCount} ({meta.data.v6TrialCount} in V6 research, {meta.data.trialCount - meta.data.v6TrialCount} here). The more you try, the more likely one looks good by luck.</p>
        )}
      </div>

      {meta.error && <div className="rounded-md border border-red-800 bg-red-950/40 p-3 text-sm text-red-300">{errText(meta.error)}</div>}

      <div className="grid gap-6 lg:grid-cols-[380px_1fr]">
        <Card className="bg-slate-900/60 border-slate-800 h-fit">
          <CardHeader className="pb-2"><CardTitle className="text-base text-slate-100">Set up a backtest</CardTitle></CardHeader>
          <CardContent className="space-y-4">
            <Field label="Strategy">
              <select className={sel} value={strategyId} onChange={(e) => setStrategyId(e.target.value)}>
                {strategies.map((x) => <option key={x.id} value={x.id}>{x.family}: {x.name}</option>)}
              </select>
            </Field>
            {strategy && <p className="text-xs text-slate-400">{strategy.description}</p>}
            <p className="text-xs text-slate-500">Want your own? <Link className="text-sky-400 underline" to={createPageUrl("StrategyBuilder")}>Build a strategy from rules</Link>.</p>
            <Field label="Timeframe (one bar)">
              <select className={sel} value={tf} onChange={(e) => pickTf(e.target.value)}>
                {(strategy?.timeframes || []).map((x) => <option key={x} value={x}>{x}</option>)}
              </select>
            </Field>
            {strategy && Object.entries(strategy.params).filter(([, spec]) => !spec.when || params[spec.when]).map(([k, spec]) => (
              <ParamInput key={k} spec={spec} value={params[k] ?? ""} onChange={(v) => setParams((p) => ({ ...p, [k]: v }))} />
            ))}
            <div className="grid grid-cols-2 gap-3">
              <Field label="From"><Input type="date" className="bg-slate-950 border-slate-700" value={from} onChange={(e) => setFrom(e.target.value)} /></Field>
              <Field label="To"><Input type="date" className="bg-slate-950 border-slate-700" value={to} onChange={(e) => setTo(e.target.value)} /></Field>
            </div>
            <Field label="Starting money ($)"><Input type="number" className="bg-slate-950 border-slate-700" value={equity} onChange={(e) => setEquity(e.target.value)} /></Field>
            <div className="flex flex-wrap gap-1">
              {COST_PRESETS.map((p) => (
                <button key={p.label} type="button" title={p.hint}
                  className={`rounded border px-2 py-0.5 text-xs ${Number(costs.feePct) === p.feePct && Number(costs.slipPct) === p.slipPct ? "border-sky-500 bg-sky-950 text-sky-200" : "border-slate-700 bg-slate-900 text-slate-300 hover:border-slate-500"}`}
                  onClick={() => setCosts({ feePct: p.feePct, slipPct: p.slipPct })}>{p.label}</button>
              ))}
            </div>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Fee per trade (%)"><Input type="number" step="0.01" className="bg-slate-950 border-slate-700" value={costs.feePct} onChange={(e) => setCosts((c) => ({ ...c, feePct: e.target.value }))} /></Field>
              <Field label="Slippage (%)"><Input type="number" step="0.01" className="bg-slate-950 border-slate-700" value={costs.slipPct} onChange={(e) => setCosts((c) => ({ ...c, slipPct: e.target.value }))} /></Field>
            </div>
            <div className="space-y-2 rounded-md border border-slate-800 p-3">
              <div className="text-xs font-medium text-slate-300">Risk settings (0 = off)</div>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Stop-loss (%)"><Input type="number" step="0.5" className="bg-slate-950 border-slate-700" value={risk.stopLossPct} onChange={(e) => setRisk((r) => ({ ...r, stopLossPct: e.target.value }))} /></Field>
                <Field label="Take-profit (%)"><Input type="number" step="0.5" className="bg-slate-950 border-slate-700" value={risk.takeProfitPct} onChange={(e) => setRisk((r) => ({ ...r, takeProfitPct: e.target.value }))} /></Field>
                <Field label="Max per coin (%)"><Input type="number" step="5" className="bg-slate-950 border-slate-700" value={risk.maxPositionPct} onChange={(e) => setRisk((r) => ({ ...r, maxPositionPct: e.target.value }))} /></Field>
                <Field label="Drawdown floor (%)"><Input type="number" step="5" className="bg-slate-950 border-slate-700" value={risk.floorPct} onChange={(e) => setRisk((r) => ({ ...r, floorPct: e.target.value }))} /></Field>
                <Field label="Daily loss stop (%)"><Input type="number" step="1" className="bg-slate-950 border-slate-700" value={risk.dailyLossPct} onChange={(e) => setRisk((r) => ({ ...r, dailyLossPct: e.target.value }))} /></Field>
                <Field label="Max order ($)"><Input type="number" step="10" className="bg-slate-950 border-slate-700" value={risk.maxOrderUsd} onChange={(e) => setRisk((r) => ({ ...r, maxOrderUsd: e.target.value }))} /></Field>
                <Field label="Time exit (bars)" hint={`Sell after this many ${tf} bars if nothing else has`}><Input type="number" step="1" min="0" className="bg-slate-950 border-slate-700" value={risk.maxHoldBars} onChange={(e) => setRisk((r) => ({ ...r, maxHoldBars: e.target.value }))} /></Field>
              </div>
            </div>
            <Button className="w-full" onClick={() => run.mutate()} disabled={run.isPending || !strategy}>
              <Play className="mr-2 h-4 w-4" />{run.isPending ? "Running…" : "Run backtest"}
            </Button>
            {run.isPending && <p className="text-xs text-slate-400">The first run on a coin and timeframe downloads its price history, which can take a minute on 15m bars and a few minutes on 5m. Later runs use the saved copy.</p>}
            {run.error && <div className="rounded-md border border-red-800 bg-red-950/40 p-2 text-sm text-red-300">{errText(run.error)}</div>}
          </CardContent>
        </Card>

        <div className="space-y-6 min-w-0">
          {!current && (
            <Card className="bg-slate-900/60 border-slate-800"><CardContent className="p-6 text-sm text-slate-400">Run a backtest, or open a saved one below.</CardContent></Card>
          )}
          {current && s && (
            <>
              <Card className="bg-slate-900/60 border-slate-800">
                <CardHeader className="pb-2">
                  <CardTitle className="text-base text-slate-100">{current.strategyName} · {current.tf} · {current.params.symbols.map((x) => x.replace(/USDT$/, "")).join(", ")}</CardTitle>
                  <p className="text-xs text-slate-400">{format(s.from, "d MMM yyyy")} to {format(s.to, "d MMM yyyy")} · {s.bars.toLocaleString()} bars · run {format(current.ts, "d MMM HH:mm")}</p>
                </CardHeader>
                <CardContent className="space-y-4">
                  <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                    <Stat label="Total return" value={pct(s.totalReturn)} cls={pnlCls(s.totalReturn)} />
                    <Stat label="Yearly return" value={pct(s.cagr)} cls={pnlCls(s.cagr)} />
                    <Stat label="Sharpe" value={num(s.sharpe)} />
                    <Stat label="Worst drawdown" value={plain(s.maxDrawdown)} />
                    <Stat label="Closed trades" value={s.closedTrades} />
                    <Stat label="Win rate" value={plain(s.winRate, 0)} />
                    <Stat label="Costs paid" value={money(s.costsPaid)} />
                    <Stat label="Time invested" value={plain(s.avgInvested, 0)} />
                  </div>
                  <div className="text-xs text-slate-400">
                    Buy-and-hold of the same coins: {pct(current.scorecard.benchmark.totalReturn)}, Sharpe {num(current.scorecard.benchmark.sharpe)}, worst drawdown {plain(current.scorecard.benchmark.maxDrawdown)}.
                    {s.stopLosses + s.takeProfits > 0 && ` Stops hit: ${s.stopLosses}, take-profits: ${s.takeProfits}.`}
                    {s.floorHit && ` Drawdown floor hit on ${format(s.floorHit, "d MMM yyyy")}; trading stopped.`}
                    {s.dailyStops > 0 && ` Daily loss stop hit ${s.dailyStops} time${s.dailyStops === 1 ? "" : "s"}.`}
                    {s.timeExits > 0 && ` Time exits: ${s.timeExits}.`}
                    {s.closedTrades > 0 && ` Average per trade ${pct(s.avgTradePct)} after costs.`}
                    {current.costs && ` Costs: ${costLabel(current.costs)}.`}
                  </div>
                  <div className="h-64">
                    <ResponsiveContainer width="100%" height="100%">
                      <LineChart data={chart} margin={{ top: 5, right: 10, left: 10, bottom: 5 }}>
                        <CartesianGrid stroke="#1e293b" />
                        <XAxis dataKey="t" type="number" domain={["dataMin", "dataMax"]} tickFormatter={(t) => format(t, "MMM yy")} stroke="#64748b" fontSize={11} />
                        <YAxis stroke="#64748b" fontSize={11} tickFormatter={(v) => `$${Math.round(v).toLocaleString()}`} width={70} domain={["auto", "auto"]} />
                        <Tooltip contentStyle={{ background: "#0f172a", border: "1px solid #334155" }} labelFormatter={(t) => format(t, "d MMM yyyy HH:mm")} formatter={(v) => [money(v), "Equity"]} />
                        <Line type="monotone" dataKey="equity" stroke="#3987e5" dot={false} strokeWidth={2} isAnimationActive={false} />
                      </LineChart>
                    </ResponsiveContainer>
                  </div>
                  <DeployPanel key={current.id} run={current} />
                  {current.warnings?.length > 0 && (
                    <div className="flex gap-2 rounded-md border border-amber-800 bg-amber-950/30 p-2 text-xs text-amber-200"><AlertTriangle className="h-4 w-4 shrink-0" />{current.warnings.join(" · ")}</div>
                  )}
                </CardContent>
              </Card>

              <Card className="bg-slate-900/60 border-slate-800">
                <CardHeader className="pb-2">
                  <CardTitle className="flex items-center gap-2 text-base text-slate-100">Scorecard <Badge variant="outline" className="border-slate-600 text-slate-300">{current.scorecard.passed} of 8</Badge> <span className="text-xs font-normal text-slate-400">information only</span></CardTitle>
                </CardHeader>
                <CardContent className="space-y-3">
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead className="text-left text-xs text-slate-400"><tr><th className="py-1 pr-3">Test</th><th className="pr-3">Result</th><th className="pr-3">Value</th><th>Needs</th></tr></thead>
                      <tbody>
                        {current.scorecard.checks.map((c) => (
                          <tr key={c.id} className="border-t border-slate-800 align-top">
                            <td className="py-2 pr-3 text-slate-200"><span className="text-slate-500">{c.id}</span> {c.label}{c.detail && <div className="text-[11px] text-slate-500">{c.detail}</div>}</td>
                            <td className="pr-3"><Badge className={c.pass ? "bg-emerald-900 text-emerald-200" : "bg-slate-800 text-slate-300"}>{c.pass ? "Pass" : "Fail"}</Badge></td>
                            <td className="pr-3 text-slate-300">{c.value}</td>
                            <td className="text-slate-400">{c.need}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <ul className="space-y-1 text-xs text-slate-400">
                    {current.scorecard.notes.map((n) => <li key={n} className="flex gap-2"><Info className="mt-0.5 h-3 w-3 shrink-0" />{n}</li>)}
                  </ul>
                </CardContent>
              </Card>

              <div className="grid gap-6 md:grid-cols-2">
                <Card className="bg-slate-900/60 border-slate-800">
                  <CardHeader className="pb-2"><CardTitle className="text-base text-slate-100">Profit by coin and year</CardTitle></CardHeader>
                  <CardContent className="grid grid-cols-2 gap-4 text-sm">
                    <div>{Object.entries(s.profitBySymbol).sort((a, b) => b[1] - a[1]).map(([k, v]) => <div key={k} className="flex justify-between"><span className="text-slate-300">{k.replace(/USDT$/, "")}</span><span className={pnlCls(v)}>{money(v)}</span></div>)}</div>
                    <div>{Object.entries(s.profitByYear).sort().map(([k, v]) => <div key={k} className="flex justify-between"><span className="text-slate-300">{k}</span><span className={pnlCls(v)}>{money(v)}</span></div>)}</div>
                  </CardContent>
                </Card>
                <Card className="bg-slate-900/60 border-slate-800">
                  <CardHeader className="pb-2"><CardTitle className="text-base text-slate-100">Last closed trades</CardTitle></CardHeader>
                  <CardContent className="max-h-64 overflow-y-auto text-sm">
                    {current.closedTrades.length === 0 && <p className="text-slate-400">No closed trades.</p>}
                    {current.closedTrades.slice(-30).reverse().map((t, i) => (
                      <div key={i} className="flex justify-between border-t border-slate-800 py-1">
                        <span className="text-slate-300">{t.symbol.replace(/USDT$/, "")} <span className="text-xs text-slate-500">{format(t.exitT, "d MMM yy HH:mm")} · {t.reason}</span></span>
                        <span className={pnlCls(t.pnl)}>{pct(t.returnPct)}</span>
                      </div>
                    ))}
                  </CardContent>
                </Card>
              </div>
            </>
          )}

          <Card className="bg-slate-900/60 border-slate-800">
            <CardHeader className="pb-2"><CardTitle className="text-base text-slate-100">Saved backtests</CardTitle></CardHeader>
            <CardContent className="overflow-x-auto">
              {runs.data?.runs?.length ? (
                <table className="w-full text-sm">
                  <thead className="text-left text-xs text-slate-400"><tr><th className="py-1 pr-3">When</th><th className="pr-3">Strategy</th><th className="pr-3">TF</th><th className="pr-3">Coins</th><th className="pr-3">Return</th><th className="pr-3">Sharpe</th><th className="pr-3">Drawdown</th><th className="pr-3">Score</th><th /></tr></thead>
                  <tbody>
                    {runs.data.runs.map((r) => (
                      <tr key={r.id} className={`border-t border-slate-800 cursor-pointer hover:bg-slate-800/40 ${current?.id === r.id ? "bg-slate-800/60" : ""}`} onClick={() => open.mutate(r.id)}>
                        <td className="py-1 pr-3 text-slate-400">{format(r.ts, "d MMM HH:mm")}</td>
                        <td className="pr-3 text-slate-200">{r.strategyName}</td>
                        <td className="pr-3 text-slate-300">{r.tf}</td>
                        <td className="pr-3 text-slate-400">{(r.params?.symbols || []).map((x) => x.replace(/USDT$/, "")).join(", ")}</td>
                        <td className={`pr-3 ${pnlCls(r.summary?.totalReturn)}`}>{pct(r.summary?.totalReturn)}</td>
                        <td className="pr-3 text-slate-300">{num(r.summary?.sharpe)}</td>
                        <td className="pr-3 text-slate-300">{plain(r.summary?.maxDrawdown)}</td>
                        <td className="pr-3 text-slate-300">{r.passed ?? "—"}/8</td>
                        <td><Button size="icon" variant="ghost" aria-label="Delete saved backtest" onClick={(e) => { e.stopPropagation(); del.mutate(r.id); }}><Trash2 className="h-4 w-4 text-slate-400" /></Button></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : <p className="text-sm text-slate-400">No saved backtests yet.</p>}
              <p className="mt-2 text-xs text-slate-500">Deleting a saved backtest keeps it in the count of strategies tried.</p>
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}
