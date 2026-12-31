import { sql } from "drizzle-orm";
import { char, check, datetime, foreignKey, index, int, json, mysqlTable, tinyint, uniqueIndex, varchar } from "drizzle-orm/mysql-core";
import { customer } from "./customer";
import { customerProject } from "./customer-project";
import { workTask } from "./work-task";
import type { OfferContent, OfferSnapshot } from "@/features/sales/model";

const id = () => char("id", { length: 36 }).primaryKey();
const created = () => datetime("created_at_utc", { fsp: 6, mode: "string" }).notNull().default(sql`CURRENT_TIMESTAMP(6)`);
const updated = () => datetime("updated_at_utc", { fsp: 6, mode: "string" }).notNull().default(sql`CURRENT_TIMESTAMP(6)`);
const version = () => int("version", { unsigned: true }).notNull().default(1);

export const salesTaxonomy = mysqlTable("sales_taxonomy", {
  id: id(), kind: varchar("kind", { length: 16 }).notNull(), label: varchar("label", { length: 100 }).notNull(), createdAtUtc: created(),
}, (t) => [uniqueIndex("uq_sales_taxonomy_kind_label").on(t.kind, t.label), check("chk_sales_taxonomy_kind", sql`BINARY ${t.kind} IN ('sector', 'activity', 'tag') AND CHAR_LENGTH(TRIM(${t.label})) > 0`)]);

export const salesFirmProfile = mysqlTable("sales_firm_profile", {
  customerId: char("customer_id", { length: 36 }).primaryKey(), relationship: varchar("relationship", { length: 16 }).notNull().default("prospect"),
  website: varchar("website", { length: 500 }).notNull(), source: varchar("source", { length: 1000 }).notNull(),
  rationale: varchar("rationale", { length: 2000 }).notNull(), sector: varchar("sector", { length: 100 }).notNull(),
  activities: json("activities").$type<string[]>().notNull(), tags: json("tags").$type<string[]>().notNull(),
  version: version(), createdAtUtc: created(), updatedAtUtc: updated(),
}, (t) => [foreignKey({ name: "fk_sales_profile_customer", columns: [t.customerId], foreignColumns: [customer.id] }).onDelete("restrict").onUpdate("restrict"),
  check("chk_sales_profile_state", sql`BINARY ${t.relationship} IN ('prospect', 'customer') AND ${t.version} >= 1 AND ${t.updatedAtUtc} >= ${t.createdAtUtc}`)]);

export const salesContact = mysqlTable("sales_contact", {
  id: id(), customerId: char("customer_id", { length: 36 }).notNull(), name: varchar("name", { length: 191 }).notNull(),
  role: varchar("role", { length: 191 }).notNull(), email: varchar("email", { length: 254 }).notNull(), phone: varchar("phone", { length: 32 }).notNull(),
  source: varchar("source", { length: 1000 }).notNull(), evidence: varchar("evidence", { length: 16 }).notNull(),
  active: tinyint("active", { unsigned: true }).notNull().default(1), version: version(), createdAtUtc: created(), updatedAtUtc: updated(),
}, (t) => [foreignKey({ name: "fk_sales_contact_customer", columns: [t.customerId], foreignColumns: [customer.id] }).onDelete("restrict").onUpdate("restrict"),
  uniqueIndex("uq_sales_contact_identity").on(t.id, t.customerId), index("idx_sales_contact_customer").on(t.customerId, t.active),
  check("chk_sales_contact_state", sql`BINARY ${t.evidence} IN ('published', 'inferred', 'delivered') AND ${t.active} IN (0, 1) AND ${t.version} >= 1 AND CHAR_LENGTH(TRIM(${t.name})) > 0 AND (${t.evidence} <> 'delivered' OR CHAR_LENGTH(${t.email}) > 0)`)]);

export const salesOpportunity = mysqlTable("sales_opportunity", {
  id: id(), customerId: char("customer_id", { length: 36 }).notNull(), projectId: char("project_id", { length: 36 }).notNull(),
  title: varchar("title", { length: 191 }).notNull(), stage: varchar("stage", { length: 24 }).notNull(), note: varchar("note", { length: 4000 }).notNull(),
  taskId: char("task_id", { length: 36 }), version: version(), createdAtUtc: created(), updatedAtUtc: updated(),
}, (t) => [foreignKey({ name: "fk_sales_opportunity_binding", columns: [t.customerId, t.projectId], foreignColumns: [customerProject.customerId, customerProject.projectId] }).onDelete("restrict").onUpdate("restrict"),
  foreignKey({ name: "fk_sales_opportunity_task", columns: [t.taskId], foreignColumns: [workTask.id] }).onDelete("restrict").onUpdate("restrict"),
  uniqueIndex("uq_sales_opportunity_identity").on(t.id, t.customerId, t.projectId), index("idx_sales_opportunity_scope").on(t.customerId, t.projectId, t.stage),
  check("chk_sales_opportunity_state", sql`BINARY ${t.stage} IN ('candidate', 'contacted', 'meeting', 'discovery', 'proposal', 'negotiation', 'won', 'lost', 'on_hold') AND ${t.version} >= 1 AND CHAR_LENGTH(TRIM(${t.title})) > 0`)]);

