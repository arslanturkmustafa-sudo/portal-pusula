import "server-only";
import type { PoolConnection, RowDataPacket, ResultSetHeader } from "mysql2/promise";
import { hasPermission, type PermissionPrincipal } from "@/platform/auth/permissions";
import { projectScope, projectScopeSql } from "@/platform/auth/project-access";
import { customerScope } from "@/platform/auth/customer-access";
import { standardTaxonomy, type SalesData, type SalesFirm, type SalesContact, type SalesOpportunity, type SalesInteraction,
  type SalesOffer, type SalesOfferRevision, type SalesTemplate, type TaxonomyKind } from "./model";
import { salesCapabilities } from "./access";
import { presentImportedSalesData } from "./import-presentation";

type SalesSqlValue = string | number | boolean | null;
export async function salesRows<T>(connection: PoolConnection, sql: string, values: SalesSqlValue[] = []): Promise<T[]> {
  const [rows] = await connection.execute<RowDataPacket[]>(sql, values);
  return rows as T[];
}
export async function salesExecute(connection: PoolConnection, sql: string, values: SalesSqlValue[]): Promise<void> {
  const [result] = await connection.execute<ResultSetHeader>(sql, values);
  if (result.affectedRows !== 1) throw new Error("Sales write failed.");
}
export function salesScope(principal: PermissionPrincipal, firmColumn: string, projectColumn: string) {
  const firm = projectScopeSql(firmColumn, customerScope(principal));
  const project = projectScopeSql(projectColumn, projectScope(principal));
  return { sql: `${firm.sql} AND ${project.sql}`, values: [...firm.values, ...project.values] };
}
export function firmScope(principal: PermissionPrincipal, column = "c.id") {
  const scope = salesScope(principal, column, "scope_cp.project_id");
  return { sql: `EXISTS (SELECT 1 FROM customer_project scope_cp WHERE scope_cp.customer_id = ${column} AND scope_cp.status = 'active' AND ${scope.sql})`, values: scope.values };
}
export const dbTime = (column: string) => `DATE_FORMAT(${column}, '%Y-%m-%dT%H:%i:%s.%fZ')`;
export function parseSalesJson<T>(value: T | string): T { return typeof value === "string" ? JSON.parse(value) as T : value; }

