"use client";

import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";

import { RecordLifecycleControls } from "@/components/portal/record-lifecycle-controls";
import {
  customerContractYears,
  isContractValidInYear,
  type CustomerContractYear,
} from "@/features/customers/contract-years";
import { CustomerStatementWorkspace } from "./customer-statement-workspace";
import { CustomerBillingWorkspace } from "./customer-billing-workspace";

import { VisitWorkItemsEditor } from "./visit-work-items-editor";
import styles from "./customer-workspace.module.css";

export type CustomerWorkspaceTab = "general" | "visits" | "statement" | "billing";

type VatMode = "exempt" | "exclusive" | "inclusive";
type ProjectStatus =
  | "planned"
  | "active"
  | "on_hold"
  | "completed"
  | "cancelled";
type VisitStatus =
  | "planned"
  | "completed"
  | "makeup_pending"
  | "cancelled_by_agreement";

type ProjectDto = Readonly<{
  displayName: string;
  id: string;
  shortCode: string;
  status: ProjectStatus;
}>;

type ContractDto = Readonly<{
  archiveReason?: string | null;
  archivedAtUtc?: string | null;
  currency: "TRY";
  customerId: string;
  endsOn: string;
  id: string;
  internalNote: string | null;
  monthlyFeeAmount: string;
  paymentDay: number;
  projectId: string | null;
  startsOn: string;
  status: "draft" | "active" | "closed";
  vatMode: VatMode;
  vatRate: string;
  version?: number;
}>;

type VisitDto = Readonly<{
  committedOn: string;
  deliveredOn: string | null;
  id: string;
  internalDurationMinutes: number | null;
  internalPlannedAtUtc: string | null;
  locationLabel: string | null;
  resolutionNote: string | null;
  resolutionStatus: VisitStatus;
}>;

type NewVisitWorkItem = Readonly<{
  id: string;
  title: string;
}>;

type VisitDraft = {
  committedOn: string;
  deliveredOn: string | null;
  id: string | null;
  internalDurationMinutes: string;
  internalStartTime: string;
  locationLabel: string;
  newWorkItems: NewVisitWorkItem[];
  persistedResolutionStatus: VisitStatus | null;
  resolutionNote: string;
  resolutionStatus: VisitStatus;
};

type ContractDraft = {
  endsOn: string;
  internalNote: string;
  monthlyFeeAmount: string;
  paymentDay: string;
  projectId: string;
  startsOn: string;
  vatMode: VatMode;
  vatRate: string;
};

type EditableCustomer = Readonly<{
  archiveReason?: string | null;
  archivedAtUtc?: string | null;
  contactNote?: string | null;
  displayName?: string;
  email?: string | null;
  id: string;
  name: string;
  phone?: string | null;
  projects?: readonly ProjectDto[];
  shortCode?: string;
  status?: "active" | "inactive";
  version?: number;
}>;

type CustomerDto = Readonly<{
  archiveReason?: string | null;
  archivedAtUtc?: string | null;
  contactNote: string | null;
  displayName: string;
  email: string | null;
  id: string;
  phone: string | null;
  projects: readonly ProjectDto[];
  shortCode: string;
  status: "active" | "inactive";
  version?: number;
}>;

type CustomerDraft = {
  contactNote: string;
  displayName: string;
  email: string;
  phone: string;
  projectIds: readonly string[];
};

type CustomerWorkspaceProps = Readonly<{
  activeTab?: CustomerWorkspaceTab;
  availableProjects?: readonly ProjectDto[];
  capabilities?: Readonly<{
    canLifecycleContracts: boolean;
    canLifecycleCustomers: boolean;
    canReadAudit: boolean;
    canReadReceivables?: boolean;
    canWriteTasks?: boolean;
    canWriteVisits?: boolean;
  }>;
  customer: EditableCustomer;
  live: boolean;
  preferredYear?: CustomerContractYear;
  onContractSaved: (contract: ContractDto, years: readonly CustomerContractYear[]) => void;
  onCustomerSaved?: (customer: CustomerDto) => void;
  onVisitsSaved: (visits: readonly VisitDto[]) => void;
  onTabChange?: (tab: CustomerWorkspaceTab) => void;
}>;

const fullLifecycleCapabilities: NonNullable<CustomerWorkspaceProps["capabilities"]> = {
  canLifecycleContracts: true,
  canLifecycleCustomers: true,
  canReadAudit: true,
  canWriteTasks: true,
  canWriteVisits: true,
};

type LoadState = "error" | "loading" | "ready";
type SaveState = "error" | "idle" | "saving";

function canAcceptNewCustomerLink(status: ProjectStatus): boolean {
  return status === "active" || status === "planned" || status === "on_hold";
}

function customerProjectStatusSuffix(status: ProjectStatus): string {
  if (status === "active") return "";
  if (status === "planned") return " · planlandı";
  if (status === "on_hold") return " · beklemede";
  if (status === "completed") return " · tamamlandı";
  return " · iptal";
}

function formText(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value : "";
}

function contractErrorMessage(status: unknown): string {
  if (status === "contract_period_conflict") {
    return "Bu tarih aralığı müşterinin başka bir sözleşmesiyle çakışıyor.";
  }
  if (status === "contract_visit_range_conflict") {
    return "Yeni tarih aralığının dışında kalan ziyaretler var. Önce bu ziyaretleri düzenleyin.";
  }
  if (status === "customer_project_inactive" || status === "project_unavailable") {
    return "Sözleşme yalnız müşterinin aktif bağlı projelerinden birine bağlanabilir.";
  }
  if (status === "contract_project_locked") {
    return "Bu sözleşme için alacak oluştuğundan proje değiştirilemez.";
  }
  if (status === "validation_error") {
    return "Proje seçimini, tarih aralığını, ücret, ödeme günü ve KDV alanlarını kontrol edin.";
  }
  return "Sözleşme kaydedilemedi. Lütfen yeniden deneyin.";
}

function customerErrorMessage(status: unknown): string {
  if (status === "project_not_found") {
    return "Seçilen projelerden biri bulunamadı. Sayfayı yenileyip yeniden deneyin.";
  }
  if (status === "project_unavailable") {
    return "Müşteri yalnız planlanan, aktif veya beklemedeki projelere bağlanabilir.";
  }
  if (status === "project_link_version_conflict") {
    return "Proje bağlantıları başka bir işlemde değişti. Sayfayı yenileyip yeniden deneyin.";
  }
  if (status === "project_link_in_use") {
    return "Aktif sözleşmesi veya tamamlanmamış görevi bulunan proje bağlantısı kaldırılamaz.";
  }
  if (status === "validation_error") {
    return "Müşteri bilgilerini ve en az bir uygun proje seçimini kontrol edin.";
  }
  if (status === "customer_not_found") {
    return "Müşteri kaydı bulunamadı. Sayfayı yenileyip yeniden deneyin.";
  }
  return "Müşteri bilgileri kaydedilemedi. Lütfen yeniden deneyin.";
}

function planErrorMessage(status: unknown): string {
  if (status === "month_outside_contract") {
    return "Seçilen ay veya ziyaret günü sözleşme tarihleri dışında.";
  }
  if (status === "month_plan_locked") {
    return "Gerçekleşme kaydı bulunan ay topluca değiştirilemez.";
  }
  if (status === "visit_locked") {
    return "Tamamlanmış veya iptal edilmiş ziyaret değiştirilemez.";
  }
  if (status === "validation_error") {
    return "Ziyaret tarihi, saat, süre ve konum alanlarını kontrol edin. Saat ve süre birlikte girilmelidir.";
  }
  return "Aylık plan kaydedilemedi. Lütfen yeniden deneyin.";
}

function istanbulToday(): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    day: "2-digit",
    month: "2-digit",
    timeZone: "Europe/Istanbul",
    year: "numeric",
  }).formatToParts(new Date());
  const value = Object.fromEntries(
    parts.map((part) => [part.type, part.value]),
  );
  return `${value.year}-${value.month}-${value.day}`;
}

function oneYearLessOneDay(startsOn: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(startsOn)) return "";
  const [year, month, day] = startsOn.split("-").map(Number);
  const next = new Date(Date.UTC(year + 1, month - 1, day));
  next.setUTCDate(next.getUTCDate() - 1);
  return next.toISOString().slice(0, 10);
}

function defaultProjectId(projects: readonly ProjectDto[]): string {
  const activeProjects = projects.filter((project) => project.status === "active");
  return activeProjects.length === 1 ? activeProjects[0].id : "";
}

