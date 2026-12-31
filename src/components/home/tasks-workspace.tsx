"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
} from "react";

import { PortalPageHeader } from "@/components/portal/portal-page-header";
import { BypusulaPendingNotice } from "@/components/home/bypusula-pending-notice";
import { TaskGroups, type BypusulaTaskSource } from "./task-groups";
import actions from "./workspace-actions.module.css";
import compact from "./task-cards.module.css";
import { RecordLifecycleControls } from "@/components/portal/record-lifecycle-controls";
import { redirectToPortalLogin as redirectToLogin } from "@/platform/navigation/portal-return-path";

type TaskStatus = "backlog" | "todo" | "in_progress" | "blocked" | "done" | "cancelled";
type TaskPriority = "low" | "normal" | "high" | "urgent";
type TaskRecurrenceFrequency = "daily" | "weekly" | "monthly";
type LoadState = "error" | "loading" | "ready";
type SaveState = "idle" | "saving";
type DueFilter = "all" | "today" | "overdue";

type TaskDto = Readonly<{
  bypusula?: BypusulaTaskSource | null;
  archiveReason?: string | null;
  archivedAtUtc?: string | null;
  assigneeEmail: string | null;
  assigneeDisplayName?: string | null;
  assigneeName?: string | null;
  assigneeUserAccountId: string | null;
  completedAtUtc: string | null;
  createdAtUtc: string;
  customerCode: string | null;
  customerId: string | null;
  customerName: string | null;
  description: string | null;
  dueOn: string | null;
  id: string;
  priority: TaskPriority;
  projectCode: string | null;
  projectId: string | null;
  projectName: string | null;
  recurrenceEndsOn: string | null;
  recurrenceFrequency: TaskRecurrenceFrequency | null;
  status: TaskStatus;
  title: string;
  updatedAtUtc: string;
  version: number;
  visitLinked: boolean;
}>;

type CustomerDto = Readonly<{
  displayName: string;
  id: string;
  projects?: readonly Readonly<{
    id: string;
    status: ProjectDto["status"];
  }>[];
  shortCode: string;
  status: "active" | "inactive";
}>;

type ProjectDto = Readonly<{
  displayName: string;
  id: string;
  shortCode: string;
  status: "planned" | "active" | "on_hold" | "completed" | "cancelled";
}>;

type TaskDraft = {
  assignmentMode: "none" | "user" | "name";
  assigneeUserAccountId: string;
  assigneeName: string;
  customerId: string;
  description: string;
  dueOn: string;
  priority: TaskPriority;
  projectId: string;
  recurrenceEndsOn: string;
  recurrenceFrequency: "" | TaskRecurrenceFrequency;
  status: TaskStatus;
  title: string;
};

const statusDefinitions: readonly Readonly<{
  label: string;
  status: TaskStatus;
}>[] = [
  { label: "Havuz", status: "backlog" },
  { label: "Yapılacak", status: "todo" },
  { label: "Devam ediyor", status: "in_progress" },
  { label: "Beklemede", status: "blocked" },
  { label: "Tamamlandı", status: "done" },
  { label: "İptal", status: "cancelled" },
];

const statusLabels: Readonly<Record<TaskStatus, string>> = Object.fromEntries(
  statusDefinitions.map((definition) => [definition.status, definition.label]),
) as Record<TaskStatus, string>;

const priorityLabels: Readonly<Record<TaskPriority, string>> = {
  high: "Yüksek",
  low: "Düşük",
  normal: "Normal",
  urgent: "Acil",
};

const priorityOrder: Readonly<Record<TaskPriority, number>> = {
  high: 1,
  low: 3,
  normal: 2,
  urgent: 0,
};

const recurrenceLabels: Readonly<Record<TaskRecurrenceFrequency, string>> = {
  daily: "Her gün",
  monthly: "Her ay",
  weekly: "Her hafta",
};

const dueDateFormatter = new Intl.DateTimeFormat("tr-TR", {
  day: "numeric",
  month: "short",
  timeZone: "Europe/Istanbul",
  year: "numeric",
});

function emptyDraft(): TaskDraft {
  return {
    assignmentMode: "none", assigneeUserAccountId: "", assigneeName: "",
    customerId: "",
    description: "",
    dueOn: "",
    priority: "normal",
    projectId: "",
    recurrenceEndsOn: "",
    recurrenceFrequency: "",
    status: "backlog",
    title: "",
  };
}

function taskDraft(task: TaskDto): TaskDraft {
  return {
    assignmentMode: task.assigneeUserAccountId ? "user" : task.assigneeName ? "name" : "none",
    assigneeUserAccountId: task.assigneeUserAccountId ?? "",
    assigneeName: task.assigneeName ?? "",
    customerId: task.customerId ?? "",
    description: task.description ?? "",
    dueOn: task.dueOn ?? "",
    priority: task.priority,
    projectId: task.projectId ?? "",
    recurrenceEndsOn: task.recurrenceEndsOn ?? "",
    recurrenceFrequency: task.recurrenceFrequency ?? "",
    status: task.status,
    title: task.title,
  };
}

function istanbulDate(now = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    day: "2-digit",
    month: "2-digit",
    timeZone: "Europe/Istanbul",
    year: "numeric",
  }).formatToParts(now);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((entry) => entry.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function dateAtNoonUtc(value: string): Date {
  const [year, month, day] = value.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day, 12));
}

function dueDateLabel(value: string, today: string): string {
  if (value === today) return "Bugün";
  return dueDateFormatter.format(dateAtNoonUtc(value));
}

function isOverdue(task: TaskDto, today: string): boolean {
  return task.status !== "done" && task.status !== "cancelled" && task.dueOn !== null && task.dueOn < today;
}

function canonicalSearch(value: string): string {
  return value.trim().toLocaleLowerCase("tr-TR");
}

