// V7 risk page (docs/rebuild/v7-plan.md, stages 3-4): the kill switch, the real-money lock
// state, and every deployment's limits in one place, editable. All limits are the user's
// own choices; 0 turns one off.
import React, { useEffect, useState } from "react";
import { base44 } from "@/api/base44Client";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { ShieldAlert, Lock, Power, Save } from "lucide-react";
import { format } from "date-fns";

const call = async (payload) => {
  const { data } = await base44.functions.invoke("v7Workbench", payload);
  if (data?.success === false) throw new Error(data.error);
  return data;
};
const errText = (e) => e?.body?.error || e?.message || String(e);

// Shown as percentages except the order cap, which is dollars.
const FIELDS = [
  { key: "stopLossPct", label: "Stop-loss %", pct: true },
  { key: "takeProfitPct", label: "Take-profit %", pct: true },
  { key: "maxPositionPct", label: "Max per coin %", pct: true },
  { key: "floorPct", label: "Drawdown floor %", pct: true },
  { key: "dailyLossPct", label: "Daily loss stop %", pct: true },
  { key: "maxOrderUsd", label: "Max order $", pct: false },
  { key: "maxHoldBars", label: "Time exit (bars)", pct: false },
];
const toForm = (risk) => Object.fromEntries(FIELDS.map((f) => [f.key, f.pct ? +((risk?.[f.key] ?? 0) * 100).toFixed(4) : risk?.[f.key] ?? 0]));
const fromForm = (form) => Object.fromEntries(FIELDS.map((f) => [f.key, f.pct ? Number(form[f.key]) / 100 : Number(form[f.key])]));

function LimitsRow({ d, onSaved }) {
  const [form, setForm] = useState(toForm(d.risk));
  useEffect(() => setForm(toForm(d.risk)), [d.risk]);
  const save = useMutation({ mutationFn: () => call({ action: "updateRisk", id: d.id, risk: fromForm(form) }), onSuccess: onSaved });
  const dirty = JSON.stringify(form) !== JSON.stringify(toForm(d.risk));
  const locked = d.status === "stopped";
  return (
    <tr className="border-t border-slate-800 align-top">
      <td className="py-2 pr-3">
        <div className="text-slate-200">{d.strategyName} <span className="text-xs text-slate-500">{d.tf}</span></div>
        <div className="text-xs text-slate-500">{d.venue} · {d.status}{d.pausedByKill ? " (kill switch)" : ""}</div>
      </td>
      {FIELDS.map((f) => (
        <td key={f.key} className="pr-2">
          <Input type="number" min="0" step={f.pct ? "0.5" : f.key === "maxHoldBars" ? "1" : "10"} disabled={locked} aria-label={`${f.label} for ${d.name}`}
            className="h-8 w-24 bg-slate-950 border-slate-700 text-sm" value={form[f.key]} onChange={(e) => setForm((x) => ({ ...x, [f.key]: e.target.value }))} />
        </td>
      ))}
      <td className="pr-2">
        {!locked && <Button size="sm" variant={dirty ? "default" : "ghost"} disabled={!dirty || save.isPending} onClick={() => save.mutate()}><Save className="mr-1 h-4 w-4" />{save.isPending ? "Saving" : "Save"}</Button>}
        {save.error && <div className="text-xs text-red-300">{errText(save.error)}</div>}
      </td>
    </tr>
  );
}

