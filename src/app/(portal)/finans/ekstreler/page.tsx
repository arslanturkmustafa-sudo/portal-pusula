import type { Metadata } from "next";

import { FinanceStatementWorkspace } from "@/components/home/finance-statement-workspace";
import { FinanceSubnavigation } from "@/components/home/finance-subnavigation";
import { PortalPageHeader } from "@/components/portal/portal-page-header";
import { PortalPermissionGate } from "@/components/portal/portal-permission-gate";
import { hasPermission } from "@/platform/auth/permissions";
import { authenticateCurrentPrincipal } from "@/platform/auth/server-auth";

export const metadata: Metadata = {
  title: "Ekstreler · Portal Pusula",
};

export default async function FinanceStatementsPage() {
  const principal = await authenticateCurrentPrincipal();
  const canReadBank = Boolean(principal && hasPermission(principal, "finance.accounts.read"));
  const canReadCard = Boolean(principal && hasPermission(principal, "finance.cards.read"));

  return (
    <PortalPermissionGate anyOf={["finance.accounts.read", "finance.cards.read"]}>
      <PortalPageHeader
        context="Finans masası"
        note="Banka hesabı ve kredi kartı hareketlerini ekstre dosyasından aktarın."
        title="Ekstreler"
      />
      <FinanceSubnavigation />
      {principal && (
        <FinanceStatementWorkspace
          bankAccess={canReadBank ? { canWrite: hasPermission(principal, "finance.accounts.write") } : null}
          cardAccess={canReadCard ? { canWrite: hasPermission(principal, "finance.cards.write") } : null}
        />
      )}
    </PortalPermissionGate>
  );
}