function sortedTasks(tasks: readonly TaskDto[]): readonly TaskDto[] {
  return [...tasks].sort((left, right) => {
    const priorityDifference =
      priorityOrder[left.priority] - priorityOrder[right.priority];
    if (priorityDifference !== 0) return priorityDifference;
    if (left.dueOn === null && right.dueOn !== null) return 1;
    if (left.dueOn !== null && right.dueOn === null) return -1;
    const dateDifference = (left.dueOn ?? "").localeCompare(right.dueOn ?? "");
    if (dateDifference !== 0) return dateDifference;
    return left.id.localeCompare(right.id);
  });
}

function taskBody(draft: TaskDraft, canAssign = false) {
  const description = draft.description.trim();
  return {
    ...(canAssign ? {
      assigneeUserAccountId: draft.assignmentMode === "user" ? draft.assigneeUserAccountId || null : null,
      assigneeName: draft.assignmentMode === "name" ? draft.assigneeName.trim() || null : null,
    } : {}),
    customerId: draft.customerId || null,
    description: description.length === 0 ? null : description,
    dueOn: draft.dueOn || null,
    priority: draft.priority,
    projectId: draft.projectId || null,
    recurrenceEndsOn: draft.recurrenceEndsOn || null,
    recurrenceFrequency: draft.recurrenceFrequency || null,
    status: draft.status,
    title: draft.title.trim(),
  };
}

function taskUpdateBody(draft: TaskDraft, task: TaskDto, canAssign = false) {
  const next = taskBody(draft, canAssign);
  return {
    ...(canAssign && (next.assigneeUserAccountId !== task.assigneeUserAccountId || next.assigneeName !== (task.assigneeName ?? null))
      ? { assigneeUserAccountId: next.assigneeUserAccountId, assigneeName: next.assigneeName } : {}),
    ...(next.customerId === task.customerId ? {} : { customerId: next.customerId }),
    ...(next.description === task.description ? {} : { description: next.description }),
    ...(next.dueOn === task.dueOn ? {} : { dueOn: next.dueOn }),
    ...(next.priority === task.priority ? {} : { priority: next.priority }),
    ...(next.projectId === task.projectId ? {} : { projectId: next.projectId }),
    ...(next.recurrenceEndsOn === task.recurrenceEndsOn
      ? {}
      : { recurrenceEndsOn: next.recurrenceEndsOn }),
    ...(next.recurrenceFrequency === task.recurrenceFrequency
      ? {}
      : { recurrenceFrequency: next.recurrenceFrequency }),
    ...(next.status === task.status ? {} : { status: next.status }),
    ...(next.title === task.title ? {} : { title: next.title }),
    version: task.version,
  };
}

function taskBodyFromRecord(task: TaskDto, status: TaskStatus) {
  return {
    customerId: task.customerId,
    description: task.description,
    dueOn: task.dueOn,
    priority: task.priority,
    projectId: task.projectId,
    recurrenceEndsOn: task.recurrenceEndsOn,
    recurrenceFrequency: task.recurrenceFrequency,
    status,
    title: task.title,
    version: task.version,
  };
}

function statusClass(status: TaskStatus): string {
  return `task-column task-column-${status.replaceAll("_", "-")}`;
}

type TaskCardProps = Readonly<{
  expanded: boolean;
  canLifecycle: boolean;
  canReadHistory: boolean;
  canWrite: boolean;
  editing: boolean;
  onEdit: (task: TaskDto) => void;
  onStatusChange: (task: TaskDto, status: TaskStatus) => void;
  onLifecycleSuccess: () => void;
  registerCard: (id: string, element: HTMLElement | null) => void;
  task: TaskDto;
  today: string;
  updating: boolean;
}>;

