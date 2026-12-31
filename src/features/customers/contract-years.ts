export const customerContractYears = ["2026", "2027"] as const;
export type CustomerContractYear = (typeof customerContractYears)[number];

export function isContractValidInYear(
  contract: {
    archivedAtUtc?: string | null;
    endsOn: string;
    startsOn: string;
    status: string;
  },
  year: CustomerContractYear,
): boolean {
  return (
    contract.status === "active" &&
    contract.archivedAtUtc == null &&
    contract.startsOn <= `${year}-12-31` &&
    contract.endsOn >= `${year}-01-01`
  );
}
