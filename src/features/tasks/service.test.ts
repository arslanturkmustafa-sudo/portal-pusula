// @vitest-environment node

import type { Pool } from "mysql2/promise";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({
  appendAuditEvent: vi.fn(),
  findActiveCustomerProjectForUpdate: vi.fn(),
  findCustomerForUpdate: vi.fn(),
  findProjectForUpdate: vi.fn(),
  findTaskGeneratedFromTaskId: vi.fn(),
  findTaskRecordById: vi.fn(),
  findTaskStateForUpdate: vi.fn(),
  findTaskVisitLinkForUpdate: vi.fn(),
  findUserAccountById: vi.fn(),
  insertTaskRecord: vi.fn(),
  listTaskRecords: vi.fn(),
  replaceTaskProjectRecord: vi.fn(),
  updateTaskRecord: vi.fn(),
}));

vi.mock("@/features/account/repository", () => ({
  findUserAccountById: mocks.findUserAccountById,
}));
vi.mock("@/features/customers/repository", () => ({
  findActiveCustomerProjectForUpdate: mocks.findActiveCustomerProjectForUpdate,
  findCustomerForUpdate: mocks.findCustomerForUpdate,
}));
vi.mock("@/features/projects/repository", () => ({
  findProjectForUpdate: mocks.findProjectForUpdate,
}));
vi.mock("@/features/tasks/repository", () => ({
  findTaskGeneratedFromTaskId: mocks.findTaskGeneratedFromTaskId,
  findTaskRecordById: mocks.findTaskRecordById,
  findTaskStateForUpdate: mocks.findTaskStateForUpdate,
  insertTaskRecord: mocks.insertTaskRecord,
  listTaskRecords: mocks.listTaskRecords,
  replaceTaskProjectRecord: mocks.replaceTaskProjectRecord,
  updateTaskRecord: mocks.updateTaskRecord,
}));
vi.mock("@/features/tasks/visit-repository", () => ({
  findTaskVisitLinkForUpdate: mocks.findTaskVisitLinkForUpdate,
}));
vi.mock("@/platform/audit/repository", () => ({
  appendAuditEvent: mocks.appendAuditEvent,
}));
vi.mock("@/platform/jobs/mysql-transaction", () => ({
  withUtcTransaction: vi.fn(
    async (_pool: unknown, operation: (connection: object) => unknown) =>
      operation({}),
  ),
}));

import {
  createTask,
  createTaskInTransaction,
  TaskAssigneeNotFoundError,
  TaskCustomerProjectMismatchError,
  TaskVisitLinkedFieldsLockedError,
  TaskVersionConflictError,
  updateTask,
} from "@/features/tasks/service";

const accountId = "10000000-0000-4000-8000-000000000001";
const customerId = "20000000-0000-4000-8000-000000000001";
const taskId = "30000000-0000-4000-8000-000000000001";
const now = new Date("2026-09-02T10:00:00.000Z");
const nowSql = "2026-09-02 10:00:00.000000";
const context = {
  actorId: accountId,
  correlationId: "task-service-test",
  now,
};
const before = {
  archiveReason: null,
  archivedAtUtc: null,
  archivedByUserAccountId: null,
  assigneeUserAccountId: accountId,
  completedAtUtc: null,
  createdAtUtc: "2026-09-02 09:00:00.000000",
  customerId,
  description: null,
  dueOn: "2026-09-05",
  id: taskId,
  priority: "normal" as const,
  projectId: null,
  recurrenceAnchorDay: null,
  recurrenceEndsOn: null,
  recurrenceFrequency: null,
  recurrenceGeneratedFromTaskId: null,
  recurrenceSeriesId: null,
  status: "todo" as const,
  title: "Süreç haritasını tamamla",
  updatedAtUtc: "2026-09-02 09:00:00.000000",
  version: 4,
};
const projection = {
  ...before,
  assigneeEmail: "yonetici@example.com",
  customerCode: "ONCU",
  customerName: "Öncü Üretim",
};