function TaskCard({
  expanded,
  canLifecycle,
  canReadHistory,
  canWrite,
  editing,
  onEdit,
  onStatusChange,
  onLifecycleSuccess,
  registerCard,
  task,
  today,
  updating,
}: TaskCardProps) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const titleId = `task-title-${task.id}`;
  const visitLockId = `task-visit-lock-${task.id}`;
  const overdue = isOverdue(task, today);

  return (
    <article
      aria-busy={updating || undefined}
      aria-labelledby={titleId}
      className={`task-card task-card-priority-${task.priority}`}
      ref={(element) => registerCard(task.id, element)}
      tabIndex={-1}
    >
      <details className={compact.card} open={expanded || editing || undefined}
        onToggle={(event) => {
          if (event.target === event.currentTarget) setDetailsOpen(event.currentTarget.open);
        }}>
        <summary aria-label={`${task.title} ayrıntıları`}>
          <span className={compact.chevron} aria-hidden="true">›</span>
          <div className={compact.summaryText}>
            <h4 id={titleId}>{task.title}</h4>
            <span className={compact.assignee}>Sorumlu: {task.assigneeName || task.assigneeDisplayName || task.assigneeEmail || "Atanmamış"}</span>
            <span className={compact.summaryMeta}>
              {task.customerName && <span>{task.customerName}</span>}
              {task.dueOn && <time className={overdue ? "task-due-overdue" : undefined} dateTime={task.dueOn}>{dueDateLabel(task.dueOn, today)}{overdue ? " · Gecikti" : ""}</time>}
              {task.priority !== "normal" && <span>{priorityLabels[task.priority]}</span>}
            </span>
          </div>
        </summary>
        {(expanded || editing || detailsOpen) && <div className={compact.body}>
      <div className="task-card-heading">
        <div>
          {task.projectName === null ? null : (
            <p className="task-card-project">
              <span className="sr-only">Proje: </span>
              {task.projectName}
              {task.projectCode === null ? null : ` · ${task.projectCode}`}
            </p>
          )}
          {task.customerName !== null ? (
            <p className="task-card-customer">
              {task.customerName}
              {task.customerCode === null ? null : (
                <span>{task.customerCode}</span>
              )}
            </p>
          ) : (
            <p className="task-card-customer task-card-customer-empty">
              Müşteri bağlantısı yok
            </p>
          )}
        </div>
        {task.priority === "normal" ? null : (
          <span className={`task-priority task-priority-${task.priority}`}>
            {priorityLabels[task.priority]}
          </span>
        )}
      </div>

      {task.description === null ? null : (
        <p className="task-card-description">{task.description}</p>
      )}

      {task.visitLinked ? (
        <p className="task-card-customer" id={visitLockId}>
          Ziyarete bağlı · firma, proje, vade, tekrar ve durum ziyaret kaydınca yönetilir
        </p>
      ) : null}

      <div className="task-card-meta">
        {task.dueOn === null ? (
          <span>Vade yok</span>
        ) : (
          <span className={overdue ? "task-due-overdue" : undefined}>
            <time dateTime={task.dueOn}>{dueDateLabel(task.dueOn, today)}</time>
            {overdue ? " · Gecikti" : null}
          </span>
        )}
        {task.recurrenceFrequency === null ? null : (
          <span className="task-recurrence-badge">
            {recurrenceLabels[task.recurrenceFrequency]}
            {task.recurrenceEndsOn === null
              ? null
              : ` · ${dueDateFormatter.format(dateAtNoonUtc(task.recurrenceEndsOn))} tarihine kadar`}
          </span>
        )}
        <span>v{task.version}</span>
      </div>

      <div className="task-card-actions">
        {canWrite ? <label className="task-card-status-field">
          <span>Durum</span>
          <select
            aria-describedby={task.visitLinked ? visitLockId : undefined}
            aria-label={`${task.title} durumu`}
            disabled={updating || task.visitLinked}
            value={task.status}
            onChange={(event) =>
              onStatusChange(task, event.target.value as TaskStatus)
            }
          >
            {statusDefinitions.map((definition) => (
              <option key={definition.status} value={definition.status}>
                {definition.label}
              </option>
            ))}
          </select>
        </label> : null}
        {canWrite ? <button
          aria-controls="task-editor"
          aria-expanded={editing}
          aria-label={`${task.title} görevini düzenle`}
          className="task-card-edit"
          disabled={updating}
          type="button"
          onClick={() => onEdit(task)}
        >
          Düzenle
        </button> : null}
        <RecordLifecycleControls
          actions={!canLifecycle ? [] : task.archivedAtUtc ? [{
            description: "Görevi arşivden çıkarır; tamamlandı veya iptal durumunu ayrıca değiştirmez.",
            id: "restore",
            label: "Arşivden çıkar",
            request: {
              action: "restore",
              endpoint: `/api/tasks/${task.id}/lifecycle`,
              kind: "lifecycle",
              version: task.version,
            },
          }] : task.status === "done" || task.status === "cancelled" ? [{
            description: "Görevi aktif panodan kaldırır; geçmiş kaydı korunur.",
            id: "archive",
            label: "Arşivle",
            request: {
              action: "archive",
              endpoint: `/api/tasks/${task.id}/lifecycle`,
              kind: "lifecycle",
              version: task.version,
            },
            tone: "danger",
          }] : []}
          canReadHistory={canReadHistory}
          entityId={task.id}
          entityLabel={task.title}
          entityType="work_task"
          onSuccess={onLifecycleSuccess}
        />
      </div>
        </div>}
      </details>
    </article>
  );
}

type TasksWorkspaceProps = Readonly<{
  capabilities?: Readonly<{
    canAssignTasks?: boolean;
    canExportReports: boolean;
    canLifecycleTasks: boolean;
    canReadAudit: boolean;
    canReadCustomers: boolean;
    canReadProjects: boolean;
    canWriteTasks: boolean;
  }>;
  initialCreate?: boolean;
}>;

const fullTaskCapabilities: NonNullable<TasksWorkspaceProps["capabilities"]> = {
  canAssignTasks: true,
  canExportReports: true,
  canLifecycleTasks: true,
  canReadAudit: true,
  canReadCustomers: true,
  canReadProjects: true,
  canWriteTasks: true,
};

