// V7 Strategy builder: make your own strategy from buy and sell rules picked from lists
// (indicator, comparison, number or indicator). Rules are stored as data and checked on the
// server against a fixed catalogue (shared/trading/v7Custom.js); nothing typed here is run
// as code. Saved strategies appear in the Workbench under "My strategies".
import React, { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { createPageUrl } from "@/components/utils";
import { base44 } from "@/api/base44Client";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Blocks, Plus, Trash2, Copy, Pencil, Save, X } from "lucide-react";

const call = async (payload) => {
  const { data } = await base44.functions.invoke("v7Workbench", payload);
  if (data?.success === false) throw new Error(data.error);
  return data;
};
const errText = (e) => e?.body?.error || e?.message || String(e);
const sel = "rounded-md border px-2 py-1.5 text-sm";

const newCond = (indicators) => ({ left: { ind: "rsi", ...indicators?.rsi?.fields }, op: "<", right: { num: 30 } });
const blank = (indicators) => ({
  name: "", description: "", symbols: "BTC, ETH",
  buy: { match: "all", conds: [newCond(indicators)] },
  sell: { match: "any", conds: [] },
});
const toForm = (d) => {
  const { text, ...rest } = JSON.parse(JSON.stringify(d));
  return { ...rest, symbols: d.symbols.map((s) => s.replace(/USDT$/, "")).join(", ") };
};

function operandText(o, indicators) {
  if (o.num !== undefined) return String(o.num === "" ? "?" : o.num);
  const spec = indicators[o.ind];
  if (!spec) return "?";
  const f = Object.keys(spec.fields).map((k) => o[k]);
  return f.length ? `${spec.short}(${f.join(", ")})` : spec.short;
}
function rulesText(def, indicators, ops) {
  const g = (grp) => grp.conds.map((c) => `${operandText(c.left, indicators)} ${ops[c.op]} ${operandText(c.right, indicators)}`).join(grp.match === "any" ? " OR " : " AND ");
  if (!def.buy.conds.length) return "Add a buy rule.";
  return `Buy when ${g(def.buy)}. ${def.sell.conds.length ? `Sell when ${g(def.sell)}.` : "Sell when the buy rules stop matching."}`;
}

function OperandEditor({ value, onChange, meta, allowNumber, label }) {
  const isNum = value.num !== undefined;
  const pick = (v) => {
    if (v === "__num") onChange({ num: 0 });
    else onChange({ ind: v, ...meta.indicators[v].fields });
  };
  const spec = !isNum ? meta.indicators[value.ind] : null;
  return (
    <div className="flex flex-wrap items-center gap-1">
      <select aria-label={label} className={sel} value={isNum ? "__num" : value.ind} onChange={(e) => pick(e.target.value)}>
        {allowNumber && <option value="__num">A number</option>}
        {Object.entries(meta.indicators).map(([k, s]) => <option key={k} value={k}>{s.label}</option>)}
      </select>
      {isNum && (
        <Input type="number" step="any" aria-label={`${label} value`} className="h-8 w-24" value={value.num} onChange={(e) => onChange({ num: e.target.value })} />
      )}
      {spec && Object.keys(spec.fields).map((f) => (
        <label key={f} className="flex items-center gap-1 text-xs text-slate-400">
          {meta.fieldLabels[f]}
          <Input type="number" step={f === "mult" ? "0.25" : "1"} min={f === "mult" ? "0.1" : "1"} aria-label={`${label} ${meta.fieldLabels[f]}`}
            className="h-8 w-20" value={value[f]} onChange={(e) => onChange({ ...value, [f]: e.target.value })} />
        </label>
      ))}
    </div>
  );
}