function emptyContractDraft(projectId = ""): ContractDraft {
  const startsOn = istanbulToday();
  return {
    endsOn: oneYearLessOneDay(startsOn),
    internalNote: "",
    monthlyFeeAmount: "50000",
    paymentDay: "5",
    projectId,
    startsOn,
    vatMode: "exclusive",
    vatRate: "20",
  };
}

function nextIsoDate(value: string): string {
  const date = new Date(`${value}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}

function sortedContracts(contracts: readonly ContractDto[]): ContractDto[] {
  return [...contracts].sort((left, right) =>
    left.startsOn.localeCompare(right.startsOn) || left.id.localeCompare(right.id),
  );
}

function coveredYears(contracts: readonly ContractDto[]): CustomerContractYear[] {
  return customerContractYears.filter((year) =>
    contracts.some((item) => isContractValidInYear(item, year)),
  );
}

function selectedContractFrom(
  contracts: readonly ContractDto[],
): ContractDto | null {
  const today = istanbulToday();
  const current = contracts.find(
    (item) =>
      item.status === "active" &&
      item.startsOn <= today &&
      item.endsOn >= today,
  );
  return current ?? contracts.at(-1) ?? null;
}

function monthForContract(contract: ContractDto): string {
  const currentMonth = currentIstanbulMonth();
  if (
    `${currentMonth}-01` <= contract.endsOn &&
    `${currentMonth}-31` >= contract.startsOn
  ) {
    return currentMonth;
  }
  return contract.startsOn.slice(0, 7);
}

function nextContractDraft(
  contracts: readonly ContractDto[],
  projects: readonly ProjectDto[],
): ContractDraft {
  const latest = sortedContracts(contracts).at(-1);
  if (!latest) return emptyContractDraft(defaultProjectId(projects));
  const activeProjectIds = new Set(
    projects
      .filter((project) => project.status === "active")
      .map((project) => project.id),
  );
  const startsOn = nextIsoDate(latest.endsOn);
  return {
    ...contractDraft(latest),
    endsOn: oneYearLessOneDay(startsOn),
    internalNote: "",
    projectId: latest.projectId !== null && activeProjectIds.has(latest.projectId)
      ? latest.projectId
      : defaultProjectId(projects),
    startsOn,
  };
}

function currentIstanbulMonth(): string {
  return istanbulToday().slice(0, 7);
}

function localTimeFromUtc(value: string | null): string {
  if (value === null) return "";
  const canonical = value.includes("T")
    ? value
    : `${value.replace(" ", "T").slice(0, 23)}Z`;
  return new Intl.DateTimeFormat("tr-TR", {
    hour: "2-digit",
    hour12: false,
    minute: "2-digit",
    timeZone: "Europe/Istanbul",
  }).format(new Date(canonical));
}

function newVisitWorkItem(): NewVisitWorkItem {
  return { id: crypto.randomUUID(), title: "" };
}

function visitDraft(visit?: VisitDto): VisitDraft {
  return {
    committedOn: visit?.committedOn ?? "",
    deliveredOn: visit?.deliveredOn ?? null,
    id: visit?.id ?? null,
    internalDurationMinutes:
      visit?.internalDurationMinutes === null ||
      visit?.internalDurationMinutes === undefined
        ? ""
        : String(visit.internalDurationMinutes),
    internalStartTime: localTimeFromUtc(visit?.internalPlannedAtUtc ?? null),
    locationLabel: visit?.locationLabel ?? "",
    newWorkItems: [newVisitWorkItem()],
    persistedResolutionStatus: visit?.resolutionStatus ?? null,
    resolutionNote: visit?.resolutionNote ?? "",
    resolutionStatus: visit?.resolutionStatus ?? "planned",
  };
}

function contractDraft(contract: ContractDto): ContractDraft {
  return {
    endsOn: contract.endsOn,
    internalNote: contract.internalNote ?? "",
    monthlyFeeAmount: contract.monthlyFeeAmount.replace(/\.0+$/u, ""),
    paymentDay: String(contract.paymentDay),
    projectId: contract.projectId ?? "",
    startsOn: contract.startsOn,
    vatMode: contract.vatMode,
    vatRate: contract.vatRate.replace(/\.0+$/u, ""),
  };
}

function customerDraft(
  customer: Readonly<{
    contactNote?: string | null;
    displayName?: string;
    email?: string | null;
    name?: string;
    phone?: string | null;
    projects?: readonly ProjectDto[];
  }>,
): CustomerDraft {
  return {
    contactNote: customer.contactNote ?? "",
    displayName: customer.displayName ?? customer.name ?? "",
    email: customer.email ?? "",
    phone: customer.phone ?? "",
    projectIds: customer.projects?.map((project) => project.id) ?? [],
  };
}

function contractPeriodLabel(
  contract: ContractDto,
  customerProjects: readonly ProjectDto[],
  availableProjects: readonly ProjectDto[],
): string {
  const amount = new Intl.NumberFormat("tr-TR", {
    maximumFractionDigits: 2,
  }).format(Number(contract.monthlyFeeAmount));
  const project =
    customerProjects.find((item) => item.id === contract.projectId) ??
    availableProjects.find((item) => item.id === contract.projectId);
  const prefix = contract.projectId === null
    ? "Proje atanmamış"
    : (project?.shortCode ?? "Proje kaydı bulunamadı");
  return `${prefix} · ${contract.startsOn} – ${contract.endsOn} · ${amount} ₺`;
}

function sameProjectIds(
  left: readonly string[],
  right: readonly string[],
): boolean {
  if (left.length !== right.length) return false;
  const orderedLeft = [...left].sort();
  const orderedRight = [...right].sort();
  return orderedLeft.every((id, index) => id === orderedRight[index]);
}

function formatMoney(value: number): string {
  if (!Number.isFinite(value)) return "—";
  return new Intl.NumberFormat("tr-TR", {
    currency: "TRY",
    maximumFractionDigits: 2,
    style: "currency",
  }).format(value);
}

function visitStatusLabel(status: VisitStatus): string {
  return {
    cancelled_by_agreement: "Mutabakatla iptal",
    completed: "Tamamlandı",
    makeup_pending: "Telafi bekliyor",
    planned: "Planlandı",
  }[status];
}

function isEditableVisitStatus(status: VisitStatus): boolean {
  return status === "planned" || status === "makeup_pending";
}

export function CustomerWorkspace(props: CustomerWorkspaceProps) {
  return <CustomerWorkspaceSession key={props.customer.id} {...props} />;
}

function CustomerWorkspaceSession({
  activeTab,
  availableProjects = [],
  capabilities = fullLifecycleCapabilities,
  customer,
  live,
  preferredYear,
  onContractSaved,
  onCustomerSaved,
  onVisitsSaved,
  onTabChange,
}: CustomerWorkspaceProps) {
  const panelId = useId();
  const [localTab, setLocalTab] = useState<CustomerWorkspaceTab>("general");
  const requestedTab = activeTab ?? localTab;
  const canReadFinance = live && capabilities.canReadReceivables;
  const tab = !canReadFinance && (requestedTab === "statement" || requestedTab === "billing")
    ? "general" : requestedTab;
  const [visitedFinanceTabs, setVisitedFinanceTabs] = useState<readonly CustomerWorkspaceTab[]>([]);
  const tabs: readonly { id: CustomerWorkspaceTab; label: string }[] = [
    { id: "general", label: "Genel bilgiler" },
    { id: "visits", label: "Ziyaret planı" },
    ...(canReadFinance ? [
      { id: "statement" as const, label: "Cari hesap" },
      { id: "billing" as const, label: "Masraf ve mutabakat" },
    ] : []),
  ];

  function selectTab(nextTab: CustomerWorkspaceTab) {
    // Keep opened panels mounted so switching sections preserves unsaved forms.
    if (tab === "statement" || tab === "billing") {
      setVisitedFinanceTabs((current) => current.includes(tab) ? current : [...current, tab]);
    }
    setLocalTab(nextTab);
    onTabChange?.(nextTab);
  }
  const [loadState, setLoadState] = useState<LoadState>(
    live ? "loading" : "ready",
  );
  const [contracts, setContracts] = useState<readonly ContractDto[]>([]);
  const [selectedContractId, setSelectedContractId] = useState<string | null>(
    null,
  );
  const [isCreatingContract, setIsCreatingContract] = useState(false);
  const [draft, setDraft] = useState<ContractDraft>(() =>
    emptyContractDraft(defaultProjectId(customer.projects ?? [])),
  );
  const [contractSaveState, setContractSaveState] =
    useState<SaveState>("idle");
  const [contractError, setContractError] = useState<string | null>(null);
  const [isEditingContract, setIsEditingContract] = useState(false);
  const [selectedMonth, setSelectedMonth] = useState(currentIstanbulMonth);
  const [visits, setVisits] = useState<VisitDraft[]>([]);
  const [planLoadState, setPlanLoadState] = useState<LoadState>("ready");
  const [planSaveState, setPlanSaveState] = useState<SaveState>("idle");
  const [planError, setPlanError] = useState<string | null>(null);
  const [visitSaveId, setVisitSaveId] = useState<string | null>(null);
  const [periodTouched, setPeriodTouched] = useState(false);
  const [customerRecord, setCustomerRecord] = useState<CustomerDto>(() => ({
    archiveReason: customer.archiveReason ?? null,
    archivedAtUtc: customer.archivedAtUtc ?? null,
    contactNote: customer.contactNote ?? null,
    displayName: customer.displayName ?? customer.name,
    email: customer.email ?? null,
    id: customer.id,
    phone: customer.phone ?? null,
    projects: customer.projects ?? [],
    shortCode: customer.shortCode ?? "",
    status: customer.status ?? "active",
    version: customer.version,
  }));
  const [customerEditDraft, setCustomerEditDraft] = useState<CustomerDraft>(
    () => customerDraft(customer),
  );
  const [customerSaveState, setCustomerSaveState] =
    useState<SaveState>("idle");
  const [customerError, setCustomerError] = useState<string | null>(null);
  const [isEditingCustomer, setIsEditingCustomer] = useState(false);
  const [lifecycleRevision, setLifecycleRevision] = useState(0);
  const onContractSavedRef = useRef(onContractSaved);
  const onCustomerSavedRef = useRef(onCustomerSaved);
  const onVisitsSavedRef = useRef(onVisitsSaved);
  const contractCustomerIdRef = useRef(customer.id);
  const customerProjectsRef = useRef(customer.projects ?? []);
  const contractLoadGenerationRef = useRef(0);
  const contractInteractionRef = useRef<"creating" | "editing" | "idle">(
    "idle",
  );

  useEffect(() => {
    onContractSavedRef.current = onContractSaved;
  }, [onContractSaved]);

  useEffect(() => {
    onCustomerSavedRef.current = onCustomerSaved;
  }, [onCustomerSaved]);

  useEffect(() => {
    onVisitsSavedRef.current = onVisitsSaved;
  }, [onVisitsSaved]);

  useEffect(() => {
    customerProjectsRef.current = customerRecord.projects;
  }, [customerRecord.projects]);

  const contract = useMemo(
    () =>
      isCreatingContract
        ? null
        : contracts.find((item) => item.id === selectedContractId) ?? null,
    [contracts, isCreatingContract, selectedContractId],
  );

  useEffect(() => {
    if (contractCustomerIdRef.current !== customer.id) {
      contractCustomerIdRef.current = customer.id;
      contractInteractionRef.current = "idle";
    }
    const generation = ++contractLoadGenerationRef.current;
    if (!live || contractInteractionRef.current !== "idle") return;
    const controller = new AbortController();

    void fetch(`/api/customers/${customer.id}/contracts`, {
      cache: "no-store",
      credentials: "same-origin",
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) throw new Error("Contract list is unavailable.");
        return (await response.json()) as { contracts?: ContractDto[] };
      })
      .then((payload) => {
        const ordered = sortedContracts(payload.contracts ?? []);
        const current = selectedContractFrom(ordered);
        const matching = preferredYear
          ? ordered.filter((item) => isContractValidInYear(item, preferredYear))
          : [];
        const selected = selectedContractFrom(matching) ?? current;
        if (generation !== contractLoadGenerationRef.current) return;
        if (contractInteractionRef.current !== "idle") return;
        if (selected) setPlanLoadState("loading");
        setContracts(ordered);
        setSelectedContractId(selected?.id ?? null);
        setIsCreatingContract(false);
        setIsEditingContract(false);
        setContractError(null);
        if (selected) {
          setDraft(contractDraft(selected));
          setSelectedMonth(monthForContract(selected));
          onContractSavedRef.current(current ?? selected, coveredYears(ordered));
        } else {
          setDraft(
            emptyContractDraft(defaultProjectId(customerProjectsRef.current)),
          );
          contractInteractionRef.current = "creating";
        }
        setLoadState("ready");
      })
      .catch((error: unknown) => {
        if (generation !== contractLoadGenerationRef.current) return;
        if (error instanceof DOMException && error.name === "AbortError") return;
        setLoadState("error");
      });

    return () => controller.abort();
  }, [customer.id, lifecycleRevision, live, preferredYear]);

  useEffect(() => {
    const hasCompleteCustomer =
      customer.displayName !== undefined &&
      customer.email !== undefined &&
      customer.phone !== undefined &&
      customer.contactNote !== undefined &&
      customer.projects !== undefined;
    if (!live || (hasCompleteCustomer && lifecycleRevision === 0)) return;
    const controller = new AbortController();

    void fetch("/api/customers", {
      cache: "no-store",
      credentials: "same-origin",
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) throw new Error("Customer list is unavailable.");
        return (await response.json()) as { customers?: CustomerDto[] };
      })
      .then((payload) => {
        const stored = payload.customers?.find((item) => item.id === customer.id);
        if (!stored) return;
        setCustomerRecord(stored);
        setCustomerEditDraft(customerDraft(stored));
        onCustomerSavedRef.current?.(stored);
      })
      .catch((error: unknown) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
      });

    return () => controller.abort();
  }, [
    customer.contactNote,
    customer.displayName,
    customer.email,
    customer.id,
    customer.phone,
    customer.projects,
    lifecycleRevision,
    live,
  ]);

  useEffect(() => {
    if (!live || contract === null) return;
    const controller = new AbortController();

    void fetch(
      `/api/customers/${customer.id}/contracts/${contract.id}/month-plans/${selectedMonth}`,
      {
        cache: "no-store",
        credentials: "same-origin",
        signal: controller.signal,
      },
    )
      .then(async (response) => {
        if (!response.ok) throw new Error("Monthly plan is unavailable.");
        return (await response.json()) as {
          monthPlan?: { visits?: VisitDto[] };
        };
      })
      .then((payload) => {
        const loadedVisits = payload.monthPlan?.visits ?? [];
        setVisits(loadedVisits.map(visitDraft));
        setPlanError(null);
        setPlanLoadState("ready");
      })
      .catch((error: unknown) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
        setPlanLoadState("error");
      });

    return () => controller.abort();
  }, [contract, customer.id, live, selectedMonth]);

  const financialPreview = useMemo(() => {
    const amount = Number(draft.monthlyFeeAmount.replace(",", "."));
    const rate = Number(draft.vatRate.replace(",", "."));
    if (!Number.isFinite(amount) || !Number.isFinite(rate)) {
      return { net: Number.NaN, total: Number.NaN, vat: Number.NaN };
    }
    if (draft.vatMode === "exclusive") {
      const vat = amount * (rate / 100);
      return { net: amount, total: amount + vat, vat };
    }
    if (draft.vatMode === "inclusive") {
      const vat = amount * (rate / (100 + rate));
      return { net: amount - vat, total: amount, vat };
    }
    return { net: amount, total: amount, vat: 0 };
  }, [draft.monthlyFeeAmount, draft.vatMode, draft.vatRate]);

  const canWriteVisits = capabilities.canWriteVisits ?? false;
  const canWriteTasks = capabilities.canWriteTasks ?? false;
  const hasLockedVisits = visits.some(
    (visit) => !isEditableVisitStatus(visit.resolutionStatus),
  );
  const planMutationPending =
    planSaveState === "saving" || visitSaveId !== null;
  const contractProjectOptions = useMemo(() => {
    const active = customerRecord.projects.filter(
      (project) => project.status === "active",
    );
    if (
      draft.projectId === "" ||
      active.some((project) => project.id === draft.projectId)
    ) {
      return active;
    }
    const existing =
      customerRecord.projects.find((project) => project.id === draft.projectId) ??
      availableProjects.find((project) => project.id === draft.projectId);
    return existing === undefined ? active : [...active, existing];
  }, [availableProjects, customerRecord.projects, draft.projectId]);
  const customerProjectOptions = useMemo(() => {
    const selectedIds = new Set(customerEditDraft.projectIds);
    const options = availableProjects.filter(
      (project) =>
        canAcceptNewCustomerLink(project.status) || selectedIds.has(project.id),
    );
    const optionIds = new Set(options.map((project) => project.id));
    return [
      ...options,
      ...customerRecord.projects.filter((project) => !optionIds.has(project.id)),
    ];
  }, [availableProjects, customerEditDraft.projectIds, customerRecord.projects]);

  function selectContract(contractId: string) {
    if (planMutationPending) return;
    const selected = contracts.find((item) => item.id === contractId);
    if (!selected) return;
    contractInteractionRef.current = "idle";
    contractLoadGenerationRef.current += 1;
    setSelectedContractId(selected.id);
    setIsCreatingContract(false);
    setIsEditingContract(false);
    setDraft(contractDraft(selected));
    setSelectedMonth(monthForContract(selected));
    setVisits([]);
    setPlanLoadState(live ? "loading" : "ready");
    setPlanSaveState("idle");
    setPlanError(null);
    setContractSaveState("idle");
    setContractError(null);
    setPeriodTouched(false);
  }

  function startNewContract() {
    if (planMutationPending) return;
    contractLoadGenerationRef.current += 1;
    contractInteractionRef.current = "creating";
    setIsCreatingContract(true);
    setIsEditingContract(false);
    setDraft(nextContractDraft(contracts, customerRecord.projects));
    setVisits([]);
    setPlanLoadState("ready");
    setPlanSaveState("idle");
    setPlanError(null);
    setContractSaveState("idle");
    setContractError(null);
    setPeriodTouched(false);
  }

  function cancelContractEdit() {
    contractInteractionRef.current = "idle";
    if (isCreatingContract) {
      const selected = contracts.find((item) => item.id === selectedContractId);
      setIsCreatingContract(false);
      if (selected) {
        setDraft(contractDraft(selected));
        setSelectedMonth(monthForContract(selected));
        setPlanLoadState(live ? "loading" : "ready");
      }
    } else if (contract) {
      setDraft(contractDraft(contract));
    }
    setContractError(null);
    setContractSaveState("idle");
    setIsEditingContract(false);
    setPeriodTouched(false);
  }

  async function saveCustomer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!live || !isEditingCustomer) return;
    const formData = new FormData(event.currentTarget);
    const submitted: CustomerDraft = {
      contactNote: formText(formData, "customerContactNote").trim(),
      displayName: formText(formData, "customerDisplayName").trim(),
      email: formText(formData, "customerEmail").trim().toLowerCase(),
      phone: formText(formData, "customerPhone").trim(),
      projectIds: customerEditDraft.projectIds,
    };
    if (submitted.projectIds.length === 0) {
      setCustomerSaveState("error");
      setCustomerError("Müşteriyi en az bir projeye bağlayın.");
      return;
    }
    const body: Record<string, number | string | null | readonly string[]> = {};
    if (submitted.displayName !== customerRecord.displayName) {
      body.displayName = submitted.displayName;
    }
    if ((submitted.email || null) !== customerRecord.email) {
      body.email = submitted.email || null;
    }
    if ((submitted.phone || null) !== customerRecord.phone) {
      body.phone = submitted.phone || null;
    }
    if ((submitted.contactNote || null) !== customerRecord.contactNote) {
      body.contactNote = submitted.contactNote || null;
    }
    if (
      !sameProjectIds(
        submitted.projectIds,
        customerRecord.projects.map((project) => project.id),
      )
    ) {
      body.projectIds = submitted.projectIds;
    }
    if (Object.keys(body).length === 0) {
      setIsEditingCustomer(false);
      setCustomerSaveState("idle");
      setCustomerError(null);
      return;
    }
    if (typeof customerRecord.version !== "number") {
      setCustomerSaveState("error");
      setCustomerError("Kayıt sürümü alınamadı. Sayfayı yenileyip tekrar deneyin.");
      return;
    }
    body.version = customerRecord.version;

    setCustomerSaveState("saving");
    setCustomerError(null);
    try {
      const response = await fetch(`/api/customers/${customer.id}`, {
        body: JSON.stringify(body),
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        method: "PATCH",
      });
      const payload = (await response.json()) as {
        customer?: CustomerDto;
        status?: string;
      };
      if (!response.ok || payload.customer === undefined) {
        setCustomerSaveState("error");
        setCustomerError(customerErrorMessage(payload.status));
        return;
      }
      setCustomerRecord(payload.customer);
      setCustomerEditDraft(customerDraft(payload.customer));
      setCustomerSaveState("idle");
      setCustomerError(null);
      setIsEditingCustomer(false);
      onCustomerSaved?.(payload.customer);
    } catch {
      setCustomerSaveState("error");
      setCustomerError(customerErrorMessage(null));
    }
  }

  async function saveContract(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!live || (contract !== null && !isEditingContract)) return;
    const formData = new FormData(event.currentTarget);
    const submittedDraft: ContractDraft = {
      endsOn: formText(formData, "endsOn"),
      internalNote: formText(formData, "internalNote"),
      monthlyFeeAmount: formText(formData, "monthlyFeeAmount"),
      paymentDay: formText(formData, "paymentDay"),
      projectId: formText(formData, "projectId"),
      startsOn: formText(formData, "startsOn"),
      vatMode: formText(formData, "vatMode") as VatMode,
      vatRate:
        formText(formData, "vatMode") === "exempt"
          ? "0"
          : formText(formData, "vatRate"),
    };

    if (
      submittedDraft.startsOn === "" ||
      submittedDraft.endsOn === "" ||
      submittedDraft.projectId === "" ||
      submittedDraft.endsOn < submittedDraft.startsOn
    ) {
      setContractSaveState("error");
      setContractError(contractErrorMessage("validation_error"));
      return;
    }
    if (contract !== null && typeof contract.version !== "number") {
      setContractSaveState("error");
      setContractError("Kayıt sürümü alınamadı. Sayfayı yenileyip tekrar deneyin.");
      return;
    }

    setContractSaveState("saving");
    setContractError(null);

    try {
      const endpoint =
        contract === null
          ? `/api/customers/${customer.id}/contracts`
          : `/api/customers/${customer.id}/contracts/${contract.id}`;
      const response = await fetch(endpoint, {
        body: JSON.stringify({
          endsOn: submittedDraft.endsOn,
          internalNote: submittedDraft.internalNote,
          monthlyFeeAmount: submittedDraft.monthlyFeeAmount.replace(",", "."),
          paymentDay: Number(submittedDraft.paymentDay),
          projectId: submittedDraft.projectId,
          startsOn: submittedDraft.startsOn,
          status: contract?.status ?? "active",
          ...(contract === null ? {} : { version: contract.version }),
          vatMode: submittedDraft.vatMode,
          vatRate:
            submittedDraft.vatMode === "exempt"
              ? "0"
              : submittedDraft.vatRate.replace(",", "."),
        }),
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        method: contract === null ? "POST" : "PATCH",
      });
      const payload = (await response.json()) as {
        contract?: ContractDto;
        status?: string;
      };
      if (!response.ok || payload.contract === undefined) {
        setContractSaveState("error");
        setContractError(contractErrorMessage(payload.status));
        return;
      }
      const nextContracts = sortedContracts([
        ...contracts.filter((item) => item.id !== payload.contract?.id),
        payload.contract,
      ]);
      setContracts(nextContracts);
      setSelectedContractId(payload.contract.id);
      setIsCreatingContract(false);
      setPlanLoadState("loading");
      setSelectedMonth(monthForContract(payload.contract));
      setDraft(contractDraft(payload.contract));
      setContractSaveState("idle");
      setContractError(null);
      contractLoadGenerationRef.current += 1;
      contractInteractionRef.current = "idle";
      setIsEditingContract(false);
      setPeriodTouched(false);
      onContractSaved(
        selectedContractFrom(nextContracts) ?? payload.contract,
        coveredYears(nextContracts),
      );
    } catch {
      setContractSaveState("error");
      setContractError(contractErrorMessage(null));
    }
  }

  function updateVisit(index: number, next: Partial<VisitDraft>) {
    setVisits((current) =>
      current.map((visit, visitIndex) =>
        visitIndex === index ? { ...visit, ...next } : visit,
      ),
    );
  }

  async function savePlan(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!live || contract === null || !canWriteVisits) return;
    const formData = new FormData(event.currentTarget);
    const planMonth = formText(formData, "selectedMonth");
    const submittedVisits = visits.map((visit, index) => {
      const editable = isEditableVisitStatus(visit.resolutionStatus);
      const duration = editable
        ? formText(formData, `visits.${index}.internalDurationMinutes`)
        : visit.internalDurationMinutes;
      const startTime = editable
        ? formText(formData, `visits.${index}.internalStartTime`)
        : visit.internalStartTime;
      const location = editable
        ? formText(formData, `visits.${index}.locationLabel`)
        : visit.locationLabel;
      return {
        committedOn: editable
          ? formText(formData, `visits.${index}.committedOn`)
          : visit.committedOn,
        ...(visit.id === null ? {} : { id: visit.id }),
        internalDurationMinutes: duration === "" ? null : Number(duration),
        internalStartTime: startTime || null,
        locationLabel: location.trim() || null,
      };
    });

    if (
      !/^\d{4}-\d{2}$/u.test(planMonth) ||
      submittedVisits.some((visit) => visit.committedOn === "")
    ) {
      setPlanSaveState("error");
      setPlanError(planErrorMessage("validation_error"));
      return;
    }

    setPlanSaveState("saving");
    setPlanError(null);
    try {
      const response = await fetch(
        `/api/customers/${customer.id}/contracts/${contract.id}/month-plans/${planMonth}`,
        {
          body: JSON.stringify({
            visits: submittedVisits,
          }),
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          method: "PUT",
        },
      );
      const payload = (await response.json()) as {
        monthPlan?: { visits: VisitDto[] };
        status?: string;
      };
      if (!response.ok || payload.monthPlan === undefined) {
        setPlanSaveState("error");
        setPlanError(planErrorMessage(payload.status));
        return;
      }
      setVisits(payload.monthPlan.visits.map(visitDraft));
      setSelectedMonth(planMonth);
      setPlanSaveState("idle");
      setPlanError(null);
      onVisitsSaved(payload.monthPlan.visits);
    } catch {
      setPlanSaveState("error");
      setPlanError(planErrorMessage(null));
    }
  }

  async function saveVisitResolution(index: number) {
    const visit = visits[index];
    if (!live || contract === null || !visit?.id) return;
    setVisitSaveId(visit.id);
    setPlanError(null);
    setPlanSaveState("idle");
    try {
      const response = await fetch(
        `/api/customers/${customer.id}/contracts/${contract.id}/visits/${visit.id}`,
        {
          body: JSON.stringify({
            deliveredOn:
              visit.resolutionStatus === "completed"
                ? visit.deliveredOn || visit.committedOn
                : null,
            resolutionNote: visit.resolutionNote,
            resolutionStatus: visit.resolutionStatus,
            workItems:
              visit.resolutionStatus === "completed"
                ? visit.newWorkItems
                    .map((item) => ({ ...item, title: item.title.trim() }))
                    .filter((item) => item.title.length > 0)
                : [],
          }),
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          method: "PATCH",
        },
      );
      if (!response.ok) throw new Error("Visit could not be updated.");
      const payload = (await response.json()) as {
        createdTaskCount?: number;
        visit: VisitDto;
      };
      updateVisit(index, visitDraft(payload.visit));
      setVisitSaveId(null);
      setPlanError(null);
      setPlanSaveState("idle");
      onVisitsSaved(
        visits.map((item, itemIndex) =>
          itemIndex === index ? payload.visit : (item as unknown as VisitDto),
        ),
      );
    } catch {
      setVisitSaveId(null);
      setPlanSaveState("error");
      setPlanError(planErrorMessage(null));
    }
  }

  const periodPicker = (
    <div className="contract-period-toolbar">
              <div className="contract-period-list" aria-label="Çalışma dönemleri">
                {contracts.map((item) => (
                  <button
                    aria-pressed={!isCreatingContract && item.id === contract?.id}
                    className={
                      !isCreatingContract && item.id === contract?.id
                        ? "is-selected"
                        : undefined
                    }
                    key={item.id}
                    disabled={
                      isCreatingContract ||
                      isEditingContract ||
                      contractSaveState === "saving" ||
                      planMutationPending
                    }
                    type="button"
                    onClick={() => selectContract(item.id)}
                  >
                    <strong>
                      {contractPeriodLabel(
                        item,
                        customerRecord.projects,
                        availableProjects,
                      )}
                    </strong>
                    <small>
                      {item.status === "active"
                        ? "Aktif"
                        : item.status === "draft"
                          ? "Taslak"
                          : "Kapalı"}
                    </small>
                  </button>
                ))}
              </div>
              <button
                className="text-action"
                disabled={
                  isCreatingContract ||
                  isEditingContract ||
                  contractSaveState === "saving" ||
                  planMutationPending
                }
                type="button"
                onClick={() => { startNewContract(); selectTab("general"); }}
              >
                + Yeni dönem ekle
              </button>
            </div>
  );
  const contractMessage = loadState === "loading" ? (
    <p className="workspace-message" role="status">Sözleşme bilgileri yükleniyor…</p>
  ) : loadState === "error" ? (
    <p className="entry-error" role="alert">Sözleşme bilgilerine ulaşılamadı. Sayfayı yenileyip yeniden deneyin.</p>
  ) : null;

  return (
    <section className={`customer-workspace ${styles.workspace}`} aria-labelledby="customer-workspace-title">
      <div className={styles.stickyHeader}>
        <header className="customer-workspace-heading">
          <div>
            <p className="section-kicker">Müşteri çalışma alanı</p>
            <h2 id="customer-workspace-title">{customerRecord.displayName}</h2>
          </div>
          <span>{contracts.length > 0 ? `${contracts.length} çalışma dönemi` : "Sözleşme bekliyor"}</span>
        </header>
        <div className={styles.tabs} role="tablist" aria-label="Müşteri işlemleri">
          {tabs.map((item, index) => (
            <button
              key={item.id}
              id={`${panelId}-tab-${item.id}`}
              type="button"
              role="tab"
              aria-selected={tab === item.id}
              aria-controls={`${panelId}-panel-${item.id}`}
              tabIndex={tab === item.id ? 0 : -1}
              onClick={() => selectTab(item.id)}
              onKeyDown={(event) => {
                const nextIndex = event.key === "ArrowRight" ? (index + 1) % tabs.length
                  : event.key === "ArrowLeft" ? (index - 1 + tabs.length) % tabs.length
                  : event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : null;
                if (nextIndex === null) return;
                event.preventDefault();
                selectTab(tabs[nextIndex].id);
                document.getElementById(`${panelId}-tab-${tabs[nextIndex].id}`)?.focus();
              }}
            >{item.label}</button>
          ))}
        </div>
      </div>
      <div className={styles.panel} role="tabpanel" id={`${panelId}-panel-general`} aria-labelledby={`${panelId}-tab-general`} hidden={tab !== "general"} tabIndex={0}>
        <div className="customer-profile-sheet">
        <div className="workspace-section-title">
          <span>00</span>
          <div>
            <h3>Müşteri bilgileri</h3>
            <p>İletişim ve kayıt bilgilerini buradan güncelleyin.</p>
          </div>
        </div>

        {isEditingCustomer ? (
          <form className="customer-profile-form" onSubmit={saveCustomer}>
            <label>
              <span>Müşteri / şirket adı</span>
              <input
                maxLength={191}
                name="customerDisplayName"
                required
                value={customerEditDraft.displayName}
                onChange={(event) =>
                  setCustomerEditDraft((current) => ({
                    ...current,
                    displayName: event.target.value,
                  }))
                }
              />
            </label>
            <label>
              <span>E-posta</span>
              <input
                autoComplete="email"
                maxLength={254}
                name="customerEmail"
                type="email"
                value={customerEditDraft.email}
                onChange={(event) =>
                  setCustomerEditDraft((current) => ({
                    ...current,
                    email: event.target.value,
                  }))
                }
              />
            </label>
            <label>
              <span>Telefon</span>
              <input
                autoComplete="tel"
                maxLength={32}
                name="customerPhone"
                type="tel"
                value={customerEditDraft.phone}
                onChange={(event) =>
                  setCustomerEditDraft((current) => ({
                    ...current,
                    phone: event.target.value,
                  }))
                }
              />
            </label>
            <label className="customer-profile-note">
              <span>İletişim notu</span>
              <textarea
                maxLength={2000}
                name="customerContactNote"
                rows={2}
                value={customerEditDraft.contactNote}
                onChange={(event) =>
                  setCustomerEditDraft((current) => ({
                    ...current,
                    contactNote: event.target.value,
                  }))
                }
              />
            </label>
            <fieldset className="customer-project-picker customer-project-picker-profile">
              <legend>Bağlı projeler</legend>
              <p>Müşterinin ilişkili olduğu tüm iş hatlarını seçin.</p>
              <div className="customer-project-options">
                {customerProjectOptions.map((project) => (
                  <label key={project.id}>
                    <input
                      checked={customerEditDraft.projectIds.includes(project.id)}
                      disabled={customerSaveState === "saving"}
                      name="customerProjectIds"
                      type="checkbox"
                      value={project.id}
                      onChange={(event) =>
                        setCustomerEditDraft((current) => ({
                          ...current,
                          projectIds: event.target.checked
                            ? [...current.projectIds, project.id]
                            : current.projectIds.filter((id) => id !== project.id),
                        }))
                      }
                    />
                    <span>
                      <strong>{project.displayName}</strong>
                      <small>
                        {project.shortCode}
                        {customerProjectStatusSuffix(project.status)}
                      </small>
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>
            <div className="customer-profile-actions">
              <button
                className="text-action"
                disabled={customerSaveState === "saving"}
                type="button"
                onClick={() => {
                  setCustomerEditDraft(customerDraft(customerRecord));
                  setCustomerSaveState("idle");
                  setCustomerError(null);
                  setIsEditingCustomer(false);
                }}
              >
                İptal
              </button>
              <button
                className="primary-action"
                disabled={customerSaveState === "saving" || !live}
                type="submit"
              >
                {customerSaveState === "saving"
                  ? "Kaydediliyor…"
                  : "Müşteri bilgilerini kaydet"}
              </button>
            </div>
            {customerSaveState === "error" && customerError !== null ? (
              <p className="entry-error" role="alert">{customerError}</p>
            ) : null}
          </form>
        ) : (
          <div className="customer-profile-summary">
            <dl className="customer-project-summary-grid">
              <div><dt>E-posta</dt><dd>{customerRecord.email ?? "—"}</dd></div>
              <div><dt>Telefon</dt><dd>{customerRecord.phone ?? "—"}</dd></div>
              <div className="customer-profile-projects">
                <dt>Projeler</dt>
                <dd>
                  {customerRecord.projects.length > 0 ? (
                    <span className="customer-project-badges">
                      {customerRecord.projects.map((project) => (
                        <span className="customer-project-badge" key={project.id}>
                          {project.displayName}
                        </span>
                      ))}
                    </span>
                  ) : (
                    <span className="customer-project-unassigned">
                      Proje atanmamış
                    </span>
                  )}
                </dd>
              </div>
              <div>
                <dt>İletişim notu</dt>
                <dd>{customerRecord.contactNote ?? "—"}</dd>
              </div>
            </dl>
            <button
              className="text-action"
              type="button"
              onClick={() => {
                setCustomerEditDraft(customerDraft(customerRecord));
                setCustomerSaveState("idle");
                setCustomerError(null);
                setIsEditingCustomer(true);
              }}
            >
              Müşteri bilgilerini düzenle
            </button>
            <RecordLifecycleControls
              actions={!capabilities.canLifecycleCustomers || typeof customerRecord.version !== "number" ? [] : customerRecord.archivedAtUtc ? [{
                description: "Müşteriyi arşivden çıkarır; pasif durumunu ayrıca değiştirmez.",
                id: "restore",
                label: "Arşivden çıkar",
                request: {
                  action: "restore",
                  endpoint: `/api/customers/${customerRecord.id}/lifecycle`,
                  kind: "lifecycle",
                  version: customerRecord.version,
                },
              }] : customerRecord.status === "inactive" ? [{
                description: "Müşteriyi aktif listeden kaldırır; sözleşme ve işlem geçmişi korunur.",
                id: "archive",
                label: "Arşivle",
                request: {
                  action: "archive",
                  endpoint: `/api/customers/${customerRecord.id}/lifecycle`,
                  kind: "lifecycle",
                  version: customerRecord.version,
                },
                tone: "danger",
              }] : []}
              canReadHistory={capabilities.canReadAudit}
              entityId={customerRecord.id}
              entityLabel={customerRecord.displayName}
              entityType="customer"
              onSuccess={() => setLifecycleRevision((current) => current + 1)}
            />
          </div>
        )}
      </div>
        {tab === "general" ? contractMessage : null}
        {loadState === "ready" ? <>{tab === "general" ? periodPicker : null}
          <div className="contract-sheet">
            <div className="workspace-section-title">
              <span>01</span>
              <div>
                <h3>Çalışma şartları</h3>
                <p>Yıllık sözleşme dönemlerini ve her dönemin ücretini yönetin.</p>
              </div>
            </div>



            {isCreatingContract ? (
              <p className="workspace-message">
                Yeni çalışma dönemi hazırlanıyor. Tarih ve ücret bilgilerini kontrol edin.
              </p>
            ) : null}

            <form className="contract-form" onSubmit={saveContract}>
              <label className="contract-project-field">
                <span>Proje</span>
                <select
                  aria-label="Proje"
                  disabled={contract !== null && !isEditingContract}
                  name="projectId"
                  required
                  value={draft.projectId}
                  onChange={(event) =>
                    setDraft((current) => ({
                      ...current,
                      projectId: event.target.value,
                    }))
                  }
                >
                  <option value="">Proje seçin</option>
                  {contractProjectOptions.map((project) => (
                    <option key={project.id} value={project.id}>
                      {project.displayName} · {project.shortCode}
                      {project.status === "active" ? "" : " (kapalı)"}
                    </option>
                  ))}
                </select>
                {contractProjectOptions.length === 0 ? (
                  <small>
                    Önce müşteri bilgilerinden aktif bir proje bağlantısı ekleyin.
                  </small>
                ) : null}
                {contract?.projectId === null ? (
                  <small className="customer-project-unassigned customer-project-unassigned-note">
                    Bu çalışma döneminde proje atanmamış. Düzenleyerek aktif bir
                    proje seçin.
                  </small>
                ) : null}
              </label>
              <label>
                <span>Başlangıç</span>
                <input
                  disabled={contract !== null && !isEditingContract}
                  name="startsOn"
                  required
                  type="date"
                  value={draft.startsOn}
                  onInput={(event) => {
                    const startsOn = event.currentTarget.value;
                    setDraft((current) => ({
                      ...current,
                      endsOn: periodTouched || contract !== null
                        ? current.endsOn
                        : oneYearLessOneDay(startsOn),
                      startsOn,
                    }));
                  }}
                />
              </label>
              <label>
                <span>Bitiş</span>
                <input
                  disabled={contract !== null && !isEditingContract}
                  name="endsOn"
                  required
                  type="date"
                  value={draft.endsOn}
                  onInput={(event) => {
                    const endsOn = event.currentTarget.value;
                    setPeriodTouched(true);
                    setDraft((current) => ({
                      ...current,
                      endsOn,
                    }));
                  }}
                />
              </label>
              <label>
                <span>Aylık ücret</span>
                <input
                  disabled={contract !== null && !isEditingContract}
                  inputMode="decimal"
                  name="monthlyFeeAmount"
                  required
                  value={draft.monthlyFeeAmount}
                  onChange={(event) =>
                    setDraft((current) => ({
                      ...current,
                      monthlyFeeAmount: event.target.value,
                    }))
                  }
                />
              </label>
              <label>
                <span>KDV şekli</span>
                <select
                  disabled={contract !== null && !isEditingContract}
                  name="vatMode"
                  value={draft.vatMode}
                  onChange={(event) =>
                    setDraft((current) => ({
                      ...current,
                      vatMode: event.target.value as VatMode,
                    }))
                  }
                >
                  <option value="exempt">KDV uygulanmaz</option>
                  <option value="exclusive">Ücrete KDV eklenir</option>
                  <option value="inclusive">KDV ücrete dahil</option>
                </select>
              </label>
              <label>
                <span>KDV oranı (%)</span>
                <input
                  disabled={
                    (contract !== null && !isEditingContract) ||
                    draft.vatMode === "exempt"
                  }
                  inputMode="decimal"
                  name="vatRate"
                  required={draft.vatMode !== "exempt"}
                  value={draft.vatMode === "exempt" ? "0" : draft.vatRate}
                  onChange={(event) =>
                    setDraft((current) => ({
                      ...current,
                      vatRate: event.target.value,
                    }))
                  }
                />
              </label>
              <label>
                <span>Ödeme günü</span>
                <input
                  disabled={contract !== null && !isEditingContract}
                  max={31}
                  min={1}
                  name="paymentDay"
                  required
                  type="number"
                  value={draft.paymentDay}
                  onChange={(event) =>
                    setDraft((current) => ({
                      ...current,
                      paymentDay: event.target.value,
                    }))
                  }
                />
                <small>Vade, hizmet ayını izleyen ayda; kısa aylarda son geçerli günde oluşur.</small>
              </label>
              <label className="contract-note">
                <span>İç not</span>
                <textarea
                  disabled={contract !== null && !isEditingContract}
                  maxLength={2000}
                  name="internalNote"
                  rows={2}
                  value={draft.internalNote}
                  onChange={(event) =>
                    setDraft((current) => ({
                      ...current,
                      internalNote: event.target.value,
                    }))
                  }
                />
              </label>

              <dl className="contract-checkline" aria-label="Sözleşme ön kontrolü">
                <div><dt>Net</dt><dd>{formatMoney(financialPreview.net)}</dd></div>
                <div><dt>KDV</dt><dd>{formatMoney(financialPreview.vat)}</dd></div>
                <div><dt>Aylık toplam</dt><dd>{formatMoney(financialPreview.total)}</dd></div>
                <div><dt>Vade</dt><dd>İzleyen ayın {draft.paymentDay || "—"}. günü</dd></div>
              </dl>

              <div className="contract-actions">
                {contract === null ? (
                  <>
                    {isCreatingContract && contracts.length > 0 ? (
                      <button
                        className="text-action"
                        disabled={contractSaveState === "saving"}
                        type="button"
                        onClick={cancelContractEdit}
                      >
                        Vazgeç
                      </button>
                    ) : null}
                    <button
                      className="primary-action"
                      disabled={contractSaveState === "saving" || !live}
                      type="submit"
                    >
                      {!live
                        ? "Önizleme kaydı"
                        : contractSaveState === "saving"
                          ? "Kaydediliyor…"
                          : isCreatingContract
                            ? "Yeni dönemi kaydet"
                            : "Sözleşmeyi kaydet"}
                    </button>
                  </>
                ) : isEditingContract ? (
                  <>
                    <button
                      className="text-action"
                      disabled={contractSaveState === "saving"}
                      type="button"
                      onClick={cancelContractEdit}
                    >
                      İptal
                    </button>
                    <button
                      className="primary-action"
                      disabled={contractSaveState === "saving"}
                      key="save-contract-changes"
                      type="submit"
                    >
                      {contractSaveState === "saving"
                        ? "Kaydediliyor…"
                        : "Değişiklikleri kaydet"}
                    </button>
                  </>
                ) : (
                  <>
                    <p className="saved-line">Sözleşme kaydı güncel.</p>
                    <button
                      className="text-action"
                      key="start-contract-edit"
                      type="button"
                      onClick={(event) => {
                        event.preventDefault();
                        setContractError(null);
                        setContractSaveState("idle");
                        setPeriodTouched(true);
                        contractLoadGenerationRef.current += 1;
                        contractInteractionRef.current = "editing";
                        if (contract.projectId === null) {
                          setDraft((current) => ({
                            ...current,
                            projectId: defaultProjectId(customerRecord.projects),
                          }));
                        }
                        setIsEditingContract(true);
                      }}
                    >
                      Sözleşmeyi düzenle
                    </button>
                    <RecordLifecycleControls
                      actions={!capabilities.canLifecycleContracts || typeof contract.version !== "number" ? [] : contract.archivedAtUtc ? [{
                        description: "Sözleşmeyi arşivden çıkarır; kapalı durumunu ayrıca değiştirmez.",
                        id: "restore",
                        label: "Arşivden çıkar",
                        request: {
                          action: "restore",
                          endpoint: `/api/customers/${customerRecord.id}/contracts/${contract.id}/lifecycle`,
                          kind: "lifecycle",
                          version: contract.version,
                        },
                      }] : contract.status === "closed" ? [{
                        description: "Sözleşmeyi silmeden çalışma dönemlerinden kaldırır; geçmiş ve finansal iz korunur.",
                        id: "archive",
                        label: "Arşivle",
                        request: {
                          action: "archive",
                          endpoint: `/api/customers/${customerRecord.id}/contracts/${contract.id}/lifecycle`,
                          kind: "lifecycle",
                          version: contract.version,
                        },
                        tone: "danger",
                      }] : []}
                      canReadHistory={capabilities.canReadAudit}
                      entityId={contract.id}
                      entityLabel={`${customerRecord.displayName} sözleşmesi`}
                      entityType="consulting_contract"
                      onSuccess={() => setLifecycleRevision((current) => current + 1)}
                    />
                  </>
                )}
              </div>
              {contractSaveState === "error" && contractError !== null ? (
                <p className="entry-error" role="alert">
                  {contractError}
                </p>
              ) : null}
            </form>
          </div>
        </> : null}
      </div>
      <div className={styles.panel} role="tabpanel" id={`${panelId}-panel-visits`} aria-labelledby={`${panelId}-tab-visits`} hidden={tab !== "visits"} tabIndex={0}>
        {tab === "visits" ? contractMessage : null}
        {loadState === "ready" ? <>{tab === "visits" ? periodPicker : null}
          <div className="visit-sheet">
            <div className="workspace-section-title">
              <span>02</span>
              <div>
                <h3>Aylık ziyaret planı</h3>
                <p>Vaat edilen günü seçin; saat ve süre yalnız iç planınızdır.</p>
              </div>
            </div>

            {contract === null ? (
              <p className="workspace-message">Önce sözleşmeyi kaydedin.</p>
            ) : (
              <form className="visit-plan-form" onSubmit={savePlan}>
                <div className="month-toolbar">
                  <label>
                    <span>Plan ayı</span>
                    <input
                      name="selectedMonth"
                      type="month"
                      value={selectedMonth}
                      onInput={(event) => {
                        if (!/^\d{4}-\d{2}$/u.test(event.currentTarget.value)) {
                          return;
                        }
                        setPlanLoadState("loading");
                        setPlanError(null);
                        setPlanSaveState("idle");
                        setSelectedMonth(event.currentTarget.value);
                      }}
                    />
                  </label>
                  <button
                    className="text-action"
                    disabled={!canWriteVisits || planMutationPending}
                    type="button"
                    onClick={() => setVisits((current) => [...current, visitDraft()])}
                  >
                    + Ziyaret satırı
                  </button>
                </div>

                {live ? (
                  <div className={styles.visitActions}>
                    <span>Müşteriye program paylaş</span>
                    <a target="_blank" rel="noopener noreferrer" href={`/api/daily-plan/export?${new URLSearchParams({ customerId: customerRecord.id, date: `${selectedMonth}-01`, view: "month", format: "print" })}`}>Aylık ziyaret programı / PDF</a>
                    <a href={`/api/daily-plan/export?${new URLSearchParams({ customerId: customerRecord.id, date: `${selectedMonth}-01`, view: "month", format: "ics" })}`}>Takvim dosyasını indir</a>
                  </div>
                ) : null}

                {planLoadState === "loading" ? (
                  <p className="workspace-message">Ay planı yükleniyor…</p>
                ) : planLoadState === "error" ? (
                  <p className="entry-error" role="alert">Ay planı yüklenemedi.</p>
                ) : (
                  <div className="visit-list">
                    {visits.map((visit, index) => (
                      <div className="visit-row" key={visit.id ?? `new-${index}`}>
                        <label>
                          <span>Ziyaret günü</span>
                          <input
                            disabled={
                              !canWriteVisits ||
                              !isEditableVisitStatus(visit.resolutionStatus) ||
                              planMutationPending
                            }
                            name={`visits.${index}.committedOn`}
                            required
                            type="date"
                            value={visit.committedOn}
                            onInput={(event) =>
                              updateVisit(index, {
                                committedOn: event.currentTarget.value,
                              })
                            }
                          />
                        </label>
                        <label>
                          <span>Konum / görüşme kanalı</span>
                          <input
                            disabled={
                              !canWriteVisits ||
                              !isEditableVisitStatus(visit.resolutionStatus) ||
                              planMutationPending
                            }
                            maxLength={191}
                            name={`visits.${index}.locationLabel`}
                            placeholder="Ofis, saha veya çevrim içi"
                            value={visit.locationLabel}
                            onChange={(event) =>
                              updateVisit(index, {
                                locationLabel: event.target.value,
                              })
                            }
                          />
                        </label>
                        <label>
                          <span>İç saat</span>
                          <input
                            disabled={
                              !canWriteVisits ||
                              !isEditableVisitStatus(visit.resolutionStatus) ||
                              planMutationPending
                            }
                            name={`visits.${index}.internalStartTime`}
                            type="time"
                            value={visit.internalStartTime}
                            onChange={(event) =>
                              updateVisit(index, { internalStartTime: event.target.value })
                            }
                          />
                        </label>
                        <label>
                          <span>Süre (dk)</span>
                          <input
                            disabled={
                              !canWriteVisits ||
                              !isEditableVisitStatus(visit.resolutionStatus) ||
                              planMutationPending
                            }
                            max={720}
                            min={15}
                            name={`visits.${index}.internalDurationMinutes`}
                            step={15}
                            type="number"
                            value={visit.internalDurationMinutes}
                            onChange={(event) =>
                              updateVisit(index, {
                                internalDurationMinutes: event.target.value,
                              })
                            }
                          />
                        </label>
                        {canWriteVisits &&
                        visit.resolutionStatus === "planned" &&
                        (visit.persistedResolutionStatus === null ||
                          visit.persistedResolutionStatus === "planned") ? (
                          <button
                            aria-label="Ziyaret satırını kaldır"
                            className="visit-remove"
                            disabled={planMutationPending}
                            type="button"
                            onClick={() =>
                              setVisits((current) =>
                                current.filter((_, itemIndex) => itemIndex !== index),
                              )
                            }
                          >
                            {visit.id === null ? "Kaldır" : "Plandan çıkar"}
                          </button>
                        ) : null}
                        {visit.id !== null ? (
                          <>
                            <label>
                              <span>Durum</span>
                              <select
                                disabled={
                                  !canWriteVisits ||
                                  planMutationPending ||
                                  visit.resolutionStatus === "completed" ||
                                  visit.resolutionStatus === "cancelled_by_agreement"
                                }
                                value={visit.resolutionStatus}
                                onChange={(event) => {
                                  const resolutionStatus = event.target.value as VisitStatus;
                                  updateVisit(index, {
                                    deliveredOn:
                                      resolutionStatus === "completed"
                                        ? visit.deliveredOn || visit.committedOn
                                        : null,
                                    resolutionStatus,
                                  });
                                }}
                              >
                                <option value="planned">Planlandı</option>
                                <option value="completed">Tamamlandı</option>
                                <option value="makeup_pending">Telafi bekliyor</option>
                                <option value="cancelled_by_agreement">Mutabakatla iptal</option>
                              </select>
                            </label>
                            {visit.resolutionStatus === "completed" ? (
                              <label>
                                <span>Gerçekleşen gün</span>
                                <input
                                  disabled={
                                    !canWriteVisits ||
                                    planMutationPending ||
                                    visit.persistedResolutionStatus === "completed"
                                  }
                                  name={`visits.${index}.deliveredOn`}
                                  type="date"
                                  value={visit.deliveredOn ?? visit.committedOn}
                                  onInput={(event) =>
                                    updateVisit(index, {
                                      deliveredOn: event.currentTarget.value,
                                    })
                                  }
                                />
                              </label>
                            ) : null}
                            {visit.resolutionStatus !== "planned" ? (
                              <label className="visit-note">
                                <span>Açıklama</span>
                                <textarea
                                  disabled={!canWriteVisits || planMutationPending}
                                  maxLength={2000}
                                  required={visit.resolutionStatus === "cancelled_by_agreement"}
                                  rows={3}
                                  value={visit.resolutionNote}
                                  onChange={(event) =>
                                    updateVisit(index, { resolutionNote: event.target.value })
                                  }
                                />
                              </label>
                            ) : null}
                            {visit.resolutionStatus === "completed" &&
                            canWriteVisits ? (
                              <div className="visit-work-items">
                                {canWriteTasks ? (
                                  <VisitWorkItemsEditor
                                    addLabel="+ Yeni uygulama ekle"
                                    disabled={planMutationPending}
                                    hint="Daha önce kaydedilen uygulamalar görevlerde korunur. Buraya yalnız sonradan eklemek istediğiniz yeni maddeleri yazın."
                                    itemLabel="Yeni uygulama"
                                    itemKeys={visit.newWorkItems.map((item) => item.id)}
                                    items={visit.newWorkItems.map((item) => item.title)}
                                    legend="Yeni yapılan uygulamalar"
                                    placeholder="Örn. Yeni kontrol listesi hazırlandı"
                                    removeItemLabel="yeni uygulama maddesini"
                                    onAdd={() =>
                                      updateVisit(index, {
                                        newWorkItems: [
                                          ...visit.newWorkItems,
                                          newVisitWorkItem(),
                                        ],
                                      })
                                    }
                                    onRemove={(itemIndex) => {
                                      const newWorkItems = visit.newWorkItems.filter(
                                        (_, currentIndex) => currentIndex !== itemIndex,
                                      );
                                      updateVisit(index, {
                                        newWorkItems:
                                          newWorkItems.length === 0
                                            ? [newVisitWorkItem()]
                                            : newWorkItems,
                                      });
                                    }}
                                    onUpdate={(itemIndex, title) =>
                                      updateVisit(index, {
                                        newWorkItems: visit.newWorkItems.map(
                                          (item, currentIndex) =>
                                            currentIndex === itemIndex
                                              ? { ...item, title }
                                              : item,
                                        ),
                                      })
                                    }
                                  />
                                ) : (
                                  <p className="visit-work-items-permission">
                                    Yeni uygulama eklemek için görev düzenleme
                                    yetkisi gerekir.
                                  </p>
                                )}
                              </div>
                            ) : null}
                            <button
                              className="text-action visit-resolution-save"
                              disabled={!canWriteVisits || planMutationPending}
                              type="button"
                              onClick={() => void saveVisitResolution(index)}
                            >
                              {visitSaveId === visit.id
                                ? "Kaydediliyor…"
                                : visit.persistedResolutionStatus === "completed"
                                  ? "Ziyaret içeriğini kaydet"
                                  : visitStatusLabel(visit.resolutionStatus)}
                            </button>
                          </>
                        ) : null}
                      </div>
                    ))}
                    {visits.length === 0 ? (
                      <p className="workspace-message">Bu ay için henüz ziyaret günü yok.</p>
                    ) : null}
                  </div>
                )}

                {!canWriteVisits ? (
                  <p className="plan-lock-note">
                    Bu planı değiştirmek için ziyaret düzenleme izni gerekir.
                  </p>
                ) : (
                  <>
                    {hasLockedVisits ? (
                      <p className="plan-lock-note">
                        Tamamlanan ziyaretlerin açıklamasını sonradan
                        güncelleyebilirsiniz. Plan, gerçekleşme günü ve iptal
                        edilmiş ziyaretler korunur.
                      </p>
                    ) : null}
                    <button
                      className="primary-action plan-submit"
                      disabled={planMutationPending}
                      type="submit"
                    >
                      {planSaveState === "saving" ? "Kaydediliyor…" : "Aylık planı kaydet"}
                    </button>
                  </>
                )}
                {planSaveState === "error" && planError !== null ? (
                  <p className="entry-error" role="alert">
                    {planError}
                  </p>
                ) : null}
              </form>
            )}
          </div>
        </> : null}
      </div>
      {canReadFinance ? <>
        <div className={styles.panel} role="tabpanel" id={`${panelId}-panel-statement`} aria-labelledby={`${panelId}-tab-statement`} hidden={tab !== "statement"} tabIndex={0}>
          {tab === "statement" || visitedFinanceTabs.includes("statement") ? <CustomerStatementWorkspace customerId={customerRecord.id} customerName={customerRecord.displayName} /> : null}
        </div>
        <div className={styles.panel} role="tabpanel" id={`${panelId}-panel-billing`} aria-labelledby={`${panelId}-tab-billing`} hidden={tab !== "billing"} tabIndex={0}>
          {tab === "billing" || visitedFinanceTabs.includes("billing") ? <CustomerBillingWorkspace customerId={customerRecord.id} customerName={customerRecord.displayName} /> : null}
        </div>
      </> : null}
    </section>
  );
}