export async function readSalesRecords(connection: PoolConnection, principal: PermissionPrincipal): Promise<SalesData> {
  const capabilities = salesCapabilities(principal);
  const canReadTasks = hasPermission(principal, "tasks.read");
  const fs = firmScope(principal);
  const restricted = projectScope(principal) !== null || customerScope(principal) !== null;
  const firms = await salesRows<SalesFirm>(connection, `SELECT c.id AS customerId, c.display_name AS displayName, c.short_code AS shortCode,
    (c.archived_at_utc IS NOT NULL) AS archived, COALESCE(f.relationship, 'customer') AS relationship,
    COALESCE(f.website, '') AS website, ${restricted ? "''" : "COALESCE(f.source, '')"} AS source,
    ${restricted ? "''" : "COALESCE(f.rationale, '')"} AS rationale, COALESCE(f.sector, '') AS sector,
    COALESCE(f.activities, '[]') AS activities, COALESCE(f.tags, '[]') AS tags, COALESCE(f.version, 0) AS version
    FROM customer c LEFT JOIN sales_firm_profile f ON f.customer_id = c.id WHERE ${fs.sql} ORDER BY c.display_name, c.id`, fs.values);
  const ps = salesScope(principal, "cp.customer_id", "cp.project_id");
  const links = await salesRows<{ customerId: string; id: string; displayName: string }>(connection,
    `SELECT cp.customer_id AS customerId, p.id, p.display_name AS displayName FROM customer_project cp JOIN project p ON p.id = cp.project_id
    WHERE cp.status = 'active' AND ${ps.sql}`, ps.values);
  const contacts = await salesRows<SalesContact>(connection, `SELECT ct.id, ct.customer_id AS customerId, ct.name, ct.role, ct.email, ct.phone,
    ct.source, ct.evidence, ct.active, ct.version FROM sales_contact ct JOIN customer c ON c.id = ct.customer_id WHERE ${fs.sql} ORDER BY ct.name, ct.id`, fs.values);
  const os = salesScope(principal, "o.customer_id", "o.project_id");
  const opportunities = await salesRows<SalesOpportunity>(connection, `SELECT o.id, o.customer_id AS customerId, o.project_id AS projectId,
    o.title, o.stage, o.note, ${canReadTasks ? "t.id" : "NULL"} AS taskId, o.version,
    ${canReadTasks ? "t.title" : "NULL"} AS nextAction, ${canReadTasks ? "DATE_FORMAT(t.due_on, '%Y-%m-%d')" : "NULL"} AS followUpOn,
    ${canReadTasks ? "COALESCE(u.display_name, t.assignee_name)" : "NULL"} AS assigneeName,
    ${canReadTasks ? "t.status" : "NULL"} AS taskStatus, ${canReadTasks ? "t.version" : "NULL"} AS taskVersion
    FROM sales_opportunity o JOIN customer c ON c.id = o.customer_id
    LEFT JOIN work_task t ON t.id = o.task_id AND t.customer_id = o.customer_id AND t.archived_at_utc IS NULL
      AND EXISTS (SELECT 1 FROM work_task_project tp WHERE tp.task_id = t.id AND tp.project_id = o.project_id)
    LEFT JOIN user_account u ON u.id = t.assignee_user_account_id WHERE ${fs.sql} AND ${os.sql} ORDER BY o.updated_at_utc DESC, o.id`, [...fs.values, ...os.values]);
  const ins = salesScope(principal, "i.customer_id", "i.project_id");
  const interactions = await salesRows<SalesInteraction>(connection, `SELECT i.id, i.customer_id AS customerId, i.project_id AS projectId,
    i.opportunity_id AS opportunityId, i.contact_id AS contactId, i.parent_id AS parentId, i.channel, i.direction,
    ${dbTime("i.occurred_at_utc")} AS occurredAtUtc, ${dbTime("i.created_at_utc")} AS recordedAtUtc,
    i.address, i.contact_name AS contactName, i.subject, i.summary, i.document_ref AS documentRef, i.status
    FROM sales_interaction i JOIN customer c ON c.id = i.customer_id WHERE ${fs.sql} AND ${ins.sql} ORDER BY i.record_order DESC`, [...fs.values, ...ins.values]);
  for (const firm of firms) {
    firm.archived = Boolean(firm.archived);
    firm.activities = parseSalesJson(firm.activities); firm.tags = parseSalesJson(firm.tags);
    firm.projects = links.filter((p) => p.customerId === firm.customerId).map(({ id, displayName }) => ({ id, displayName }));
    const history = interactions.filter((i) => i.customerId === firm.customerId);
    const actual = history.filter((i) => i.direction !== "note" && i.occurredAtUtc && i.status !== "not_sent" && i.status !== "address_missing");
    firm.lastContactAtUtc = actual.map((i) => i.occurredAtUtc!).sort().at(-1) ?? null;
    firm.communicationStatus = history[0]?.status ?? null;
    firm.contactName = history[0]?.contactName || contacts.find((c) => c.customerId === firm.customerId && c.active)?.name || null;
  }
  contacts.forEach((c) => { c.active = Boolean(c.active); });
  let offers: SalesOffer[] = []; let templates: SalesTemplate[] = [];
  if (capabilities.canReadOffers) {
    offers = await salesRows<SalesOffer>(connection, `SELECT o.id, o.customer_id AS customerId, o.project_id AS projectId, o.opportunity_id AS opportunityId,
      o.offer_number AS offerNumber, o.status, o.current_revision AS currentRevision, o.version
      FROM sales_offer o JOIN customer c ON c.id = o.customer_id WHERE ${fs.sql} AND ${os.sql} ORDER BY o.updated_at_utc DESC, o.id`, [...fs.values, ...os.values]);
    const revisions = await salesRows<SalesOfferRevision>(connection, `SELECT r.id, r.offer_id AS offerId, r.revision, r.snapshot, ${dbTime("r.created_at_utc")} AS createdAtUtc
      FROM sales_offer_revision r JOIN sales_offer o ON o.id = r.offer_id JOIN customer c ON c.id = o.customer_id WHERE ${fs.sql} AND ${os.sql}`, [...fs.values, ...os.values]);
    const events = await salesRows<SalesOffer["events"][number] & { offerId: string }>(connection, `SELECT e.id, e.offer_id AS offerId, e.revision, e.status,
      ${dbTime("e.occurred_at_utc")} AS occurredAtUtc, ${dbTime("e.created_at_utc")} AS recordedAtUtc, e.note FROM sales_offer_event e
      JOIN sales_offer o ON o.id = e.offer_id JOIN customer c ON c.id = o.customer_id WHERE ${fs.sql} AND ${os.sql} ORDER BY e.offer_version DESC`, [...fs.values, ...os.values]);
    for (const offer of offers) { offer.revisions = revisions.filter((r) => r.offerId === offer.id).map((r) => ({ ...r, snapshot: parseSalesJson(r.snapshot) })).sort((a, b) => b.revision - a.revision);
      offer.events = events.filter((e) => e.offerId === offer.id); }
    templates = await salesRows<SalesTemplate>(connection, "SELECT id, name, content, version FROM sales_template ORDER BY name, id");
    templates.forEach((t) => { t.content = parseSalesJson(t.content); });
  }
  const projectsScope = projectScopeSql("p.id", projectScope(principal));
  const projects = await salesRows<{ id: string; displayName: string }>(connection,
    `SELECT p.id, p.display_name AS displayName FROM project p WHERE p.archived_at_utc IS NULL AND p.status IN ('planned', 'active', 'on_hold') AND ${projectsScope.sql}
    ${customerScope(principal) !== null ? `AND EXISTS (SELECT 1 FROM customer_project cp WHERE cp.project_id = p.id AND cp.status = 'active' AND ${ps.sql})` : ""} ORDER BY p.display_name`,
    [...projectsScope.values, ...(customerScope(principal) !== null ? ps.values : [])]);
  const taxonomy = Object.fromEntries(Object.entries(standardTaxonomy).map(([kind, values]) => [kind, [...values]])) as Record<TaxonomyKind, string[]>;
  const custom = restricted
    ? firms.flatMap((f) => [{ kind: "sector" as const, label: f.sector }, ...f.activities.map((label) => ({ kind: "activity" as const, label })), ...f.tags.map((label) => ({ kind: "tag" as const, label }))]).filter((s) => s.label)
    : await salesRows<{ kind: TaxonomyKind; label: string }>(connection, "SELECT kind, label FROM sales_taxonomy ORDER BY label");
  custom.forEach(({ kind, label }) => { if (!taxonomy[kind].some((s) => s.localeCompare(label, "tr-TR", { sensitivity: "base" }) === 0)) taxonomy[kind].push(label); });
  return presentImportedSalesData({ firms, contacts, opportunities, interactions, offers, templates, projects, taxonomy, capabilities });
}
