import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { authenticateCurrentPrincipal } from "@/platform/auth/server-auth";
import { canReadSales } from "@/features/sales/access";
import { SalesWorkspace } from "@/components/home/sales-workspace";

export const metadata: Metadata = { title: "Aday firmalar ve teklifler · Portal Pusula" };
export default async function SalesPage() {
  const principal = await authenticateCurrentPrincipal();
  if (!principal) redirect("/giris");
  if (!canReadSales(principal)) return <section className="portal-access-denied"><h1>Satış takibi hesabınıza açık değil</h1><p>Firma görüntüleme ve iletişim bilgilerini görme yetkileri gerekir.</p></section>;
  return <SalesWorkspace key={principal.workspace?.code ?? "default"} />;
}
