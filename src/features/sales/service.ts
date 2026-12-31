import "server-only";
import { randomUUID } from "node:crypto";
import type { Pool, PoolConnection } from "mysql2/promise";
import { PermissionDeniedError, type PermissionPrincipal } from "@/platform/auth/permissions";
import { requireProjectAccess, projectScope } from "@/platform/auth/project-access";
import { requireCustomerAccess, customerScope } from "@/platform/auth/customer-access";
import { withUtcTransaction, withUtcConsistentRead } from "@/platform/jobs/mysql-transaction";
import { toUtcDateTime6 } from "@/platform/jobs/time";
import { appendAuditEvent } from "@/platform/audit/repository";
import { findCustomerForUpdate, insertCustomerRecord, insertCustomerProjectLink, findActiveCustomerProjectForUpdate } from "@/features/customers/repository";
import { findProjectForUpdate } from "@/features/projects/repository";
import { createTaskInTransaction, updateTaskInTransaction } from "@/features/tasks/service";
import { findTaskStateForUpdate } from "@/features/tasks/repository";
import { findTaskVisitLinkForUpdate } from "@/features/tasks/visit-repository";
import { canReadSales, salesCapabilities } from "./access";
import { salesRows, salesExecute, parseSalesJson, readSalesRecords } from "./repository";
import { salesMutationSchema, missingOfferFields, type SalesMutation } from "./validation";
import type { FirmProfile, OfferSnapshot, SalesContact, SalesOpportunity, SalesTemplate, SalesOffer } from "./model";

export class SalesError extends Error {
  constructor(public code: "not_found" | "version_conflict" | "archived" | "project_unavailable" | "duplicate_firm" | "number_conflict" | "reference_mismatch" | "incomplete_offer" | "invalid_transition" | "task_changed") { super(code); this.name = "SalesError"; }
}
export type SalesContext = { principal: PermissionPrincipal; actorId?: string; correlationId: string; now?: Date };
const time = (s: string | null) => s ? toUtcDateTime6(new Date(s)) : null;
const conflict = (actual: number, expected: number) => { if (actual !== expected) throw new SalesError("version_conflict"); };

export function listSales(pool: Pool, principal: PermissionPrincipal) {
  if (!canReadSales(principal)) throw new PermissionDeniedError();
  return withUtcConsistentRead(pool, (connection) => readSalesRecords(connection, principal));
}