export function TasksWorkspace({
  capabilities = fullTaskCapabilities,
  initialCreate = false,
}: TasksWorkspaceProps) {
  const router = useRouter();
  const [tasks, setTasks] = useState<readonly TaskDto[]>([]);
  const [customers, setCustomers] = useState<readonly CustomerDto[]>([]);
  const [projects, setProjects] = useState<readonly ProjectDto[]>([]);
  const [loadState, setLoadState] = useState<LoadState>("loading");
  const [requestRevision, setRequestRevision] = useState(0);
  const [query, setQuery] = useState("");
  const [expandedCards, setExpandedCards] = useState(false);
  const [assignees, setAssignees] = useState<readonly { id: string; displayName: string; email: string }[]>([]);
  const [assigneeLoad, setAssigneeLoad] = useState<LoadState>("loading");
  const [assigneeRevision, setAssigneeRevision] = useState(0);
  const [dueFilter, setDueFilter] = useState<DueFilter>("all");
  const [customerFilter, setCustomerFilter] = useState("all");
  const [projectFilter, setProjectFilter] = useState("all");
  const [mobileStatus, setMobileStatus] = useState<TaskStatus>("todo");
  const [editorOpen, setEditorOpen] = useState(
    initialCreate && capabilities.canWriteTasks,
  );
  const [editingTask, setEditingTask] = useState<TaskDto | null>(null);
  const [draft, setDraft] = useState<TaskDraft>(() => emptyDraft());
  const [saveState, setSaveState] = useState<SaveState>("idle");
  const [formError, setFormError] = useState<string | null>(null);
  const [boardError, setBoardError] = useState<string | null>(null);
  const [updatingTaskId, setUpdatingTaskId] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [focusTaskId, setFocusTaskId] = useState<string | null>(null);
  const createButtonRef = useRef<HTMLButtonElement>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const taskCardRefs = useRef(new Map<string, HTMLElement>());
  const today = useMemo(() => istanbulDate(), []);

  useEffect(() => {
    if (!editorOpen || !capabilities.canAssignTasks) return;
    let active = true;
    fetch("/api/tasks/assignees", { cache: "no-store", credentials: "same-origin" })
      .then(async response => {
        if (!response.ok) throw new Error("Assignees unavailable");
        const data = await response.json();
        if (!Array.isArray(data.users)) throw new Error("Assignees unavailable");
        if (active) { setAssignees(data.users); setAssigneeLoad("ready"); }
      }).catch(() => { if (active) setAssigneeLoad("error"); });
    return () => { active = false; };
  }, [editorOpen, capabilities.canAssignTasks, assigneeRevision]);

  useEffect(() => {
    const controller = new AbortController();
    let current = true;

    void (async () => {
      const tasksResponse = await fetch("/api/tasks", {
        cache: "no-store",
        credentials: "same-origin",
        signal: controller.signal,
      });
      const customersResponse = capabilities.canReadCustomers
        ? await fetch("/api/customers", {
            cache: "no-store",
            credentials: "same-origin",
            signal: controller.signal,
          })
        : null;
      const projectsResponse = capabilities.canReadProjects
        ? await fetch("/api/projects", {
            cache: "no-store",
            credentials: "same-origin",
            signal: controller.signal,
          })
        : null;

      return [tasksResponse, customersResponse, projectsResponse] as const;
    })()
      .then(async ([tasksResponse, customersResponse, projectsResponse]) => {
        if (
          tasksResponse.status === 401 ||
          customersResponse?.status === 401 ||
          projectsResponse?.status === 401
        ) {
          redirectToLogin();
          return null;
        }
        if (
          !tasksResponse.ok ||
          (customersResponse !== null && !customersResponse.ok) ||
          (projectsResponse !== null && !projectsResponse.ok)
        ) {
          throw new Error("Task workspace is unavailable.");
        }
        const taskPayload = (await tasksResponse.json()) as { tasks?: TaskDto[] };
        const customerPayload = customersResponse
          ? ((await customersResponse.json()) as { customers?: CustomerDto[] })
          : null;
        const projectPayload = projectsResponse
          ? ((await projectsResponse.json()) as { projects?: ProjectDto[] })
          : null;
        if (
          !Array.isArray(taskPayload.tasks) ||
          (customerPayload !== null && !Array.isArray(customerPayload.customers)) ||
          (projectPayload !== null && !Array.isArray(projectPayload.projects))
        ) {
          throw new Error("Task workspace response is invalid.");
        }
        const taskCustomers = new Map<string, CustomerDto>();
        const taskProjects = new Map<string, ProjectDto>();
        for (const task of taskPayload.tasks) {
          if (task.customerId && task.customerName) {
            taskCustomers.set(task.customerId, {
              displayName: task.customerName,
              id: task.customerId,
              shortCode: task.customerCode ?? "—",
              status: "active",
            });
          }
          if (task.projectId && task.projectName) {
            taskProjects.set(task.projectId, {
              displayName: task.projectName,
              id: task.projectId,
              shortCode: task.projectCode ?? "—",
              status: "active",
            });
          }
        }
        return {
          customers: customerPayload?.customers ?? [...taskCustomers.values()],
          projects: projectPayload?.projects ?? [...taskProjects.values()],
          tasks: taskPayload.tasks,
        };
      })
      .then((payload) => {
        if (!current || payload === null) return;
        setTasks(payload.tasks);
        setCustomers(payload.customers);
        setProjects(payload.projects);
        if (
          payload.tasks.length > 0 &&
          !payload.tasks.some((task) => task.status === "todo")
        ) {
          setMobileStatus(payload.tasks[0].status);
        }
        setBoardError(null);
        setLoadState("ready");
      })
      .catch((error: unknown) => {
        if (!current) return;
        if (error instanceof DOMException && error.name === "AbortError") return;
        setLoadState("error");
      });

    return () => {
      current = false;
      controller.abort();
    };
  }, [capabilities, requestRevision]);

  useEffect(() => {
    if (editorOpen) titleInputRef.current?.focus();
  }, [editingTask?.id, editorOpen]);

  useEffect(() => {
    if (focusTaskId === null) return;
    const card = taskCardRefs.current.get(focusTaskId);
    if (card === undefined) return;
    const ownDetails = card.querySelector("details");
    if (ownDetails) ownDetails.open = true;
    let disclosure = card.closest("details");
    while (disclosure) {
      disclosure.open = true;
      disclosure = disclosure.parentElement?.closest("details") ?? null;
    }
    card.focus();
    setFocusTaskId(null);
  }, [focusTaskId, mobileStatus, tasks]);

  const visibleTasks = useMemo(() => {
    const search = canonicalSearch(query);
    return tasks.filter((task) => {
      const matchesQuery =
        search.length === 0 ||
        canonicalSearch(task.title).includes(search) ||
        canonicalSearch(task.description ?? "").includes(search) ||
        canonicalSearch(task.assigneeName ?? task.assigneeDisplayName ?? task.assigneeEmail ?? "").includes(search) ||
        canonicalSearch(task.customerName ?? "").includes(search) ||
        canonicalSearch(task.customerCode ?? "").includes(search) ||
        canonicalSearch(task.projectName ?? "").includes(search) ||
        canonicalSearch(task.projectCode ?? "").includes(search);
      const matchesDue =
        dueFilter === "all" ||
        (dueFilter === "today" && task.dueOn === today) ||
        (dueFilter === "overdue" && isOverdue(task, today));
      const matchesProject =
        projectFilter === "all" ||
        (projectFilter === "unassigned"
          ? task.projectId === null
          : task.projectId === projectFilter);
      const matchesCustomer =
        customerFilter === "all" ||
        (customerFilter === "unassigned"
          ? task.customerId === null
          : task.customerId === customerFilter);
      return matchesQuery && matchesDue && matchesProject && matchesCustomer;
    });
  }, [customerFilter, dueFilter, projectFilter, query, tasks, today]);

  const editorProjects = useMemo(() => {
    if (draft.customerId === "") return projects;
    const customer = customers.find((item) => item.id === draft.customerId);
    if (customer?.projects === undefined) return projects;
    const linkedIds = new Set(customer.projects.map((project) => project.id));
    return projects.filter(
      (project) =>
        linkedIds.has(project.id) ||
        (editingTask?.customerId === draft.customerId &&
          editingTask.projectId === project.id),
    );
  }, [customers, draft.customerId, editingTask, projects]);

  const editorCustomers = useMemo(() => {
    if (draft.projectId === "") return customers;
    return customers.filter(
      (customer) =>
        customer.projects === undefined ||
        customer.projects.some((project) => project.id === draft.projectId) ||
        (editingTask?.projectId === draft.projectId &&
          editingTask.customerId === customer.id),
    );
  }, [customers, draft.projectId, editingTask]);

  const tasksByStatus = useMemo(
    () =>
      Object.fromEntries(
        statusDefinitions.map((definition) => [
          definition.status,
          sortedTasks(
            visibleTasks.filter((task) => task.status === definition.status),
          ),
        ]),
      ) as Record<TaskStatus, readonly TaskDto[]>,
    [visibleTasks],
  );

  function registerCard(id: string, element: HTMLElement | null) {
    if (element === null) taskCardRefs.current.delete(id);
    else taskCardRefs.current.set(id, element);
  }

  function openCreateEditor() {
    setDraft(emptyDraft());
    setEditingTask(null);
    setFormError(null);
    setSaveState("idle");
    setEditorOpen(true);
  }

  function openEditEditor(task: TaskDto) {
    setDraft(taskDraft(task));
    setEditingTask(task);
    setFormError(null);
    setSaveState("idle");
    setEditorOpen(true);
  }

  function closeEditor(returnFocus = true) {
    const editedId = editingTask?.id ?? null;
    setEditorOpen(false);
    setEditingTask(null);
    setFormError(null);
    setSaveState("idle");
    if (initialCreate) router.replace("/gorevler", { scroll: false });
    if (!returnFocus) return;
    if (editedId === null) createButtonRef.current?.focus();
    else setFocusTaskId(editedId);
  }

  function updateDraft(next: Partial<TaskDraft>) {
    setDraft((current) => ({ ...current, ...next }));
  }

  async function submitTask(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const body = taskBody(draft, capabilities.canAssignTasks);
    if (capabilities.canAssignTasks && ((draft.assignmentMode === "user" && !draft.assigneeUserAccountId) || (draft.assignmentMode === "name" && !draft.assigneeName.trim()))) {
      setFormError("Bir sorumlu seçin veya kişinin adını yazın.");
      return;
    }
    if (body.title.length === 0) {
      setFormError("Görev başlığı zorunludur.");
      return;
    }
    if (body.recurrenceFrequency !== null && body.dueOn === null) {
      setFormError("Tekrarlanan görevlerde vade zorunludur.");
      return;
    }
    if (
      body.recurrenceEndsOn !== null &&
      body.dueOn !== null &&
      body.recurrenceEndsOn < body.dueOn
    ) {
      setFormError("Tekrar bitiş tarihi görev vadesinden önce olamaz.");
      return;
    }
    if (
      editingTask === null &&
      body.recurrenceFrequency !== null &&
      (body.status === "done" || body.status === "cancelled")
    ) {
      setFormError("Tekrarlanan yeni görev tamamlandı veya iptal durumunda başlayamaz.");
      return;
    }

    const existing = editingTask;
    const requestBody = existing === null ? body : taskUpdateBody(draft, existing, capabilities.canAssignTasks);
    if (existing !== null && Object.keys(requestBody).length === 1) {
      setAnnouncement(`${existing.title} görevinde değişiklik yok.`);
      closeEditor(false);
      setFocusTaskId(existing.id);
      return;
    }
    setSaveState("saving");
    setFormError(null);
    setBoardError(null);
    try {
      const response = await fetch(
        existing === null ? "/api/tasks" : `/api/tasks/${existing.id}`,
        {
          body: JSON.stringify(requestBody),
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          method: existing === null ? "POST" : "PATCH",
        },
      );
      if (response.status === 401) {
        setSaveState("idle");
        redirectToLogin();
        return;
      }
      const payload = (await response.json()) as {
        status?: string;
        task?: TaskDto;
      };
      if (!response.ok || payload.task === undefined) {
        setFormError(
          payload.status === "visit_linked_fields_locked"
            ? "Ziyarete bağlı görevlerde firma, proje, vade ve durum ziyaret kaydından yönetilir."
            : payload.status === "customer_project_mismatch"
            ? "Seçilen müşteri bu projeye bağlı değil. Müşteri veya proje seçimini değiştirin."
            : payload.status === "assignee_not_found"
              ? "Seçilen kullanıcı artık aktif değil. Başka bir sorumlu seçin."
            : response.status === 409
              ? "Görev başka bir işlemde değişti. Sayfayı yenileyip yeniden deneyin."
            : payload.status === "validation_error"
              ? "Başlık, vade, öncelik ve durum alanlarını kontrol edin."
              : "Görev kaydedilemedi. Lütfen yeniden deneyin.",
        );
        setSaveState("idle");
        return;
      }

      const savedTask = payload.task;
      setTasks((current) => [
        ...current.filter((task) => task.id !== savedTask.id),
        savedTask,
      ]);
      if (
        existing !== null &&
        existing.recurrenceFrequency !== null &&
        savedTask.status === "done"
      ) {
        setRequestRevision((current) => current + 1);
      }
      if (existing === null) {
        setQuery("");
        setCustomerFilter("all");
        setDueFilter("all");
        setProjectFilter("all");
      }
      if (
        projectFilter !== "all" &&
        (projectFilter === "unassigned"
          ? savedTask.projectId !== null
          : savedTask.projectId !== projectFilter)
      ) {
        setProjectFilter("all");
      }
      if (
        customerFilter !== "all" &&
        (customerFilter === "unassigned"
          ? savedTask.customerId !== null
          : savedTask.customerId !== customerFilter)
      ) {
        setCustomerFilter("all");
      }
      setMobileStatus(savedTask.status);
      setAnnouncement(
        existing === null
          ? `${savedTask.title} görevi ${statusLabels[savedTask.status]} sütununa eklendi.`
          : `${savedTask.title} görevi güncellendi.`,
      );
      setSaveState("idle");
      closeEditor(false);
      setFocusTaskId(savedTask.id);
    } catch {
      setFormError("Görev kaydedilemedi. Bağlantıyı kontrol edip yeniden deneyin.");
      setSaveState("idle");
    }
  }

  async function changeTaskStatus(task: TaskDto, status: TaskStatus) {
    if (task.visitLinked || task.status === status || updatingTaskId !== null) {
      return;
    }
    setUpdatingTaskId(task.id);
    setBoardError(null);
    try {
      const response = await fetch(`/api/tasks/${task.id}`, {
        body: JSON.stringify(taskBodyFromRecord(task, status)),
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        method: "PATCH",
      });
      if (response.status === 401) {
        redirectToLogin();
        return;
      }
      const payload = (await response.json()) as {
        status?: string;
        task?: TaskDto;
      };
      if (!response.ok || payload.task === undefined) {
        setBoardError(
          payload.status === "customer_project_mismatch"
            ? "Bu müşteri artık görevin projesine bağlı değil. Müşteri veya proje bağlantısını düzeltip yeniden deneyin."
            : response.status === 409
            ? "Görev başka bir işlemde değişti. Panoyu yenileyip yeniden deneyin."
            : "Görev durumu değiştirilemedi. Lütfen yeniden deneyin.",
        );
        return;
      }

      const savedTask = payload.task;
      setTasks((current) =>
        current.map((item) => (item.id === savedTask.id ? savedTask : item)),
      );
      if (
        task.recurrenceFrequency !== null &&
        savedTask.status === "done"
      ) {
        setRequestRevision((current) => current + 1);
      }
      setMobileStatus(savedTask.status);
      setAnnouncement(
        `${savedTask.title} görevi ${statusLabels[savedTask.status]} sütununa taşındı.`,
      );
      setFocusTaskId(savedTask.id);
    } catch {
      setBoardError(
        "Görev durumu değiştirilemedi. Bağlantıyı kontrol edip yeniden deneyin.",
      );
    } finally {
      setUpdatingTaskId(null);
    }
  }

  return (
    <div className="tasks-page-workspace">
      <PortalPageHeader
        actions={capabilities.canExportReports || capabilities.canWriteTasks ? (
          <>
            {capabilities.canWriteTasks ? (
              <BypusulaPendingNotice enabled={loadState === "ready"} />
            ) : null}
            {capabilities.canExportReports ? (
              <Link
                aria-label="Firma görev raporu"
                className={actions.secondary}
                href={
                  customerFilter !== "all" && customerFilter !== "unassigned"
                    ? `/gorevler/rapor?customerId=${encodeURIComponent(customerFilter)}`
                    : "/gorevler/rapor"
                }
              >
                <svg
                  aria-hidden="true"
                  fill="none"
                  focusable="false"
                  viewBox="0 0 16 16"
                >
                  <path d="M3 13V8.5M8 13V3M13 13V6" />
                  <path d="M1.75 13.25h12.5" />
                </svg>
                <span>Firma raporu</span>
              </Link>
            ) : null}
            {capabilities.canWriteTasks ? (
              <button
                aria-controls="task-editor"
                aria-expanded={editorOpen}
                className={actions.primary}
                disabled={saveState === "saving"}
                ref={createButtonRef}
                type="button"
                onClick={() => {
                  if (editorOpen) closeEditor();
                  else openCreateEditor();
                }}
              >
                {editorOpen ? "Formu kapat" : "+ Görev ekle"}
              </button>
            ) : null}
          </>
        ) : undefined}
        context="İş takibi"
        note="İşleri aşamalarına göre takip edin. ByPusula analizlerini ve programlarını açarak görevlerine ulaşın."
        title="Görevler"
      />

      {editorOpen && capabilities.canWriteTasks ? (
        <section
          className="task-editor"
          id="task-editor"
          aria-labelledby="task-editor-title"
        >
          <div className="task-editor-intro">
            <p className="section-kicker">
              {editingTask === null ? "Yeni kayıt" : "Görev düzenleme"}
            </p>
            <h2 id="task-editor-title">
              {editingTask === null ? "Görev ekle" : "Görevi güncelle"}
            </h2>
            <p>
              {editingTask?.visitLinked
                ? "Bu görev bir ziyaret kaydından üretildi. Firma, proje, vade, tekrar ve durum ziyaret kaydınca korunur; başlık, açıklama, öncelik ve sorumlu düzenlenebilir."
                : "Görevi ilgili proje dosyasına bağlayın; gerekiyorsa müşteri ve vade ekleyin."}
            </p>
          </div>
          <form onSubmit={submitTask}>
            {capabilities.canAssignTasks && <fieldset className={compact.assignment}>
              <legend>Görev ataması</legend>
              <label><span>Atama şekli</span><select value={draft.assignmentMode} onChange={event => updateDraft({ assignmentMode: event.target.value as TaskDraft["assignmentMode"] })}>
                <option value="none">Sorumlu atanmadı</option><option value="user">Kayıtlı kullanıcı seç</option><option value="name">Kişinin adını yaz</option>
              </select></label>
              {draft.assignmentMode === "user" && <label><span>Sorumlu kullanıcı</span><select required value={draft.assigneeUserAccountId} disabled={assigneeLoad !== "ready"} onChange={event => updateDraft({ assigneeUserAccountId: event.target.value })}>
                <option value="">{assigneeLoad === "loading" ? "Kullanıcılar yükleniyor…" : "Kullanıcı seçin"}</option>
                {draft.assigneeUserAccountId && !assignees.some(user => user.id === draft.assigneeUserAccountId) && <option value={draft.assigneeUserAccountId}>{editingTask?.assigneeDisplayName || editingTask?.assigneeEmail || "Mevcut sorumlu"} (mevcut atama)</option>}
                {assignees.map(user => <option key={user.id} value={user.id}>{user.displayName} · {user.email}</option>)}
              </select></label>}
              {draft.assignmentMode === "name" && <label><span>Sorumlunun adı soyadı</span><input aria-label="Sorumlunun adı soyadı" aria-describedby="task-assignee-help" required maxLength={191} value={draft.assigneeName} placeholder="Örn. Ayşe Yılmaz" onChange={event => updateDraft({ assigneeName: event.target.value })} /><small id="task-assignee-help">Bu kişi için kullanıcı hesabı açılması gerekmez.</small></label>}
              {draft.assignmentMode === "user" && assigneeLoad === "error" && <p>Kullanıcılar yüklenemedi. <button type="button" className={actions.secondary} onClick={() => { setAssigneeLoad("loading"); setAssigneeRevision(value => value + 1); }}>Yeniden dene</button></p>}
            </fieldset>}
            <label className="task-editor-title-field">
              <span>Görev başlığı</span>
              <input
                maxLength={191}
                ref={titleInputRef}
                required
                value={draft.title}
                onChange={(event) => updateDraft({ title: event.target.value })}
              />
            </label>
            <label>
              <span>Proje</span>
              <select
                disabled={editingTask?.visitLinked === true}
                value={draft.projectId}
                onChange={(event) =>
                  updateDraft({ projectId: event.target.value })
                }
              >
                <option value="">Proje bağlantısı yok</option>
                {draft.projectId !== "" &&
                !projects.some((project) => project.id === draft.projectId) ? (
                  <option value={draft.projectId}>
                    {editingTask?.projectName ?? "Mevcut proje"}
                  </option>
                ) : null}
                {editorProjects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.displayName} · {project.shortCode}
                    {project.status === "completed" || project.status === "cancelled"
                      ? " (kapalı)"
                      : project.status === "on_hold"
                        ? " (beklemede)"
                        : ""}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>Müşteri</span>
              <select
                disabled={editingTask?.visitLinked === true}
                value={draft.customerId}
                onChange={(event) =>
                  updateDraft({ customerId: event.target.value })
                }
              >
                <option value="">Müşteri bağlantısı yok</option>
                {draft.customerId !== "" &&
                !customers.some((customer) => customer.id === draft.customerId) ? (
                  <option value={draft.customerId}>
                    {editingTask?.customerName ?? "Mevcut müşteri"}
                  </option>
                ) : null}
                {editorCustomers.map((customer) => (
                  <option key={customer.id} value={customer.id}>
                    {customer.displayName} · {customer.shortCode}
                    {customer.status === "inactive" ? " (pasif)" : ""}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>Vade</span>
              <input
                disabled={editingTask?.visitLinked === true}
                max="9999-12-31"
                min="1000-01-01"
                required={draft.recurrenceFrequency !== ""}
                type="date"
                value={draft.dueOn}
                onChange={(event) => updateDraft({ dueOn: event.target.value })}
              />
            </label>
            <label>
              <span>Tekrar</span>
              <select
                disabled={editingTask?.visitLinked === true}
                value={draft.recurrenceFrequency}
                onChange={(event) => {
                  const recurrenceFrequency = event.target.value as
                    | ""
                    | TaskRecurrenceFrequency;
                  updateDraft({
                    recurrenceEndsOn:
                      recurrenceFrequency === "" ? "" : draft.recurrenceEndsOn,
                    recurrenceFrequency,
                    status:
                      editingTask === null &&
                      recurrenceFrequency !== "" &&
                      (draft.status === "done" || draft.status === "cancelled")
                        ? "todo"
                        : draft.status,
                  });
                }}
              >
                <option value="">Tek seferlik</option>
                <option value="daily">Günlük</option>
                <option value="weekly">Haftalık</option>
                <option value="monthly">Aylık</option>
              </select>
            </label>
            {draft.recurrenceFrequency === "" ? null : (
              <label>
                <span>Tekrar bitiş tarihi</span>
                <input
                  disabled={editingTask?.visitLinked === true}
                  max="9999-12-31"
                  min={draft.dueOn || "1000-01-01"}
                  type="date"
                  value={draft.recurrenceEndsOn}
                  onChange={(event) =>
                    updateDraft({ recurrenceEndsOn: event.target.value })
                  }
                />
              </label>
            )}
            <label>
              <span>Öncelik</span>
              <select
                value={draft.priority}
                onChange={(event) =>
                  updateDraft({ priority: event.target.value as TaskPriority })
                }
              >
                {Object.entries(priorityLabels).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>Durum</span>
              <select
                disabled={editingTask?.visitLinked === true}
                value={draft.status}
                onChange={(event) =>
                  updateDraft({ status: event.target.value as TaskStatus })
                }
              >
                {statusDefinitions.map((definition) => (
                  <option key={definition.status} value={definition.status}>
                    {definition.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="task-editor-description-field">
              <span>Açıklama</span>
              <textarea
                maxLength={4000}
                rows={3}
                value={draft.description}
                onChange={(event) =>
                  updateDraft({ description: event.target.value })
                }
              />
            </label>
            <div className="task-editor-actions">
              <button
                className="text-action"
                disabled={saveState === "saving"}
                type="button"
                onClick={() => closeEditor()}
              >
                Vazgeç
              </button>
              <button
                className="primary-action"
                disabled={saveState === "saving"}
                type="submit"
              >
                {saveState === "saving"
                  ? "Kaydediliyor…"
                  : editingTask === null
                    ? "Görevi kaydet"
                    : "Değişiklikleri kaydet"}
              </button>
            </div>
            {formError === null ? null : (
              <p className="task-editor-error" role="alert">
                {formError}
              </p>
            )}
          </form>
        </section>
      ) : null}

      <section className="task-board-workspace" aria-labelledby="task-board-title">
        <div className="task-board-heading">
          <div>
            <p className="section-kicker">
              Kayıt / {String(tasks.length).padStart(2, "0")}
            </p>
            <h2 id="task-board-title">Görev panosu</h2>
          </div>
          <div className="task-board-tools" aria-label="Görev araçları">
            <button type="button" className={actions.secondary} aria-pressed={expandedCards} onClick={() => setExpandedCards(value => !value)}>{expandedCards ? "Kartları daralt" : "Kartları genişlet"}</button>
            <label className="task-search-field">
              <span className="sr-only">Görev ara</span>
              <input
                placeholder="Görev, sorumlu, proje veya müşteri ara"
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </label>
            <label className="task-project-filter">
              <span className="sr-only">Müşteri filtresi</span>
              <select
                aria-label="Müşteri filtresi"
                value={customerFilter}
                onChange={(event) => setCustomerFilter(event.target.value)}
              >
                <option value="all">Tüm müşteriler</option>
                <option value="unassigned">Müşterisiz görevler</option>
                {customers.map((customer) => (
                  <option key={customer.id} value={customer.id}>
                    {customer.displayName}
                  </option>
                ))}
              </select>
            </label>
            <label className="task-project-filter">
              <span className="sr-only">Proje filtresi</span>
              <select
                aria-label="Proje filtresi"
                value={projectFilter}
                onChange={(event) => setProjectFilter(event.target.value)}
              >
                <option value="all">Tüm projeler</option>
                <option value="unassigned">Projesiz görevler</option>
                {projects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.displayName}
                  </option>
                ))}
              </select>
            </label>
            <div className="task-filter-set" aria-label="Vade filtresi">
              {([
                ["all", "Tümü"],
                ["today", "Bugün"],
                ["overdue", "Geciken"],
              ] as const).map(([value, label]) => (
                <button
                  aria-pressed={dueFilter === value}
                  className={dueFilter === value ? "is-selected" : undefined}
                  key={value}
                  type="button"
                  onClick={() => setDueFilter(value)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        </div>

        <p className="sr-only" aria-live="polite">
          {announcement}
        </p>

        {boardError === null ? null : (
          <div className="task-board-message task-board-message-error" role="alert">
            <span>{boardError}</span>
            <button
              type="button"
              onClick={() => {
                setLoadState("loading");
                setBoardError(null);
                setRequestRevision((current) => current + 1);
              }}
            >
              Panoyu yenile
            </button>
          </div>
        )}

        {loadState === "loading" ? (
          <p className="task-board-message" role="status">
            Görev panosu hazırlanıyor…
          </p>
        ) : null}

        {loadState === "error" ? (
          <div className="task-board-message task-board-message-error" role="alert">
            <span>Görev panosuna ulaşılamadı. Bağlantıyı kontrol edin.</span>
            <button
              type="button"
              onClick={() => {
                setLoadState("loading");
                setRequestRevision((current) => current + 1);
              }}
            >
              Yeniden dene
            </button>
          </div>
        ) : null}

        {loadState === "ready" && tasks.length === 0 ? (
          <div className="task-board-empty" role="status">
            <span aria-hidden="true">00</span>
            <div>
              <strong>Henüz görev kaydı yok.</strong>
              <p>İlk işi Havuz veya Yapılacak aşamasına ekleyerek başlayın.</p>
              {capabilities.canWriteTasks ? (
                <button className="text-action" type="button" onClick={openCreateEditor}>
                  İlk görevi ekle
                </button>
              ) : null}
            </div>
          </div>
        ) : null}

        {loadState === "ready" && tasks.length > 0 && visibleTasks.length === 0 ? (
          <div className="task-board-empty task-board-filter-empty" role="status">
            <span aria-hidden="true">00</span>
            <div>
              <strong>Filtrelerle eşleşen görev yok.</strong>
              <p>Arama, proje veya vade filtresini temizleyerek tüm kayıtları açın.</p>
              <button
                className="text-action"
                type="button"
                onClick={() => {
                  setQuery("");
                  setCustomerFilter("all");
                  setDueFilter("all");
                  setProjectFilter("all");
                }}
              >
                Filtreleri temizle
              </button>
            </div>
          </div>
        ) : null}

        {loadState === "ready" && visibleTasks.length > 0 ? (
          <>
            <label className="task-mobile-stage-field">
              <span>Mobil aşama</span>
              <select
                aria-label="Gösterilen Kanban aşaması"
                aria-controls={`task-column-${mobileStatus}`}
                value={mobileStatus}
                onChange={(event: ChangeEvent<HTMLSelectElement>) =>
                  setMobileStatus(event.target.value as TaskStatus)
                }
              >
                {statusDefinitions.map((definition) => (
                  <option key={definition.status} value={definition.status}>
                    {definition.label} ({tasksByStatus[definition.status].length})
                  </option>
                ))}
              </select>
            </label>

            <div className="task-board-scroll">
              <div className="task-board-grid">
                {statusDefinitions.map((definition, index) => {
                  const columnTasks = tasksByStatus[definition.status];
                  const headingId = `task-column-${definition.status}-title`;
                  return (
                    <section
                      aria-labelledby={headingId}
                      className={statusClass(definition.status)}
                      data-mobile-visible={definition.status === mobileStatus}
                      id={`task-column-${definition.status}`}
                      key={definition.status}
                    >
                      <header className="task-column-heading">
                        <div>
                          <span aria-hidden="true">
                            {String(index + 1).padStart(2, "0")}
                          </span>
                          <h3 id={headingId}>{definition.label}</h3>
                        </div>
                        <span aria-label={`${columnTasks.length} görev`}>
                          {String(columnTasks.length).padStart(2, "0")}
                        </span>
                      </header>
                      {columnTasks.length === 0 ? (
                        <p className="task-column-empty">Bu aşamada görev yok.</p>
                      ) : (
                        <TaskGroups tasks={columnTasks} expandMatches={expandedCards || query.trim().length > 0} renderTask={(task) => (
                              <TaskCard
                                expanded={expandedCards || query.trim().length > 0}
                                canLifecycle={capabilities.canLifecycleTasks}
                                canReadHistory={capabilities.canReadAudit}
                                canWrite={capabilities.canWriteTasks}
                                editing={editingTask?.id === task.id && editorOpen}
                                onEdit={openEditEditor}
                                onStatusChange={(item, status) =>
                                  void changeTaskStatus(item, status)
                                }
                                onLifecycleSuccess={() =>
                                  setRequestRevision((current) => current + 1)
                                }
                                registerCard={registerCard}
                                task={task}
                                today={today}
                                updating={updatingTaskId === task.id}
                              />
                          )} />
                      )}
                    </section>
                  );
                })}
              </div>
            </div>
          </>
        ) : null}
      </section>
    </div>
  );
}
