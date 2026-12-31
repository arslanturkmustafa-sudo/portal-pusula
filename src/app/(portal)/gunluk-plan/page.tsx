import type { Metadata } from "next";

import { DailyPlanWorkspace } from "@/components/home/daily-plan-workspace";
import { PortalPageHeader } from "@/components/portal/portal-page-header";
import { PortalPermissionGate } from "@/components/portal/portal-permission-gate";
import { hasPermission } from "@/platform/auth/permissions";
import { authenticateCurrentPrincipal } from "@/platform/auth/server-auth";
import { dailyPlanQuerySchema } from "@/features/daily-plan/validation";

export const metadata: Metadata = {
  title: "Planlama · Portal Pusula",
};

type DailyPlanPageProps = Readonly<{
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}>;

export default async function DailyPlanPage({ searchParams }: DailyPlanPageProps) {
  const principal = await authenticateCurrentPrincipal();
  const query = await searchParams;
  const initialPlan = dailyPlanQuerySchema.safeParse({ date: query.date, view: query.view });

  return (
    <PortalPermissionGate anyOf={["daily-plan.read"]}>
      <PortalPageHeader
        context="Takvim / saha"
        note="Ziyaretleri günlük, haftalık veya aylık inceleyin; gerçekleşenleri plandan tamamlayın."
        title="Planlama"
      />
      <DailyPlanWorkspace
        key={initialPlan.success ? `${initialPlan.data.date}:${initialPlan.data.view}` : "today"}
        initialDate={initialPlan.success ? initialPlan.data.date : undefined}
        initialView={initialPlan.success ? initialPlan.data.view : undefined}
        canExportPersonalCalendar={principal?.role === "owner"}
        canWriteTasks={
          principal !== null && hasPermission(principal, "tasks.write")
        }
        canWriteVisits={
          principal !== null && hasPermission(principal, "visits.write")
        }
      />
    </PortalPermissionGate>
  );
}