async function requireFirm(connection: PoolConnection, customerId: string, context: SalesContext) {
  requireCustomerAccess(customerScope(context.principal), customerId);
  const firm = await findCustomerForUpdate(connection, customerId);
  if (!firm) throw new SalesError("not_found");
  if (firm.archivedAtUtc) throw new SalesError("archived");
  return firm;
}
async function requireBinding(connection: PoolConnection, customerId: string, projectId: string, context: SalesContext) {
  requireProjectAccess(projectScope(context.principal), projectId);
  const project = await findProjectForUpdate(connection, projectId);
  if (!project || project.archivedAtUtc || !["planned", "active", "on_hold"].includes(project.status)) throw new SalesError("project_unavailable");
  if (!await findActiveCustomerProjectForUpdate(connection, customerId, projectId)) throw new SalesError("reference_mismatch");
}
async function audit(connection: PoolConnection, context: SalesContext, entityType: string, id: string, action: string, summary: object = {}) {
  await appendAuditEvent(connection, { action, actorId: context.actorId, actorType: "user", entityType, entityId: id,
    afterSummary: summary, correlationId: context.correlationId, occurredAtUtc: toUtcDateTime6(context.now ?? new Date()) });
}
async function saveProfile(connection: PoolConnection, customerId: string, input: Extract<SalesMutation, { action: "firm" | "profile" }>, context: SalesContext, now: string) {
  const [before] = await salesRows<{ version: number }>(connection, "SELECT version FROM sales_firm_profile WHERE customer_id = ? FOR UPDATE", [customerId]);
  conflict(before?.version ?? 0, input.version);
  const p = input.profile;
  const values = [p.relationship, p.website, p.source, p.rationale, p.sector, JSON.stringify(p.activities), JSON.stringify(p.tags)];
  if (before) await salesExecute(connection, `UPDATE sales_firm_profile SET relationship = ?, website = ?, source = ?, rationale = ?, sector = ?, activities = ?, tags = ?, version = version + 1, updated_at_utc = ? WHERE customer_id = ? AND version = ?`, [...values, now, customerId, input.version]);
  else await salesExecute(connection, `INSERT INTO sales_firm_profile (relationship, website, source, rationale, sector, activities, tags, customer_id, created_at_utc, updated_at_utc) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [...values, customerId, now, now]);
  for (const [kind, labels] of [["sector", [p.sector]], ["activity", p.activities], ["tag", p.tags]] as const) {
    for (const label of labels.filter(Boolean)) await connection.execute(`INSERT INTO sales_taxonomy (id, kind, label, created_at_utc) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE label = label`, [randomUUID(), kind, label, now]);
  }
  await audit(connection, context, "customer", customerId, "sales.profile_saved", { relationship: p.relationship, version: input.version + 1 });
}
async function getContact(connection: PoolConnection, id: string, customerId: string) {
  const [contact] = await salesRows<SalesContact>(connection, `SELECT id, customer_id AS customerId, name, role, email, phone, source, evidence, active, version FROM sales_contact WHERE id = ? AND customer_id = ? FOR UPDATE`, [id, customerId]);
  if (!contact) throw new SalesError("reference_mismatch");
  return contact;
}
async function getOpportunity(connection: PoolConnection, id: string, customerId: string, context: SalesContext) {
  const [opportunity] = await salesRows<SalesOpportunity>(connection, `SELECT id, customer_id AS customerId, project_id AS projectId, title, stage, note, task_id AS taskId, version FROM sales_opportunity WHERE id = ? AND customer_id = ? FOR UPDATE`, [id, customerId]);
  if (!opportunity) throw new SalesError("reference_mismatch");
  await requireBinding(connection, customerId, opportunity.projectId, context);
  return opportunity;
}
async function getOffer(connection: PoolConnection, id: string, customerId: string, context: SalesContext) {
  const [offer] = await salesRows<SalesOffer>(connection, `SELECT id, customer_id AS customerId, project_id AS projectId, opportunity_id AS opportunityId, offer_number AS offerNumber, current_revision AS currentRevision, status, version FROM sales_offer WHERE id = ? AND customer_id = ? FOR UPDATE`, [id, customerId]);
  if (!offer) throw new SalesError("not_found");
  await requireBinding(connection, customerId, offer.projectId, context);
  return offer;
}

async function mutate(connection: PoolConnection, input: SalesMutation, context: SalesContext, now: string): Promise<{ id: string }> {
  if (input.action === "template") {
    const id = input.id ?? randomUUID();
    if (input.id) {
      const [before] = await salesRows<SalesTemplate>(connection, "SELECT id, version FROM sales_template WHERE id = ? FOR UPDATE", [id]);
      if (!before) throw new SalesError("not_found"); conflict(before.version, input.version);
      await salesExecute(connection, "UPDATE sales_template SET name = ?, content = ?, version = version + 1, updated_at_utc = ? WHERE id = ? AND version = ?", [input.name, JSON.stringify(input.content), now, id, input.version]);
    } else {
      conflict(0, input.version);
      await salesExecute(connection, "INSERT INTO sales_template (id, name, content, created_at_utc, updated_at_utc) VALUES (?, ?, ?, ?, ?)", [id, input.name, JSON.stringify(input.content), now, now]);
    }
    await audit(connection, context, "sales_template", id, "sales.template_saved", { version: input.version + 1 });
    return { id };
  }
  if (input.action === "firm") {
    let customerId = input.customerId;
    if (!customerId) {
      const duplicates = await salesRows<{ id: string }>(connection, "SELECT id FROM customer WHERE display_name = ? OR short_code = ? LIMIT 1", [input.displayName, input.shortCode]);
      if (duplicates.length) throw new SalesError("duplicate_firm");
      conflict(0, input.version);
      const projects = [];
      for (const projectId of [...input.projectIds].sort()) {
        requireProjectAccess(projectScope(context.principal), projectId);
        const p = await findProjectForUpdate(connection, projectId);
        if (!p || p.archivedAtUtc || !["planned", "active", "on_hold"].includes(p.status)) throw new SalesError("project_unavailable");
        projects.push(p);
      }
      customerId = randomUUID();
      await insertCustomerRecord(connection, { id: customerId, displayName: input.displayName, shortCode: input.shortCode, status: "active", email: null,
        phone: null, contactNote: null, projects: [], overview: { nextVisitOn: null }, version: 1, archiveReason: null,
        archivedAtUtc: null, archivedByUserAccountId: null, createdAtUtc: now, updatedAtUtc: now });
      for (const p of projects) await insertCustomerProjectLink(connection, { customerId, projectId: p.id, status: "active", version: 1, createdAtUtc: now, updatedAtUtc: now });
      await audit(connection, context, "customer", customerId, "customer.created", { displayName: input.displayName, shortCode: input.shortCode, projectIds: input.projectIds });
    } else {
      await requireFirm(connection, customerId, context);
      // Existing firm identity and project bindings are managed in the customer module.
      for (const projectId of input.projectIds) await requireBinding(connection, customerId, projectId, context);
    }
    await saveProfile(connection, customerId, input, context, now);
    return { id: customerId };
  }
  const firm = await requireFirm(connection, input.customerId, context);
  if (input.action === "profile") {
    await saveProfile(connection, input.customerId, input, context, now); return { id: input.customerId };
  }
  if (input.action === "contact") {
    const id = input.id ?? randomUUID(); const c = input.contact;
    if (input.id) {
      const before = await getContact(connection, id, input.customerId); conflict(before.version, input.version);
      await salesExecute(connection, `UPDATE sales_contact SET name = ?, role = ?, email = ?, phone = ?, source = ?, evidence = ?, active = ?, version = version + 1, updated_at_utc = ? WHERE id = ? AND customer_id = ? AND version = ?`, [c.name, c.role, c.email, c.phone, c.source, c.evidence, c.active ? 1 : 0, now, id, input.customerId, input.version]);
    } else { conflict(0, input.version); await salesExecute(connection, `INSERT INTO sales_contact (id, customer_id, name, role, email, phone, source, evidence, active, created_at_utc, updated_at_utc) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [id, input.customerId, c.name, c.role, c.email, c.phone, c.source, c.evidence, c.active ? 1 : 0, now, now]); }
    await audit(connection, context, "customer", input.customerId, "sales.contact_saved", { contactId: id, version: input.version + 1 });
    return { id };
  }
  if (input.action === "opportunity") {
    await requireBinding(connection, input.customerId, input.projectId, context);
    const id = input.id ?? randomUUID();
    if (input.id) {
      const before = await getOpportunity(connection, id, input.customerId, context); conflict(before.version, input.version);
      if (before.projectId !== input.projectId) throw new SalesError("reference_mismatch");
      await salesExecute(connection, "UPDATE sales_opportunity SET title = ?, stage = ?, note = ?, version = version + 1, updated_at_utc = ? WHERE id = ? AND version = ?", [input.title, input.stage, input.note, now, id, input.version]);
    } else { conflict(0, input.version); await salesExecute(connection, "INSERT INTO sales_opportunity (id, customer_id, project_id, title, stage, note, created_at_utc, updated_at_utc) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [id, input.customerId, input.projectId, input.title, input.stage, input.note, now, now]); }
    if (input.stage === "won") {
      // The same customer identity is retained; no contract, receivable or collection is generated.
      const [profile] = await salesRows<FirmProfile>(connection, "SELECT customer_id AS customerId, relationship, version FROM sales_firm_profile WHERE customer_id = ? FOR UPDATE", [input.customerId]);
      if (profile && profile.relationship !== "customer") {
        await salesExecute(connection, "UPDATE sales_firm_profile SET relationship = 'customer', version = version + 1, updated_at_utc = ? WHERE customer_id = ?", [now, input.customerId]);
        await audit(connection, context, "customer", input.customerId, "sales.customer_converted", { opportunityId: id, version: profile.version + 1 });
      }
    }
    await audit(connection, context, "customer", input.customerId, "sales.opportunity_saved", { opportunityId: id, projectId: input.projectId, stage: input.stage, version: input.version + 1 });
    return { id };
  }
  if (input.action === "interaction") {
    await requireBinding(connection, input.customerId, input.projectId, context);
    if (input.opportunityId && (await getOpportunity(connection, input.opportunityId, input.customerId, context)).projectId !== input.projectId) throw new SalesError("reference_mismatch");
    const contact = input.contactId ? await getContact(connection, input.contactId, input.customerId) : null;
    let address = input.address || (input.channel === "email" ? contact?.email : contact?.phone) || "";
    let contactName = input.contactName || contact?.name || "";
    if (input.parentId) {
      const [parent] = await salesRows<{ customerId: string; projectId: string; opportunityId: string | null; contactId: string | null; address: string; contactName: string; channel: string }>(connection,
        "SELECT customer_id AS customerId, project_id AS projectId, opportunity_id AS opportunityId, contact_id AS contactId, address, contact_name AS contactName, channel FROM sales_interaction WHERE id = ?", [input.parentId]);
      if (!parent || parent.customerId !== input.customerId || parent.projectId !== input.projectId || parent.opportunityId !== input.opportunityId || parent.contactId !== input.contactId || parent.channel !== input.channel) throw new SalesError("reference_mismatch");
      address = parent.address; contactName = parent.contactName;
    }
    const id = randomUUID();
    await salesExecute(connection, `INSERT INTO sales_interaction (id, customer_id, project_id, opportunity_id, contact_id, parent_id, channel, direction, occurred_at_utc, created_at_utc, address, contact_name, subject, summary, document_ref, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, input.customerId, input.projectId, input.opportunityId, input.contactId, input.parentId, input.channel, input.direction, time(input.occurredAtUtc), now, address, contactName, input.subject, input.summary, input.documentRef, input.status]);
    await audit(connection, context, "customer", input.customerId, "sales.interaction_recorded", { interactionId: id, projectId: input.projectId, parentId: input.parentId, status: input.status });
    return { id };
  }
  if (input.action === "followup") {
    const canAssign = salesCapabilities(context.principal).canAssign;
    if (!canAssign && input.assigneeName) throw new PermissionDeniedError();
    const o = await getOpportunity(connection, input.opportunityId, input.customerId, context); conflict(o.version, input.version);
    let taskId = o.taskId;
    const task = taskId ? await findTaskStateForUpdate(connection, taskId) : null;
    if (task && !task.archivedAtUtc && !["done", "cancelled"].includes(task.status)) {
      if (task.version !== input.taskVersion || task.customerId !== input.customerId || task.projectId !== o.projectId || task.recurrenceFrequency || await findTaskVisitLinkForUpdate(connection, task.id)) throw new SalesError("task_changed");
      const [account] = task.assigneeUserAccountId ? await salesRows<{ displayName: string }>(connection, "SELECT display_name AS displayName FROM user_account WHERE id = ?", [task.assigneeUserAccountId]) : [];
      const preserveAssignee = !canAssign || (account && account.displayName === input.assigneeName);
      await updateTaskInTransaction(connection, task.id, { title: input.title, dueOn: input.dueOn, version: task.version,
        ...(preserveAssignee ? {} : { assigneeName: input.assigneeName || null }) },
        { ...context, projectIds: projectScope(context.principal), customerIds: customerScope(context.principal) });
    } else {
      const newTask = await createTaskInTransaction(connection, { customerId: input.customerId, projectId: o.projectId, title: input.title,
        description: `Satış fırsatı: ${o.title}`, status: "todo", priority: "normal", dueOn: input.dueOn, assigneeName: input.assigneeName || null,
        recurrenceFrequency: null, recurrenceEndsOn: null }, { ...context, projectIds: projectScope(context.principal), customerIds: customerScope(context.principal) });
      taskId = newTask.id;
    }
    await salesExecute(connection, "UPDATE sales_opportunity SET task_id = ?, version = version + 1, updated_at_utc = ? WHERE id = ? AND version = ?", [taskId, now, o.id, o.version]);
    await audit(connection, context, "customer", input.customerId, "sales.followup_planned", { opportunityId: o.id, taskId });
    return { id: taskId! };
  }
  if (input.action === "offer") {
    const opportunity = await getOpportunity(connection, input.opportunityId, input.customerId, context);
    const existing = input.id ? await getOffer(connection, input.id, input.customerId, context) : null;
    conflict(existing?.version ?? 0, input.version);
    if (existing && (existing.opportunityId !== opportunity.id || existing.offerNumber !== input.offerNumber)) throw new SalesError("reference_mismatch");
    if (existing?.status === "accepted") throw new SalesError("invalid_transition");
    const contact = input.contactId ? await getContact(connection, input.contactId, input.customerId) : null;
    let template: SalesTemplate | null = null;
    if (input.templateId) {
      [template] = await salesRows<SalesTemplate>(connection, "SELECT id, name, version FROM sales_template WHERE id = ? FOR UPDATE", [input.templateId]);
      if (!template) throw new SalesError("reference_mismatch"); conflict(template.version, input.templateVersion ?? 0);
    }
    const id = existing?.id ?? randomUUID(); const revision = (existing?.currentRevision ?? 0) + 1;
    const snapshot: OfferSnapshot = { ...input.content, companyName: firm.displayName, customerCode: firm.shortCode, recipientPhone: contact?.phone ?? "", recipientName: contact?.name ?? "", recipientRole: contact?.role ?? "",
      recipientEmail: contact?.email ?? "", issuerName: input.issuerName, offerNumber: input.offerNumber, revision,
      templateName: template?.name ?? null, templateVersion: template?.version ?? null };
    if (existing) await salesExecute(connection, "UPDATE sales_offer SET status = 'draft', current_revision = ?, version = version + 1, updated_at_utc = ? WHERE id = ? AND version = ?", [revision, now, id, input.version]);
    else await salesExecute(connection, "INSERT INTO sales_offer (id, customer_id, project_id, opportunity_id, offer_number, created_at_utc, updated_at_utc) VALUES (?, ?, ?, ?, ?, ?, ?)", [id, input.customerId, opportunity.projectId, opportunity.id, input.offerNumber, now, now]);
    await salesExecute(connection, "INSERT INTO sales_offer_revision (id, offer_id, revision, snapshot, created_at_utc) VALUES (?, ?, ?, ?, ?)", [randomUUID(), id, revision, JSON.stringify(snapshot), now]);
    await salesExecute(connection, "INSERT INTO sales_offer_event (id, offer_id, revision, offer_version, status, occurred_at_utc, note, created_at_utc) VALUES (?, ?, ?, ?, 'draft', ?, '', ?)", [randomUUID(), id, revision, input.version + 1, now, now]);
    await audit(connection, context, "customer", input.customerId, "sales.offer_revision_created", { offerId: id, projectId: opportunity.projectId, revision, version: input.version + 1 });
    return { id };
  }
  const offer = await getOffer(connection, input.id, input.customerId, context); conflict(offer.version, input.version);
  const allowed: Record<string, string[]> = { draft: ["sent", "withdrawn"], sent: ["accepted", "rejected", "withdrawn"], accepted: [], rejected: ["withdrawn"], withdrawn: [] };
  if (!allowed[offer.status].includes(input.status)) throw new SalesError("invalid_transition");
  if (input.status === "sent") {
    const [revision] = await salesRows<{ snapshot: OfferSnapshot | string }>(connection, "SELECT snapshot FROM sales_offer_revision WHERE offer_id = ? AND revision = ?", [offer.id, offer.currentRevision]);
    const snapshot = parseSalesJson(revision.snapshot);
    if (missingOfferFields(snapshot).length || !snapshot.recipientName) throw new SalesError("incomplete_offer");
  }
  await salesExecute(connection, "UPDATE sales_offer SET status = ?, version = version + 1, updated_at_utc = ? WHERE id = ? AND version = ?", [input.status, now, input.id, input.version]);
  await salesExecute(connection, "INSERT INTO sales_offer_event (id, offer_id, revision, offer_version, status, occurred_at_utc, note, created_at_utc) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [randomUUID(), input.id, offer.currentRevision, input.version + 1, input.status, time(input.occurredAtUtc), input.note, now]);
  await audit(connection, context, "customer", input.customerId, "sales.offer_status_recorded", { offerId: input.id, revision: offer.currentRevision, status: input.status, version: input.version + 1 });
  return { id: input.id };
}

export async function mutateSales(pool: Pool, rawInput: unknown, context: SalesContext) {
  const input = salesMutationSchema.parse(rawInput);
  const caps = salesCapabilities(context.principal);
  if (!caps.canWrite || (["template", "offer", "offerStatus"].includes(input.action) && !caps.canWriteOffers)
    || (input.action === "followup" && !caps.canPlan)) throw new PermissionDeniedError();
  const now = toUtcDateTime6(context.now ?? new Date());
  try { return await withUtcTransaction(pool, (connection) => mutate(connection, input, context, now)); }
  catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ER_DUP_ENTRY") {
      throw new SalesError(input.action === "firm" ? "duplicate_firm" : "number_conflict");
    }
    throw error;
  }
}