function RuleGroup({ title, group, onChange, meta, hint, required }) {
  const setCond = (i, c) => onChange({ ...group, conds: group.conds.map((x, j) => (j === i ? c : x)) });
  return (
    <div className="space-y-2 rounded-md border border-slate-800 p-3">
      <div className="flex flex-wrap items-center gap-2 text-sm text-slate-200">
        <span className="font-medium">{title} when</span>
        <select aria-label={`${title}: all or any`} className={sel} value={group.match} onChange={(e) => onChange({ ...group, match: e.target.value })}>
          <option value="all">ALL of these are true</option>
          <option value="any">ANY one of these is true</option>
        </select>
      </div>
      {hint && <p className="text-xs text-slate-500">{hint}</p>}
      {group.conds.map((c, i) => (
        <div key={i} className="flex flex-wrap items-center gap-2 rounded border border-slate-800 bg-slate-950/40 p-2">
          <span className="w-5 text-xs text-slate-500">{i + 1}.</span>
          <OperandEditor label={`${title} rule ${i + 1} left`} value={c.left} meta={meta} allowNumber={false} onChange={(left) => setCond(i, { ...c, left })} />
          <select aria-label={`${title} rule ${i + 1} comparison`} className={sel} value={c.op} onChange={(e) => setCond(i, { ...c, op: e.target.value })}>
            {Object.entries(meta.ops).map(([k, t]) => <option key={k} value={k}>{t}</option>)}
          </select>
          <OperandEditor label={`${title} rule ${i + 1} right`} value={c.right} meta={meta} allowNumber onChange={(right) => setCond(i, { ...c, right })} />
          {(!required || group.conds.length > 1) && (
            <Button variant="ghost" size="sm" aria-label={`Remove ${title} rule ${i + 1}`} onClick={() => onChange({ ...group, conds: group.conds.filter((_, j) => j !== i) })}><X className="h-4 w-4" /></Button>
          )}
        </div>
      ))}
      {group.conds.length < 10 && (
        <Button variant="outline" size="sm" onClick={() => onChange({ ...group, conds: [...group.conds, newCond(meta.indicators)] })}><Plus className="mr-1 h-4 w-4" />Add a {title.toLowerCase()} rule</Button>
      )}
    </div>
  );
}

