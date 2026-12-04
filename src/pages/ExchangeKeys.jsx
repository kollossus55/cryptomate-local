// V7 exchange keys (docs/rebuild/v7-plan.md, stage 4): the Binance spot TEST exchange key,
// stored encrypted on this machine (data/v7/keys.json), and a step-by-step check of the whole
// order path on the test exchange. The key and secret are never sent back to the browser.
// Real-account keys arrive in stage 5.
import React, { useState } from "react";
import { base44 } from "@/api/base44Client";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { KeyRound, CheckCircle2, XCircle, FlaskConical } from "lucide-react";
import { format } from "date-fns";

const call = async (payload) => {
  const { data } = await base44.functions.invoke("v7Workbench", payload);
  if (data?.success === false) throw new Error(data.error);
  return data;
};
const errText = (e) => e?.body?.error || e?.message || String(e);

export default function ExchangeKeys() {
  const qc = useQueryClient();
  const keys = useQuery({ queryKey: ["v7", "keys"], queryFn: () => call({ action: "keys" }) });
  const [apiKey, setApiKey] = useState("");
  const [apiSecret, setApiSecret] = useState("");
  const done = () => { setApiKey(""); setApiSecret(""); qc.invalidateQueries({ queryKey: ["v7", "keys"] }); };
  const save = useMutation({ mutationFn: () => call({ action: "saveKeys", venue: "binance", env: "testnet", apiKey, apiSecret }), onSuccess: done });
  const remove = useMutation({ mutationFn: () => call({ action: "deleteKeys", venue: "binance", env: "testnet" }), onSuccess: done });
  const check = useMutation({ mutationFn: () => call({ action: "binanceCheck", symbol: "BTCUSDT", quoteUsd: 20 }) });
  const t = keys.data?.keys?.binance?.testnet;

  return (
    <div className="v7-form space-y-6 p-4 md:p-6">
      <div className="space-y-1">
        <h1 className="flex items-center gap-2 text-2xl font-bold text-slate-100"><KeyRound className="h-6 w-6 text-sky-400" /> Exchange keys</h1>
        <p className="text-sm text-slate-400">Binance's test exchange first: real orders with free test money, so the whole order path can be proven before any real money is involved. Real-account keys come in stage 5.</p>
      </div>
      {keys.error && <div className="rounded-md border border-red-800 bg-red-950/40 p-3 text-sm text-red-300">{errText(keys.error)}</div>}

      <Card className="border-slate-800 bg-slate-900/60">
        <CardHeader className="pb-2">
          <CardTitle className="flex items-center gap-2 text-base text-slate-100">
            Binance test exchange {t && <Badge className={t.saved ? "bg-emerald-900 text-emerald-200" : "bg-slate-800 text-slate-300"}>{t.saved ? `key saved ${t.hint}` : "no key"}</Badge>}
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          <ol className="list-decimal space-y-1 pl-5 text-slate-300">
            <li>Go to <span className="font-mono text-sky-300">testnet.binance.vision</span> and sign in with GitHub. This is separate from your real Binance account.</li>
            <li>Choose <b>Generate HMAC_SHA256 Key</b>, give it any label, and copy the API key and secret key.</li>
            <li>Paste them below. They are encrypted on this machine and never shown again.</li>
          </ol>
          {t?.saved && <p className="text-slate-400">Saved {format(t.savedAt, "d MMM yyyy HH:mm")}. Saving again replaces it.</p>}
          <div className="grid gap-2 md:grid-cols-2">
            <Input className="bg-slate-950 border-slate-700 font-mono" placeholder="API key" autoComplete="off" spellCheck={false} value={apiKey} onChange={(e) => setApiKey(e.target.value)} />
            <Input className="bg-slate-950 border-slate-700 font-mono" type="password" placeholder="Secret key" autoComplete="new-password" value={apiSecret} onChange={(e) => setApiSecret(e.target.value)} />
          </div>
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => save.mutate()} disabled={save.isPending || !apiKey || !apiSecret}>{save.isPending ? "Saving…" : "Save test exchange key"}</Button>
            {t?.saved && <Button variant="outline" onClick={() => remove.mutate()} disabled={remove.isPending}>Remove key</Button>}
          </div>
          {(save.error || remove.error) && <div className="text-red-300">{errText(save.error || remove.error)}</div>}
        </CardContent>
      </Card>

      <Card className="border-slate-800 bg-slate-900/60">
        <CardHeader className="pb-2"><CardTitle className="flex items-center gap-2 text-base text-slate-100"><FlaskConical className="h-5 w-5" /> Order check</CardTitle></CardHeader>
        <CardContent className="space-y-3 text-sm">
          <p className="text-slate-300">Runs every step a live deployment uses, on the test exchange: reads the balance, refuses an order that is too small without sending it, buys $20 of BTC, checks the fill against Binance's records, places and cancels a limit order, then sells the BTC back. Takes about 10 seconds.</p>
          <Button onClick={() => check.mutate()} disabled={check.isPending || !t?.saved}>{check.isPending ? "Checking…" : "Run the order check"}</Button>
          {!t?.saved && <p className="text-xs text-slate-500">Save a test exchange key first.</p>}
          {check.error && <div className="text-red-300">{errText(check.error)}</div>}
          {check.data?.check && (
            <div className="space-y-1">
              <div className={check.data.check.ok ? "text-emerald-300" : "text-red-300"}>{check.data.check.ok ? "Every step passed." : "A step failed; the steps after it did not run."}</div>
              <ul className="space-y-1">
                {check.data.check.steps.map((s, i) => (
                  <li key={i} className="flex items-start gap-2">
                    {s.ok ? <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" /> : <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />}
                    <span><span className="text-slate-200">{s.name}</span> <span className="text-xs text-slate-400">{s.detail}</span></span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </CardContent>
      </Card>

      <p className="text-xs text-slate-500">Once the check passes you can deploy a strategy to the test exchange from the Workbench: choose "Binance test exchange" when deploying. Each deployment keeps its own share of the test account, and the app checks every minute that the account holds what the deployments say they hold.</p>
    </div>
  );
}