describe("task service", () => {
  it("creates an external assignment without defaulting to the actor", async () => {
    await createTask({} as Pool, { title: "Görev", assigneeName: "Ayşe Yılmaz" }, context);
    expect(mocks.insertTaskRecord).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ assigneeName: "Ayşe Yılmaz", assigneeUserAccountId: null }));
  });

  it("switches between user, external name and unassigned, preserving names on unrelated edits", async () => {
    await updateTask({} as Pool, taskId, { version: 4, assigneeName: "Ayşe Yılmaz" }, context);
    expect(mocks.updateTaskRecord).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ assigneeName: "Ayşe Yılmaz", assigneeUserAccountId: null }), 4);
    mocks.findTaskStateForUpdate.mockResolvedValue({ ...before, assigneeName: "Ayşe Yılmaz", assigneeUserAccountId: null });
    await updateTask({} as Pool, taskId, { version: 4, title: "Yeni başlık" }, context);
    expect(mocks.updateTaskRecord).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ assigneeName: "Ayşe Yılmaz", assigneeUserAccountId: null }), 4);
    await updateTask({} as Pool, taskId, { version: 4, assigneeUserAccountId: accountId }, context);
    expect(mocks.updateTaskRecord).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ assigneeName: null, assigneeUserAccountId: accountId }), 4);
    await updateTask({} as Pool, taskId, { version: 4, assigneeName: null, assigneeUserAccountId: null }, context);
    expect(mocks.updateTaskRecord).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ assigneeName: null, assigneeUserAccountId: null }), 4);
  });
  it("blocks access to an unassigned project before any update", async () => {
    mocks.findTaskStateForUpdate.mockResolvedValueOnce({ ...before, projectId: "40000000-0000-4000-8000-000000000002" });
    await expect(updateTask({} as Pool, taskId, { version: 4, title: "Changed" }, { ...context, projectIds: ["40000000-0000-4000-8000-000000000001"] })).rejects.toThrow("Project access denied");
    expect(mocks.updateTaskRecord).not.toHaveBeenCalled();
  });

  it("blocks moving a permitted task outside its project scope", async () => {
    const projectId = "40000000-0000-4000-8000-000000000001";
    mocks.findTaskStateForUpdate.mockResolvedValueOnce({ ...before, projectId });
    await expect(updateTask({} as Pool, taskId, { version: 4, projectId: null }, { ...context, projectIds: [projectId] })).rejects.toThrow("Project access denied");
    expect(mocks.replaceTaskProjectRecord).not.toHaveBeenCalled();
  });

  it("allows a task update inside its assigned project", async () => {
    const projectId = "40000000-0000-4000-8000-000000000001";
    mocks.findTaskStateForUpdate.mockResolvedValueOnce({ ...before, projectId });
    await updateTask({} as Pool, taskId, { version: 4, title: "Permitted change" }, { ...context, projectIds: [projectId] });
    expect(mocks.updateTaskRecord).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ title: "Permitted change", projectId }), 4);
  });

  it("blocks projectless task creation for a project-limited user", async () => {
    await expect(createTask({} as Pool, { title: "No project" }, { ...context, projectIds: [] })).rejects.toThrow("Project access denied");
    expect(mocks.insertTaskRecord).not.toHaveBeenCalled();
  });
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findCustomerForUpdate.mockResolvedValue({
      archivedAtUtc: null,
      id: customerId,
    });
    mocks.findActiveCustomerProjectForUpdate.mockResolvedValue({
      customerId,
      projectId: "40000000-0000-4000-8000-000000000001",
      status: "active",
    });
    mocks.findUserAccountById.mockResolvedValue({
      id: accountId,
      status: "active",
    });
    mocks.findProjectForUpdate.mockResolvedValue({
      archivedAtUtc: null,
      id: "project-id",
    });
    mocks.findTaskRecordById.mockResolvedValue(projection);
    mocks.findTaskGeneratedFromTaskId.mockResolvedValue(null);
    mocks.findTaskStateForUpdate.mockResolvedValue(before);
    mocks.findTaskVisitLinkForUpdate.mockResolvedValue(null);
    mocks.updateTaskRecord.mockResolvedValue(true);
  });

  it("assigns a new task to the authenticated account and audits it", async () => {
    await createTask(
      {} as Pool,
      {
        customerId,
        description: null,
        dueOn: "2026-09-05",
        priority: "high",
        status: "backlog",
        title: "Süreç haritasını tamamla",
      },
      context,
    );

    expect(mocks.insertTaskRecord).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        assigneeUserAccountId: accountId,
        completedAtUtc: null,
        customerId,
        version: 1,
      }),
    );
    expect(mocks.replaceTaskProjectRecord).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(String),
      null,
      nowSql,
    );
    expect(mocks.appendAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "task.created",
        actorId: accountId,
        entityType: "work_task",
      }),
    );
  });

  it("keeps the default assignee empty for a legacy or development principal", async () => {
    await createTask(
      {} as Pool,
      {
        customerId: null,
        description: null,
        dueOn: null,
        priority: "normal",
        status: "backlog",
        title: "Bağımsız görev",
      },
      { correlationId: "legacy-task", now },
    );

    expect(mocks.insertTaskRecord).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ assigneeUserAccountId: null }),
    );
    expect(mocks.findUserAccountById).not.toHaveBeenCalled();
  });

  it("supports composing task creation inside an existing transaction", async () => {
    const connection = { transaction: "visit-completion" };

    await createTaskInTransaction(
      connection as never,
      {
        customerId,
        description: null,
        dueOn: "2026-09-03",
        priority: "normal",
        projectId: null,
        status: "done",
        title: "Ziyaret çalışma maddesi",
      },
      context,
      taskId,
    );

    expect(mocks.insertTaskRecord).toHaveBeenCalledWith(
      connection,
      expect.objectContaining({
        completedAtUtc: nowSql,
        dueOn: "2026-09-03",
        id: taskId,
        status: "done",
      }),
    );
    expect(mocks.replaceTaskProjectRecord).toHaveBeenCalledWith(
      connection,
      expect.any(String),
      null,
      nowSql,
    );
  });

  it("anchors a new recurring task to its first due date and series identity", async () => {
    await createTaskInTransaction(
      {} as never,
      {
        customerId,
        description: null,
        dueOn: "2027-01-31",
        priority: "normal",
        projectId: null,
        recurrenceEndsOn: null,
        recurrenceFrequency: "monthly",
        status: "todo",
        title: "Aylık kontrol",
      },
      context,
      taskId,
    );

    expect(mocks.insertTaskRecord).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        recurrenceAnchorDay: 31,
        recurrenceFrequency: "monthly",
        recurrenceGeneratedFromTaskId: null,
        recurrenceSeriesId: taskId,
      }),
    );
  });

  it("sets completion time and increments the optimistic version", async () => {
    await updateTask(
      {} as Pool,
      taskId,
      { status: "done", version: 4 },
      context,
    );

    expect(mocks.updateTaskRecord).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        completedAtUtc: nowSql,
        status: "done",
        version: 5,
      }),
      4,
    );
    expect(mocks.appendAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "task.updated",
        beforeSummary: expect.objectContaining({ version: 4 }),
        afterSummary: expect.objectContaining({ status: "done", version: 5 }),
      }),
    );
  });

  it("generates the next monthly occurrence once and preserves the anchor day", async () => {
    const recurring = {
      ...before,
      dueOn: "2027-01-31",
      recurrenceAnchorDay: 31,
      recurrenceEndsOn: "2027-03-31",
      recurrenceFrequency: "monthly" as const,
      recurrenceSeriesId: taskId,
    };
    mocks.findTaskStateForUpdate.mockResolvedValue(recurring);

    await updateTask(
      {} as Pool,
      taskId,
      { status: "done", version: 4 },
      context,
    );

    expect(mocks.findTaskGeneratedFromTaskId).toHaveBeenCalledWith(
      expect.anything(),
      taskId,
    );
    expect(mocks.insertTaskRecord).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        assigneeUserAccountId: accountId,
        customerId,
        dueOn: "2027-02-28",
        recurrenceAnchorDay: 31,
        recurrenceEndsOn: "2027-03-31",
        recurrenceFrequency: "monthly",
        recurrenceGeneratedFromTaskId: taskId,
        recurrenceSeriesId: taskId,
        status: "todo",
        title: before.title,
      }),
    );
    expect(mocks.appendAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: "task.recurrence_generated" }),
    );
  });

  it("does not generate a duplicate occurrence for the same completed task", async () => {
    mocks.findTaskStateForUpdate.mockResolvedValue({
      ...before,
      recurrenceAnchorDay: 5,
      recurrenceFrequency: "weekly",
      recurrenceSeriesId: taskId,
    });
    mocks.findTaskGeneratedFromTaskId.mockResolvedValue(
      "30000000-0000-4000-8000-000000000002",
    );

    await updateTask(
      {} as Pool,
      taskId,
      { status: "done", version: 4 },
      context,
    );

    expect(mocks.insertTaskRecord).not.toHaveBeenCalled();
  });

  it("stops recurrence when the next due date exceeds the configured end", async () => {
    mocks.findTaskStateForUpdate.mockResolvedValue({
      ...before,
      dueOn: "2026-09-05",
      recurrenceAnchorDay: 5,
      recurrenceEndsOn: "2026-09-05",
      recurrenceFrequency: "daily",
      recurrenceSeriesId: taskId,
    });

    await updateTask(
      {} as Pool,
      taskId,
      { status: "done", version: 4 },
      context,
    );

    expect(mocks.insertTaskRecord).not.toHaveBeenCalled();
  });

  it("keeps safe fields editable when the task is linked to a visit", async () => {
    mocks.findTaskVisitLinkForUpdate.mockResolvedValue({
      taskId,
      visitId: "40000000-0000-4000-8000-000000000001",
    });

    await updateTask(
      {} as Pool,
      taskId,
      {
        customerId,
        description: "Güncellenen açıklama",
        dueOn: before.dueOn,
        priority: "high",
        projectId: null,
        status: before.status,
        title: "Güncellenen başlık",
        version: 4,
      },
      context,
    );

    const transactionConnection = mocks.findTaskStateForUpdate.mock.calls[0]?.[0];
    expect(mocks.findTaskVisitLinkForUpdate).toHaveBeenCalledWith(
      transactionConnection,
      taskId,
    );
    expect(
      mocks.findTaskStateForUpdate.mock.invocationCallOrder[0],
    ).toBeLessThan(mocks.findTaskVisitLinkForUpdate.mock.invocationCallOrder[0]!);
    expect(mocks.updateTaskRecord).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        customerId,
        description: "Güncellenen açıklama",
        dueOn: before.dueOn,
        priority: "high",
        projectId: null,
        status: before.status,
        title: "Güncellenen başlık",
      }),
      4,
    );
    expect(mocks.findCustomerForUpdate).not.toHaveBeenCalled();
    expect(mocks.replaceTaskProjectRecord).not.toHaveBeenCalled();
  });

  it.each([
    ["customerId", null],
    ["projectId", "40000000-0000-4000-8000-000000000001"],
    ["dueOn", "2026-09-06"],
    ["status", "done"],
    ["recurrenceFrequency", "weekly"],
    ["recurrenceEndsOn", "2026-10-01"],
  ] as const)(
    "rejects a linked task %s change before mutation or audit",
    async (field, value) => {
      mocks.findTaskVisitLinkForUpdate.mockResolvedValue({
        taskId,
        visitId: "40000000-0000-4000-8000-000000000001",
      });

      await expect(
        updateTask(
          {} as Pool,
          taskId,
          { [field]: value, version: 4 },
          context,
        ),
      ).rejects.toBeInstanceOf(TaskVisitLinkedFieldsLockedError);
      expect(mocks.updateTaskRecord).not.toHaveBeenCalled();
      expect(mocks.replaceTaskProjectRecord).not.toHaveBeenCalled();
      expect(mocks.appendAuditEvent).not.toHaveBeenCalled();
    },
  );

  it("clears completion time when a completed task is reopened", async () => {
    mocks.findTaskStateForUpdate.mockResolvedValue({
      ...before,
      completedAtUtc: "2026-09-02 09:30:00.000000",
      status: "done",
    });

    await updateTask(
      {} as Pool,
      taskId,
      { status: "in_progress", version: 4 },
      context,
    );

    expect(mocks.updateTaskRecord).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ completedAtUtc: null, status: "in_progress" }),
      4,
    );
  });

  it("refuses to reopen a customer task after its project link became inactive", async () => {
    mocks.findTaskStateForUpdate.mockResolvedValue({
      ...before,
      completedAtUtc: "2026-09-02 09:30:00.000000",
      projectId: "40000000-0000-4000-8000-000000000001",
      status: "done",
    });
    mocks.findActiveCustomerProjectForUpdate.mockResolvedValue(null);

    await expect(
      updateTask(
        {} as Pool,
        taskId,
        { status: "in_progress", version: 4 },
        context,
      ),
    ).rejects.toBeInstanceOf(TaskCustomerProjectMismatchError);
    expect(mocks.updateTaskRecord).not.toHaveBeenCalled();
  });

  it("rejects a stale version before writing or auditing", async () => {
    await expect(
      updateTask(
        {} as Pool,
        taskId,
        { priority: "urgent", version: 3 },
        context,
      ),
    ).rejects.toBeInstanceOf(TaskVersionConflictError);
    expect(mocks.updateTaskRecord).not.toHaveBeenCalled();
    expect(mocks.appendAuditEvent).not.toHaveBeenCalled();
  });

  it("rejects an inactive explicit assignee", async () => {
    mocks.findUserAccountById.mockResolvedValue({
      id: accountId,
      status: "disabled",
    });

    await expect(
      createTask(
        {} as Pool,
        {
          assigneeUserAccountId: accountId,
          customerId: null,
          description: null,
          dueOn: null,
          priority: "normal",
          status: "todo",
          title: "Atanacak görev",
        },
        context,
      ),
    ).rejects.toBeInstanceOf(TaskAssigneeNotFoundError);
    expect(mocks.insertTaskRecord).not.toHaveBeenCalled();
    expect(mocks.appendAuditEvent).not.toHaveBeenCalled();
  });

  it("rejects a customer and project combination outside the active portfolio", async () => {
    const projectId = "40000000-0000-4000-8000-000000000001";
    mocks.findActiveCustomerProjectForUpdate.mockResolvedValue(null);

    await expect(
      createTask(
        {} as Pool,
        {
          customerId,
          description: null,
          dueOn: null,
          priority: "normal",
          projectId,
          status: "todo",
          title: "Müşteri proje görevi",
        },
        context,
      ),
    ).rejects.toBeInstanceOf(TaskCustomerProjectMismatchError);
    expect(mocks.findActiveCustomerProjectForUpdate).toHaveBeenCalledWith(
      expect.anything(),
      customerId,
      projectId,
    );
    expect(mocks.insertTaskRecord).not.toHaveBeenCalled();
  });
});
