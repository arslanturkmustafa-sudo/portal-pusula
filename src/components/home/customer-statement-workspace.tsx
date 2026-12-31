"use client";

import { useEffect, useState } from "react";

import { redirectToPortalLogin } from "@/platform/navigation/portal-return-path";

import { CustomerStatement, type StatementReceivable } from "./customer-statement";

export function CustomerStatementWorkspace({ customerId, customerName }: Readonly<{ customerId: string; customerName: string }>) {
  const [receivables, setReceivables] = useState<readonly StatementReceivable[]>([]);
  const [state, setState] = useState<"error" | "loading" | "ready">("loading");
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    void fetch(`/api/finance/receivables?customerId=${encodeURIComponent(customerId)}`, {
      cache: "no-store", credentials: "same-origin", signal: controller.signal,
    }).then(async (response) => {
      if (response.status === 401) { redirectToPortalLogin(); return; }
      if (!response.ok) throw new Error("Customer statement is unavailable.");
      const payload = await response.json() as { receivables: StatementReceivable[] };
      if (controller.signal.aborted) return;
      setReceivables(payload.receivables);
      setState("ready");
    }).catch(() => {
      if (!controller.signal.aborted) setState("error");
    });
    return () => controller.abort();
  }, [customerId, revision]);

  return <>
    <CustomerStatement customerId={customerId} customerName={customerName} receivables={receivables} state={state} showReceivables />
    <button className="text-action" type="button" disabled={state === "loading"} onClick={() => { setState("loading"); setRevision((value) => value + 1); }}>Cari hesabı yenile</button>
  </>;
}
