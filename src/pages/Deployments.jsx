// V7 deployments (docs/rebuild/v7-plan.md, stage 2): each deployment is one strategy on
// one exchange with its own paper account, filled against that exchange's live order book.
// Started from the Workbench; managed here. Paper only.
import React, { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { base44 } from "@/api/base44Client";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Rocket, RefreshCw, Pause, Play, Square, Trash2, AlertTriangle } from "lucide-react";
import { format, formatDistanceToNow } from "date-fns";
import { LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from "recharts";
import { createPageUrl } from "@/components/utils";

const call = async (payload) => {
  const { data } = await base44.functions.invoke("v7Workbench", payload);
  if (data?.success === false) throw new Error(data.error);
  return data;
};
const errText = (e) => e?.body?.error || e?.message || String(e);
const pct = (v, d = 2) => (v == null || !Number.isFinite(v) ? "—" : `${v >= 0 ? "+" : ""}${(v * 100).toFixed(d)}%`);
const plain = (v, d = 1) => (v == null || !Number.isFinite(v) ? "—" : `${(v * 100).toFixed(d)}%`);
const money = (v, d = 2) => (v == null || !Number.isFinite(v) ? "—" : `$${v.toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d })}`);
const pnlCls = (v) => (v > 0 ? "text-emerald-400" : v < 0 ? "text-red-400" : "text-slate-300");
const coin = (s) => s.replace(/USDT$/, "");
const STATUS = {
  running: "bg-emerald-900 text-emerald-200",
  paused: "bg-amber-900 text-amber-200",
  stopped: "bg-slate-800 text-slate-300",
};

function Spark({ points }) {
  if (!points?.length || points.length < 2) return <span className="text-xs text-slate-500">—</span>;
  const vals = points.map((p) => p.equity);
  const lo = Math.min(...vals), hi = Math.max(...vals);
  const span = hi - lo || 1;
  const d = vals.map((v, i) => `${(i / (vals.length - 1)) * 100},${24 - ((v - lo) / span) * 22 - 1}`).join(" ");
  const up = vals.at(-1) >= vals[0];
  return (
    <svg viewBox="0 0 100 24" className="h-6 w-24" preserveAspectRatio="none" aria-hidden="true">
      <polyline points={d} fill="none" stroke={up ? "#34d399" : "#f87171"} strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

function Detail({ id, onClose }) {
  const q = useQuery({ queryKey: ["v7", "deployment", id], queryFn: () => call({ action: "deployment", id }), refetchInterval: 30_000 });
  const d = q.data?.deployment;
  const fills = q.data?.fills || [];
  const chart = useMemo(() => (d?.equityCurve || []).map((p) => ({ t: p.t, equity: p.equity })), [d]);
  if (q.isLoading) return <Card className="bg-slate-900/60 border-slate-800"><CardContent className="p-4 text-sm text-slate-400">Loading…</CardContent></Card>;
  if (q.error || !d) return <Card className="bg-slate-900/60 border-slate-800"><CardContent className="p-4 text-sm text-red-300">{errText(q.error)}</CardContent></Card>;
  return (
    <Card className="bg-slate-900/60 border-slate-800">
      <CardHeader className="pb-2">
        <div className="flex items-start justify-between gap-2">
          <div>
            <CardTitle className="text-base text-slate-100">{d.name}</CardTitle>
            <p className="text-xs text-slate-400">
              {d.params.symbols.map(coin).join(", ")} · fee {(d.feePct * 100).toFixed(2)}% · started {format(d.createdAt, "d MMM yyyy HH:mm")} · {d.decisions} decisions{d.missedBars ? `, ${d.missedBars} bars missed while the app was off` : ""}
            </p>
            <p className="text-xs text-slate-500">
              Risk: stop-loss {d.risk.stopLossPct ? plain(d.risk.stopLossPct) : "off"}, take-profit {d.risk.takeProfitPct ? plain(d.risk.takeProfitPct) : "off"}, max per coin {plain(d.risk.maxPositionPct, 0)}, drawdown floor {d.risk.floorPct ? plain(d.risk.floorPct, 0) : "off"}, daily loss stop {d.risk.dailyLossPct ? plain(d.risk.dailyLossPct) : "off"}, max order {d.risk.maxOrderUsd ? money(d.risk.maxOrderUsd, 0) : "off"}, time exit {d.risk.maxHoldBars ? `${d.risk.maxHoldBars} bars` : "off"}{d.haltedDay ? ` · daily stop hit ${d.haltedDay}` : ""} · <Link className="text-sky-400 underline" to={createPageUrl("Safety")}>edit limits</Link>
            </p>
          </div>
          <Button size="sm" variant="ghost" onClick={onClose}>Close</Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {d.stopReason && <div className="rounded-md border border-slate-700 bg-slate-950 p-2 text-sm text-slate-300">{d.stopReason}</div>}
        <div className="h-56">
          <ResponsiveContainer width="100%" height="100%">
            <LineChart data={chart} margin={{ top: 5, right: 10, left: 10, bottom: 5 }}>
              <CartesianGrid stroke="#1e293b" />
              <XAxis dataKey="t" type="number" domain={["dataMin", "dataMax"]} tickFormatter={(t) => format(t, "d MMM HH:mm")} stroke="#64748b" fontSize={11} />
              <YAxis stroke="#64748b" fontSize={11} tickFormatter={(v) => `$${v.toFixed(0)}`} width={60} domain={["auto", "auto"]} />
              <Tooltip contentStyle={{ background: "#0f172a", border: "1px solid #334155" }} labelFormatter={(t) => format(t, "d MMM yyyy HH:mm")} formatter={(v) => [money(v), "Equity"]} />
              <Line type="monotone" dataKey="equity" stroke="#3987e5" dot={false} strokeWidth={2} isAnimationActive={false} />
            </LineChart>
          </ResponsiveContainer>
        </div>
        <div className="grid gap-4 md:grid-cols-2">
          <div>
            <div className="mb-1 text-xs font-medium text-slate-300">Holdings</div>
            {Object.values(d.positions).length === 0 && <p className="text-sm text-slate-400">Cash only: {money(d.cash)}</p>}
            {Object.values(d.positions).map((p) => {
              const value = p.qty * (d.lastPrices[p.symbol] ?? 0);
              return (
                <div key={p.symbol} className="flex justify-between border-t border-slate-800 py-1 text-sm">
                  <span className="text-slate-200">{coin(p.symbol)} <span className="text-xs text-slate-500">{p.qty.toPrecision(6)}</span></span>
                  <span className={pnlCls(value - p.cost)}>{money(value)} ({pct(p.cost > 0 ? value / p.cost - 1 : 0)})</span>
                </div>
              );
            })}
            {Object.values(d.positions).length > 0 && <div className="flex justify-between border-t border-slate-800 py-1 text-sm text-slate-400"><span>Cash</span><span>{money(d.cash)}</span></div>}
          </div>
          <div>
            <div className="mb-1 text-xs font-medium text-slate-300">Notes</div>
            {(d.notes || []).length === 0 && <p className="text-sm text-slate-400">None.</p>}
            <div className="max-h-40 overflow-y-auto">
              {(d.notes || []).slice().reverse().map((n, i) => <div key={i} className="border-t border-slate-800 py-1 text-xs text-slate-400"><span className="text-slate-500">{format(n.t, "d MMM HH:mm")}</span> {n.text}</div>)}
            </div>
          </div>
        </div>
        <div>
          <div className="mb-1 text-xs font-medium text-slate-300">Paper fills ({fills.length})</div>
          <div className="max-h-64 overflow-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-slate-400"><tr><th className="py-1 pr-3">When</th><th className="pr-3">Coin</th><th className="pr-3">Side</th><th className="pr-3">Price</th><th className="pr-3">Amount</th><th className="pr-3">Fee</th><th className="pr-3">P&amp;L</th><th>Why</th></tr></thead>
              <tbody>
                {fills.slice().reverse().map((f, i) => (
                  <tr key={i} className="border-t border-slate-800">
                    <td className="py-1 pr-3 text-slate-400">{format(f.t, "d MMM HH:mm")}</td>
                    <td className="pr-3 text-slate-200">{coin(f.symbol)}</td>
                    <td className={`pr-3 ${f.side === "buy" ? "text-sky-300" : "text-amber-300"}`}>{f.side}</td>
                    <td className="pr-3 text-slate-300">{f.price.toPrecision(6)}</td>
                    <td className="pr-3 text-slate-300">{money(f.notional)}</td>
                    <td className="pr-3 text-slate-400">{money(f.fee, 3)}</td>
                    <td className={`pr-3 ${pnlCls(f.pnl)}`}>{f.side === "sell" ? money(f.pnl) : ""}</td>
                    <td className="text-slate-400">{f.reason}{f.complete === false ? " (partial)" : ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

export default function Deployments() {
  const qc = useQueryClient();
  const list = useQuery({ queryKey: ["v7", "deployments"], queryFn: () => call({ action: "deployments" }), refetchInterval: 30_000 });
  const venues = useQuery({ queryKey: ["v7", "venues"], queryFn: () => call({ action: "venues" }) });
  const risk = useQuery({ queryKey: ["v7", "risk"], queryFn: () => call({ action: "risk" }), refetchInterval: 30_000 });
  const [open, setOpen] = useState(null);
  const [venue, setVenue] = useState("all");
  const [err, setErr] = useState(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ["v7"] });
  const act = useMutation({
    mutationFn: ({ action, id }) => call({ action, id }),
    onSuccess: (_, v) => { setErr(null); if (v.action === "deleteDeployment" && open === v.id) setOpen(null); refresh(); },
    onError: (e) => setErr(errText(e)),
  });
  const tick = useMutation({ mutationFn: () => call({ action: "tick" }), onSuccess: refresh, onError: (e) => setErr(errText(e)) });

  const all = list.data?.deployments || [];
  const shown = venue === "all" ? all : all.filter((d) => d.venue === venue);
  const venueName = Object.fromEntries((venues.data?.venues || []).map((v) => [v.id, v.name]));
  const running = all.filter((d) => d.status === "running");
  const totals = all.filter((d) => d.status !== "stopped").reduce((a, d) => ({ capital: a.capital + d.capital, equity: a.equity + d.equity }), { capital: 0, equity: 0 });

  return (
    <div className="v7-form space-y-6 p-4 md:p-6">
      <div className="space-y-1">
        <h1 className="flex items-center gap-2 text-2xl font-bold text-slate-100"><Rocket className="h-6 w-6 text-sky-400" /> Deployments</h1>
        <p className="text-sm text-slate-400">
          Each deployment is one strategy on one exchange with its own paper account. Orders fill against that exchange's live order book with its fee; signals use Binance candles (OKX candles on OKX). Checked every minute. Paper only: no real orders.
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <Button onClick={() => tick.mutate()} disabled={tick.isPending || !running.length}>
          <RefreshCw className={`mr-2 h-4 w-4 ${tick.isPending ? "animate-spin" : ""}`} />{tick.isPending ? "Running…" : "Run now"}
        </Button>
        <select className="rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100" value={venue} onChange={(e) => setVenue(e.target.value)} aria-label="Filter by exchange">
          <option value="all">All exchanges</option>
          {(venues.data?.venues || []).map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
        </select>
        <span className="text-sm text-slate-400">
          {running.length} running · paper capital {money(totals.capital, 0)} · now {money(totals.equity)} <span className={pnlCls(totals.equity - totals.capital)}>({pct(totals.capital ? totals.equity / totals.capital - 1 : 0)})</span>
        </span>
      </div>
      {risk.data?.kill?.active && (
        <div className="rounded-md border border-red-700 bg-red-950/40 p-3 text-sm text-red-200">
          The kill switch is on: every deployment is paused. Release it on the <Link className="underline" to={createPageUrl("Safety")}>Risk &amp; kill switch</Link> page.
        </div>
      )}
      {(err || list.error) && <div className="rounded-md border border-red-800 bg-red-950/40 p-3 text-sm text-red-300">{err || errText(list.error)}</div>}

      {all.length === 0 && !list.isLoading && (
        <Card className="bg-slate-900/60 border-slate-800">
          <CardContent className="p-6 text-sm text-slate-400">
            No deployments yet. Run a backtest in the <Link className="text-sky-400 underline" to={createPageUrl("Workbench")}>Workbench</Link>, then press <b>Deploy</b> and pick the exchanges.
          </CardContent>
        </Card>
      )}

      {shown.length > 0 && (
        <Card className="bg-slate-900/60 border-slate-800">
          <CardContent className="overflow-x-auto p-0">
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-slate-400">
                <tr><th className="p-3">Deployment</th><th className="pr-3">Exchange</th><th className="pr-3">Status</th><th className="pr-3">Capital</th><th className="pr-3">Now</th><th className="pr-3">Return</th><th className="pr-3">Drawdown</th><th className="pr-3">Holding</th><th className="pr-3">Trend</th><th className="pr-3">Checked</th><th /></tr>
              </thead>
              <tbody>
                {shown.map((d) => (
                  <tr key={d.id} className={`cursor-pointer border-t border-slate-800 hover:bg-slate-800/40 ${open === d.id ? "bg-slate-800/60" : ""}`} onClick={() => setOpen(d.id)}>
                    <td className="p-3">
                      <div className="text-slate-200">{d.strategyName} <span className="text-xs text-slate-500">{d.tf}</span></div>
                      <div className="text-xs text-slate-500">{d.params.symbols.map(coin).join(", ")}</div>
                    </td>
                    <td className="pr-3 text-slate-300">{venueName[d.venue] || d.venue}{d.mode === "testnet" && <Badge className="ml-1 bg-amber-900 text-amber-200">test exchange</Badge>}{d.pendingOrder && <Badge className="ml-1 bg-slate-700 text-slate-200">settling order</Badge>}</td>
                    <td className="pr-3"><Badge className={STATUS[d.status]}>{d.status}</Badge>{d.lastError && <AlertTriangle className="ml-1 inline h-4 w-4 text-amber-400" aria-label={d.lastError} />}</td>
                    <td className="pr-3 text-slate-300">{money(d.capital, 0)}</td>
                    <td className="pr-3 text-slate-200">{money(d.equity)}</td>
                    <td className={`pr-3 ${pnlCls(d.returnPct)}`}>{pct(d.returnPct)}</td>
                    <td className="pr-3 text-slate-300">{plain(d.maxDrawdown)}</td>
                    <td className="pr-3 text-slate-400">{d.positions.length ? d.positions.map((p) => coin(p.symbol)).join(", ") : "cash"}</td>
                    <td className="pr-3"><Spark points={d.spark} /></td>
                    <td className="pr-3 text-xs text-slate-500">{d.lastTick ? formatDistanceToNow(d.lastTick, { addSuffix: true }) : "not yet"}</td>
                    <td className="pr-3" onClick={(e) => e.stopPropagation()}>
                      <div className="flex gap-1">
                        {d.status === "running" && <Button size="icon" variant="ghost" aria-label="Pause" title="Pause: keep the coins, stop deciding" onClick={() => act.mutate({ action: "pause", id: d.id })}><Pause className="h-4 w-4 text-slate-300" /></Button>}
                        {d.status === "paused" && <Button size="icon" variant="ghost" aria-label="Resume" title="Resume" onClick={() => act.mutate({ action: "resume", id: d.id })}><Play className="h-4 w-4 text-slate-300" /></Button>}
                        {d.status !== "stopped" && <Button size="icon" variant="ghost" aria-label="Stop" title="Stop for good: sell everything at the exchange's book" onClick={() => act.mutate({ action: "stop", id: d.id })}><Square className="h-4 w-4 text-red-300" /></Button>}
                        {d.status === "stopped" && <Button size="icon" variant="ghost" aria-label="Delete" title="Delete this stopped deployment" onClick={() => act.mutate({ action: "deleteDeployment", id: d.id })}><Trash2 className="h-4 w-4 text-slate-400" /></Button>}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </CardContent>
        </Card>
      )}

      {open && <Detail id={open} onClose={() => setOpen(null)} />}
    </div>
  );
}