export default function StrategyBuilder() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["v7", "custom"], queryFn: () => call({ action: "customList" }) });
  const meta = q.data;
  const [form, setForm] = useState(null);
  const [confirmDelete, setConfirmDelete] = useState(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ["v7"] });

  const save = useMutation({
    mutationFn: () => call({ action: "customSave", strategy: { ...form, id: form.id ?? undefined } }),
    onSuccess: (d) => { setForm(toForm(d.strategy)); refresh(); },
  });
  const del = useMutation({ mutationFn: (id) => call({ action: "customDelete", id }), onSuccess: (_, id) => { setConfirmDelete(null); if (form?.id === id) setForm(null); refresh(); } });

  const preview = useMemo(() => (form && meta ? rulesText(form, meta.indicators, meta.ops) : ""), [form, meta]);

  return (
    <div className="v7-form space-y-6 p-4 md:p-6">
      <div className="space-y-1">
        <h1 className="flex items-center gap-2 text-2xl font-bold text-slate-100"><Blocks className="h-6 w-6 text-sky-400" /> Strategy builder</h1>
        <p className="text-sm text-slate-400">Make your own strategy from simple rules. Saved strategies appear in the <Link className="text-sky-400 underline" to={createPageUrl("Workbench")}>Workbench</Link> under "My strategies", where you can backtest and deploy them like the built-in ones. To convert a Pine Script, paste it to Claude in chat.</p>
      </div>
      {q.error && <div className="rounded-md border border-red-800 bg-red-950/40 p-3 text-sm text-red-300">{errText(q.error)}</div>}

      <div className="grid gap-6 lg:grid-cols-[320px_1fr]">
        <Card className="h-fit border-slate-800 bg-slate-900/60">
          <CardHeader className="pb-2">
            <CardTitle className="flex items-center justify-between text-base text-slate-100">
              My strategies
              <Button size="sm" disabled={!meta} onClick={() => { setForm(blank(meta.indicators)); save.reset(); }}><Plus className="mr-1 h-4 w-4" />New</Button>
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-2">
            {meta && !meta.strategies.length && <p className="text-sm text-slate-400">None yet. Press New to make one.</p>}
            {meta?.strategies.map((d) => (
              <div key={d.id} className={`space-y-1 rounded-md border p-2 ${form?.id === d.id ? "border-sky-700 bg-sky-950/20" : "border-slate-800"}`}>
                <div className="text-sm font-medium text-slate-100">{d.name}</div>
                <div className="text-xs text-slate-400">{d.text}</div>
                <div className="flex flex-wrap gap-1">
                  <Button variant="ghost" size="sm" onClick={() => { setForm(toForm(d)); save.reset(); }}><Pencil className="mr-1 h-3 w-3" />Edit</Button>
                  <Button variant="ghost" size="sm" onClick={() => { const c = toForm(d); delete c.id; c.name = `${d.name} copy`.slice(0, 60); setForm(c); save.reset(); }}><Copy className="mr-1 h-3 w-3" />Copy</Button>
                  {confirmDelete === d.id ? (
                    <>
                      <Button variant="destructive" size="sm" disabled={del.isPending} onClick={() => del.mutate(d.id)}>Delete for good</Button>
                      <Button variant="ghost" size="sm" onClick={() => setConfirmDelete(null)}>Keep</Button>
                    </>
                  ) : (
                    <Button variant="ghost" size="sm" onClick={() => setConfirmDelete(d.id)}><Trash2 className="mr-1 h-3 w-3" />Delete</Button>
                  )}
                </div>
              </div>
            ))}
            {del.error && <div className="text-xs text-red-300">{errText(del.error)}</div>}
            <p className="pt-2 text-xs text-slate-500">Deleting or editing a strategy never changes a running deployment: each one keeps the rules it started with.</p>
          </CardContent>
        </Card>

        {!form ? (
          <Card className="border-slate-800 bg-slate-900/60"><CardContent className="space-y-2 p-6 text-sm text-slate-400">
            <p>Press <b>New</b> to start, or <b>Edit</b> one of yours.</p>
            <p>A strategy is a set of <b>buy rules</b> and <b>sell rules</b>, like "buy when RSI(14) is below 30 and close is above SMA(200); sell when RSI(14) is above 55". It holds an equal share of the money in each coin it is in.</p>
          </CardContent></Card>
        ) : meta && (
          <Card className="border-slate-800 bg-slate-900/60">
            <CardHeader className="pb-2"><CardTitle className="text-base text-slate-100">{form.id ? "Edit strategy" : "New strategy"}</CardTitle></CardHeader>
            <CardContent className="space-y-4">
              <div className="grid gap-3 md:grid-cols-2">
                <label className="space-y-1 text-xs text-slate-300">Name<Input value={form.name} maxLength={60} placeholder="e.g. RSI dip with trend" onChange={(e) => setForm({ ...form, name: e.target.value })} /></label>
                <label className="space-y-1 text-xs text-slate-300">Default coins<Input value={form.symbols} placeholder="BTC, ETH" onChange={(e) => setForm({ ...form, symbols: e.target.value })} /></label>
              </div>
              <label className="block space-y-1 text-xs text-slate-300">Notes (optional)<Input value={form.description} maxLength={500} placeholder="What the idea is, where it came from" onChange={(e) => setForm({ ...form, description: e.target.value })} /></label>

              <RuleGroup title="Buy" group={form.buy} meta={meta} required onChange={(buy) => setForm({ ...form, buy })} />
              <RuleGroup title="Sell" group={form.sell} meta={meta} onChange={(sell) => setForm({ ...form, sell })}
                hint="Optional. With no sell rules, it sells once the buy rules stop being true. Stop-loss, take-profit and the time exit are set in the Workbench." />

              <div className="rounded-md border border-sky-900 bg-sky-950/20 p-3 text-sm text-sky-100"><span className="text-xs text-sky-300">In words: </span>{preview}</div>
              <ul className="space-y-0.5 text-xs text-slate-500">
                <li>"Crosses above" is true only on the bar where the left side goes from at-or-below to above the right side.</li>
                <li>Rate of change is in %, so 2 means up 2% over the length. RSI runs 0 to 100. Highest high and lowest low look at the bars before the current one.</li>
                <li>Every number here becomes a setting in the Workbench, so you can try other values there without editing the rules.</li>
              </ul>
              <div className="flex flex-wrap items-center gap-2">
                <Button onClick={() => save.mutate()} disabled={save.isPending}><Save className="mr-1 h-4 w-4" />{save.isPending ? "Saving…" : "Save strategy"}</Button>
                <Button variant="ghost" onClick={() => { setForm(null); save.reset(); }}>Close</Button>
                {save.isSuccess && <span className="text-sm text-emerald-300">Saved. Choose it in the <Link className="underline" to={createPageUrl("Workbench")}>Workbench</Link> under "My strategies".</span>}
              </div>
              {save.error && <div className="rounded-md border border-red-800 bg-red-950/40 p-2 text-sm text-red-300">{errText(save.error)}</div>}
            </CardContent>
          </Card>
        )}
      </div>
    </div>
  );
}