export const salesInteraction = mysqlTable("sales_interaction", {
  id: id(), recordOrder: int("record_order", { unsigned: true }).autoincrement().notNull(), customerId: char("customer_id", { length: 36 }).notNull(), projectId: char("project_id", { length: 36 }).notNull(),
  opportunityId: char("opportunity_id", { length: 36 }), contactId: char("contact_id", { length: 36 }), parentId: char("parent_id", { length: 36 }),
  channel: varchar("channel", { length: 16 }).notNull(), direction: varchar("direction", { length: 16 }).notNull(),
  occurredAtUtc: datetime("occurred_at_utc", { fsp: 6, mode: "string" }), recordedAtUtc: created(),
  address: varchar("address", { length: 254 }).notNull(), contactName: varchar("contact_name", { length: 191 }).notNull(),
  subject: varchar("subject", { length: 191 }).notNull(), summary: varchar("summary", { length: 4000 }).notNull(), documentRef: varchar("document_ref", { length: 1000 }).notNull(),
  status: varchar("status", { length: 24 }).notNull(),
}, (t) => [foreignKey({ name: "fk_sales_interaction_binding", columns: [t.customerId, t.projectId], foreignColumns: [customerProject.customerId, customerProject.projectId] }).onDelete("restrict").onUpdate("restrict"),
  foreignKey({ name: "fk_sales_interaction_opportunity", columns: [t.opportunityId, t.customerId, t.projectId], foreignColumns: [salesOpportunity.id, salesOpportunity.customerId, salesOpportunity.projectId] }).onDelete("restrict").onUpdate("restrict"),
  foreignKey({ name: "fk_sales_interaction_contact", columns: [t.contactId, t.customerId], foreignColumns: [salesContact.id, salesContact.customerId] }).onDelete("restrict").onUpdate("restrict"),
  uniqueIndex("uq_sales_interaction_order").on(t.recordOrder), index("idx_sales_interaction_scope").on(t.customerId, t.projectId, t.recordedAtUtc),
  check("chk_sales_interaction_state", sql`BINARY ${t.channel} IN ('email', 'phone', 'meeting') AND BINARY ${t.direction} IN ('outbound', 'inbound', 'note') AND BINARY ${t.status} IN ('not_sent', 'unknown', 'address_missing', 'delivered', 'opened', 'negative', 'positive') AND CHAR_LENGTH(TRIM(${t.subject})) > 0`)]);

export const salesTemplate = mysqlTable("sales_template", {
  id: id(), name: varchar("name", { length: 191 }).notNull(), content: json("content").$type<OfferContent>().notNull(),
  version: version(), createdAtUtc: created(), updatedAtUtc: updated(),
}, (t) => [check("chk_sales_template_state", sql`${t.version} >= 1 AND CHAR_LENGTH(TRIM(${t.name})) > 0`)]);

export const salesOffer = mysqlTable("sales_offer", {
  id: id(), customerId: char("customer_id", { length: 36 }).notNull(), projectId: char("project_id", { length: 36 }).notNull(),
  opportunityId: char("opportunity_id", { length: 36 }).notNull(), offerNumber: varchar("offer_number", { length: 64 }).notNull(),
  status: varchar("status", { length: 16 }).notNull().default("draft"), currentRevision: int("current_revision", { unsigned: true }).notNull().default(1),
  version: version(), createdAtUtc: created(), updatedAtUtc: updated(),
}, (t) => [foreignKey({ name: "fk_sales_offer_opportunity", columns: [t.opportunityId, t.customerId, t.projectId], foreignColumns: [salesOpportunity.id, salesOpportunity.customerId, salesOpportunity.projectId] }).onDelete("restrict").onUpdate("restrict"),
  uniqueIndex("uq_sales_offer_number").on(t.offerNumber), index("idx_sales_offer_scope").on(t.customerId, t.projectId),
  check("chk_sales_offer_state", sql`BINARY ${t.status} IN ('draft', 'sent', 'accepted', 'rejected', 'withdrawn') AND ${t.version} >= 1 AND ${t.currentRevision} >= 1`)]);

export const salesOfferRevision = mysqlTable("sales_offer_revision", {
  id: id(), offerId: char("offer_id", { length: 36 }).notNull(), revision: int("revision", { unsigned: true }).notNull(),
  snapshot: json("snapshot").$type<OfferSnapshot>().notNull(), createdAtUtc: created(),
}, (t) => [foreignKey({ name: "fk_sales_revision_offer", columns: [t.offerId], foreignColumns: [salesOffer.id] }).onDelete("restrict").onUpdate("restrict"),
  uniqueIndex("uq_sales_offer_revision").on(t.offerId, t.revision), check("chk_sales_revision_number", sql`${t.revision} >= 1`)]);

export const salesOfferEvent = mysqlTable("sales_offer_event", {
  id: id(), offerId: char("offer_id", { length: 36 }).notNull(), revision: int("revision", { unsigned: true }).notNull(),
  offerVersion: int("offer_version", { unsigned: true }).notNull(),
  status: varchar("status", { length: 16 }).notNull(), occurredAtUtc: datetime("occurred_at_utc", { fsp: 6, mode: "string" }),
  note: varchar("note", { length: 2000 }).notNull(), recordedAtUtc: created(),
}, (t) => [foreignKey({ name: "fk_sales_event_revision", columns: [t.offerId, t.revision], foreignColumns: [salesOfferRevision.offerId, salesOfferRevision.revision] }).onDelete("restrict").onUpdate("restrict"),
  uniqueIndex("uq_sales_offer_event_version").on(t.offerId, t.offerVersion),
  check("chk_sales_offer_event_status", sql`BINARY ${t.status} IN ('draft', 'sent', 'accepted', 'rejected', 'withdrawn') AND ${t.offerVersion} >= 1`)]);