export default function Safety() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["v7", "risk"], queryFn: () => call({ action: "risk" }), refetchInterval: 30_000 });
  const [flatten, setFlatten] = useState(false);
  const [reason, setReason] = useState("");
  const refresh = () => qc.invalidateQueries({ queryKey: ["v7"] });
  const kill = useMutation({ mutationFn: () => call({ action: "kill", flatten, reason }), onSuccess: () => { setReason(""); setFlatten(false); refresh(); } });
  const release = useMutation({ mutationFn: () => call({ action: "release" }), onSuccess: refresh });

  const k = q.data?.kill;
  const live = (q.data?.deployments || []).filter((d) => d.status !== "stopped");
  const stopped = (q.data?.deployments || []).filter((d) => d.status === "stopped");

  return (
    <div className="v7-form space-y-6 p-4 md:p-6">
      <div className="space-y-1">
        <h1 className="flex items-center gap-2 text-2xl font-bold text-slate-100"><ShieldAlert className="h-6 w-6 text-sky-400" /> Risk &amp; kill switch</h1>
        <p className="text-sm text-slate-400">Every limit here is your choice, and 0 turns it off. Changes take effect on the next check, within a minute.</p>
      </div>
      {q.error && <div className="rounded-md border border-red-800 bg-red-950/40 p-3 text-sm text-red-300">{errText(q.error)}</div>}

      <div className="grid gap-6 md:grid-cols-2">
        <Card className={`border ${k?.active ? "border-red-700 bg-red-950/30" : "border-slate-800 bg-slate-900/60"}`}>
          <CardHeader className="pb-2"><CardTitle className="flex items-center gap-2 text-base text-slate-100"><Power className="h-5 w-5" /> Kill switch {k && <Badge className={k.active ? "bg-red-700 text-white" : "bg-slate-800 text-slate-300"}>{k.active ? "ON" : "off"}</Badge>}</CardTitle></CardHeader>
          <CardContent className="space-y-3 text-sm">
            {k?.active ? (
              <>
                <p className="text-red-200">On since {format(k.at, "d MMM yyyy HH:mm")}{k.reason ? `: ${k.reason}` : ""}. Every deployment is paused{k.flattened ? " and was sold to cash" : ", still holding its coins, with no stops checked"}. Nothing starts or resumes until you release it.</p>
                {k.unsold?.length > 0 && <p className="text-amber-300">{k.unsold.length} deployment(s) could not sell everything; check them on the Deployments page.</p>}
                <Button variant="outline" onClick={() => release.mutate()} disabled={release.isPending}>{release.isPending ? "Releasing…" : "Release and resume what it paused"}</Button>
                {release.error && <div className="text-red-300">{errText(release.error)}</div>}
              </>
            ) : (
              <>
                <p className="text-slate-300">Pauses every running deployment at once. Paused deployments keep their coins but make no decisions and check no stops, unless you also sell everything.</p>
                <label className="flex items-center gap-2 text-slate-200"><input type="checkbox" checked={flatten} onChange={(e) => setFlatten(e.target.checked)} /> Also sell everything at each exchange's prices</label>
                <Input className="bg-slate-950 border-slate-700" placeholder="Reason (optional)" value={reason} onChange={(e) => setReason(e.target.value)} />
                <Button className="bg-red-700 hover:bg-red-600" onClick={() => kill.mutate()} disabled={kill.isPending}>{kill.isPending ? "Stopping…" : flatten ? "Pause everything and sell" : "Pause everything"}</Button>
                {kill.error && <div className="text-red-300">{errText(kill.error)}</div>}
              </>
            )}
          </CardContent>
        </Card>

        <Card className="border-slate-800 bg-slate-900/60">
          <CardHeader className="pb-2"><CardTitle className="flex items-center gap-2 text-base text-slate-100"><Lock className="h-5 w-5" /> Real money</CardTitle></CardHeader>
          <CardContent className="space-y-2 text-sm text-slate-300">
            {q.data && (q.data.realMoneyLocked
              ? <p><Badge className="bg-emerald-900 text-emerald-200">Locked</Badge> No order can reach a real-money account. Deployments are paper, or use Binance's test exchange with test money.</p>
              : <p><Badge className="bg-red-700 text-white">Released</Badge> The real-money lock is released on this machine. V7 deployments are still paper or test exchange until stage 5.</p>)}
            <p className="text-xs text-slate-400">Binance's test exchange is available now (Exchange keys page). Real-money trading comes in stage 5: Binance first, switched on per deployment by you, with these limits applied to real orders. The kill switch also covers test exchange deployments.</p>
          </CardContent>
        </Card>
      </div>

      <Card className="border-slate-800 bg-slate-900/60">
        <CardHeader className="pb-2"><CardTitle className="text-base text-slate-100">Limits per deployment</CardTitle></CardHeader>
        <CardContent className="overflow-x-auto">
          {live.length === 0 ? <p className="text-sm text-slate-400">No running or paused deployments.</p> : (
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-slate-400"><tr><th className="py-1 pr-3">Deployment</th>{FIELDS.map((f) => <th key={f.key} className="pr-2">{f.label}</th>)}<th /></tr></thead>
              <tbody>{live.map((d) => <LimitsRow key={d.id} d={d} onSaved={refresh} />)}</tbody>
            </table>
          )}
          <ul className="mt-3 space-y-1 text-xs text-slate-400">
            <li><b>Stop-loss / take-profit</b>: sell a coin this far below / above what it cost. After either, the coin is not bought again until the strategy's own signal resets.</li>
            <li><b>Max per coin</b>: the most of the account in one coin.</li>
            <li><b>Drawdown floor</b>: the account this far below its start sells everything and stops for good.</li>
            <li><b>Daily loss stop</b>: the account this far below where the day began (UTC) sells everything; no buys until the next day.</li>
            <li><b>Max order</b>: the largest single buy in dollars. Orders under $5 are always skipped.</li>
            <li><b>Time exit</b>: sell a coin once it has been held this many bars of the deployment's timeframe; like a stop, it is not bought again until the strategy's signal resets.</li>
          </ul>
          {stopped.length > 0 && <p className="mt-2 text-xs text-slate-500">{stopped.length} stopped deployment(s) not shown.</p>}
        </CardContent>
      </Card>
    </div>
  );
}
