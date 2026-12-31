import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import mysql, { type Pool } from "mysql2/promise";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { createWorkspace, listWorkspaces, updateWorkspace } from "@/platform/workspaces/management";
import { getRegistryPool, getWorkspaceDatabasePool, resolveWorkspace } from "@/platform/workspaces/registry";
import { authenticateAccountLogin } from "@/features/account/service";
import { authenticatePrincipalRequest } from "@/platform/auth/server-auth";
import { hashPassword } from "@/platform/auth/password";
import { getAuthEnvironment } from "@/platform/config/auth-env";
import { sessionCookieName, parseSessionToken } from "@/platform/auth/session";
import { createProject } from "@/features/projects/service";
import { GET as customers, POST as createCustomer } from "@/app/api/customers/route";
import { PATCH as patchCustomer } from "@/app/api/customers/[id]/route";
import { POST as login } from "@/app/api/auth/login/route";
import { PATCH as changePassword } from "@/app/api/account/password/route";
import { GET as workspaces } from "@/app/api/workspaces/route";

import { createFinanceAccount, listFinanceAccountsOverview, reverseFinanceTransaction, FinanceTransactionManagedByExpenseError } from "@/features/finance/account-service";
import { istanbulDate } from "@/features/finance/period";
import { POST as createContribution } from "@/app/api/finance/partnership/contributions/route";
import { POST as addReceipt } from "@/app/api/finance/partnership/contributions/[id]/receipts/route";
import { POST as reverseReceipt } from "@/app/api/finance/partnership/receipts/[id]/reverse/route";
import { POST as createCommission, GET as listCommissions } from "@/app/api/finance/partnership/commissions/route";
import { PATCH as updateCommission } from "@/app/api/finance/partnership/commissions/[id]/route";

const enabled = process.env.PORTAL_PUSULA_DISPOSABLE_MARIADB === "1";
const names = ["portal_workspaces_primary", "portal_workspaces_alpha", "portal_workspaces_bravo"];
const loginPassword = randomBytes(18).toString("base64url");
const changedPassword = randomBytes(18).toString("base64url");
// Matches the disposable container fixture, never a live credential.
const rootFixturePassword = /^\s+MARIADB_ROOT_PASSWORD: ([a-z0-9-]+)$/mu.exec(readFileSync("compose.mariadb-test.yml", "utf8"))?.[1];
const origin = "https://portal.example.invalid";
function request(path: string, token: string, method = "GET", body?: unknown) {
  return new NextRequest(`${origin}${path}`, { method, headers: { origin, cookie: `${sessionCookieName()}=${token}`, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
}

describe.skipIf(!enabled).sequential("independent businesses on one app / real MariaDB", () => {
  let root: Pool;
  let ownerId: string;
  const pools = new Set<Pool>();
  const tokens: Record<string, string> = {};
  const projects: Record<string, string> = {};
  const customerIds: Record<string, string> = {};
  let databasePort: number;
  beforeAll(async () => {
    databasePort = Number(process.env.DB_PORT);
    // Fail closed before connecting: only the runner's ephemeral loopback DB.
    if (process.env.DB_HOST !== "127.0.0.1" || process.env.DB_NAME !== "portal_pusula_migration_test" || process.env.DB_USER !== "portal_pusula_test" || process.env.DB_PASSWORD !== "portal-pusula-local-test-only" || !Number.isInteger(databasePort) || databasePort < 1024 || databasePort === 3306) throw new Error("Disposable MariaDB required.");
    root = mysql.createPool({ host: "127.0.0.1", port: databasePort, user: "root", password: rootFixturePassword, connectionLimit: 1 });
    for (const name of names) {
      await root.query(`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
      await root.query(`GRANT ALL ON \`${name}\`.* TO 'portal_pusula_test'@'%'`);
      const env: NodeJS.ProcessEnv = { DB_HOST: "127.0.0.1", DB_PORT: String(databasePort), DB_NAME: name, DB_USER: "portal_pusula_test", DB_PASSWORD: "portal-pusula-local-test-only", NODE_ENV: "test" };
      for (const key of ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "TEMP", "TMP", "WINDIR"]) if (process.env[key]) env[key] = process.env[key];
      await new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, ["scripts/migrate.mjs"], { env, stdio: "ignore", windowsHide: true });
        child.once("error", () => reject(new Error("Fixture migration could not start.")));
        child.once("exit", (code) => code === 0 ? resolve() : reject(new Error("Fixture migration failed.")));
      });
    }
    vi.stubEnv("DB_NAME", names[0]); vi.stubEnv("PORTAL_WORKSPACES_ENABLED", "true");
    vi.stubEnv("WORKSPACE_ENCRYPTION_KEY", randomBytes(32).toString("base64url"));
    vi.stubEnv("ADMIN_EMAIL", "primary@example.invalid");
    vi.stubEnv("ADMIN_PASSWORD_HASH", await hashPassword(loginPassword));
    vi.stubEnv("SESSION_SECRET", "AbcdEFgh12345678");
    vi.stubEnv("PORTAL_PUSULA_AUTH_STORAGE_MODE", "database");
    vi.stubEnv("EMAIL_NOTIFICATIONS_ENABLED", "false");
    const pool = getRegistryPool(); pools.add(pool);
    ownerId = (await authenticateAccountLogin(pool, "primary@example.invalid", loginPassword, getAuthEnvironment(), { correlationId: "workspace-fixture" }))!.id;
  }, 60_000);
  afterAll(async () => {
    await Promise.all([...pools].map((pool) => pool.end()));
    if (root) await root.end();
    vi.unstubAllEnvs();
  });

  it("registers clean independent databases and refuses primary or reused targets", async () => {
    const input = { code: "alpha", displayName: "Alpha Company", databaseName: names[1], databaseUser: "portal_pusula_test", databasePassword: "portal-pusula-local-test-only", adminEmail: "owner@example.invalid", adminPassword: loginPassword };
    await expect(createWorkspace({ ...input, databaseName: names[0] }, ownerId, "workspace-fixture")).rejects.toMatchObject({ code: "primary_database" });
    await createWorkspace(input, ownerId, "workspace-fixture");
    await createWorkspace({ ...input, code: "bravo", displayName: "Bravo Company", databaseName: names[2] }, ownerId, "workspace-fixture");
    await expect(createWorkspace({ ...input, code: "third" }, ownerId, "workspace-fixture")).rejects.toMatchObject({ code: "workspace_conflict" });
    const list = await listWorkspaces();
    expect(list).toHaveLength(2);
    expect(JSON.stringify(list)).not.toMatch(/credentials|databasePassword|databaseName|scrypt/);
  });

  it("logs in at the same address and bootstraps only the selected company's owner", async () => {
    for (const code of ["default", "alpha", "bravo"]) {
      const response = await login(new NextRequest(`${origin}/api/auth/login`, { method: "POST", headers: { origin, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ email: code === "default" ? "primary@example.invalid" : "owner@example.invalid", password: loginPassword, workspace: code }) }));
      expect(response.status).toBe(303); expect(response.headers.get("location")).toBe("/");
      tokens[code] = response.cookies.get(sessionCookieName())!.value;
      const principal = await authenticatePrincipalRequest(request("/api/customers", tokens[code]));
      expect(principal?.kind).toBe("account");
      const pool = await getWorkspaceDatabasePool(principal!); pools.add(pool);
      projects[code] = (await createProject(pool, { displayName: `${code} Project`, shortCode: "SAME_CODE", projectType: "product" }, { actorId: principal!.kind === "account" ? principal!.accountId : undefined, correlationId: "workspace-fixture" })).id;
    }
    const noBootstrap = await login(new NextRequest(`${origin}/api/auth/login`, { method: "POST", headers: { origin, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ email: "primary@example.invalid", password: loginPassword, workspace: "alpha" }) }));
    expect(noBootstrap.cookies.get(sessionCookieName())).toBeUndefined();
  });

  it("separates writes and reads despite identical business codes and spoofed headers/query", async () => {
    for (const code of ["alpha", "bravo"]) {
      const response = await createCustomer(request("/api/customers", tokens[code], "POST", { displayName: `${code} Customer`, shortCode: "SAME_CUSTOMER", projectIds: [projects[code]] }));
      expect(response.status).toBe(201);
      customerIds[code] = (await response.json()).customer.id;
    }
    for (const code of ["default", "alpha", "bravo"]) {
      const input = request("/api/customers?workspace=default", tokens[code]);
      input.headers.set("x-workspace-code", "default");
      const response = await customers(input);
      expect(response.status).toBe(200);
      const payload = await response.json();
      expect(payload.customers.map((customer: { displayName: string }) => customer.displayName)).toEqual(code === "default" ? [] : [`${code} Customer`]);
    }
    const result = await patchCustomer(request(`/api/customers/${customerIds.alpha}`, tokens.bravo, "PATCH", { version: 1, displayName: "Forbidden" }), { params: Promise.resolve({ id: customerIds.alpha }) });
    expect(result.status).toBe(404);
    expect((await workspaces(request("/api/workspaces", tokens.alpha))).status).toBe(403);
    const invalid = await authenticatePrincipalRequest(request("/api/customers", tokens.alpha.replace(".alpha.", ".bravo.")));
    expect(invalid).toBeNull();
  });

  it("posts partnership payments atomically to each business's bank or cash account and reverses them once", async () => {
    const fixtures: Record<string, { pool: Pool; projectId: string; bankId: string; cashId: string; contributionId: string }> = {};
    const today = istanbulDate(new Date());
    const sharedOperationKey = randomUUID();
    for (const code of ["default", "alpha"]) {
      const principal = await authenticatePrincipalRequest(request("/api/customers", tokens[code]));
      const pool = await getWorkspaceDatabasePool(principal!);
      pools.add(pool);
      const project = await createProject(pool, { displayName: "Ortaklık", shortCode: "PARTNER", projectType: "partnership" }, { correlationId: "payment-fixture" });
      const account = async (accountType: "bank" | "cash") => (await createFinanceAccount(pool, {
        accountType, displayName: accountType === "bank" ? "Banka" : "Kasa", bankName: accountType === "bank" ? "Test Bankası" : null,
        clientOperationKey: randomUUID(), openingBalanceAmount: "0.0000", status: "active",
      }, { correlationId: "payment-fixture" })).account.id;
      const bankId = await account("bank");
      const cashId = await account("cash");
      const result = await createContribution(request("/api/finance/partnership/contributions", tokens[code], "POST", {
        projectId: project.id, clientOperationKey: sharedOperationKey, contributionMonth: today.slice(0, 7),
        dueOn: today, description: "Ortak katkısı", expectedAmount: "100.00",
      }));
      expect(result.status).toBe(201);
      fixtures[code] = { pool, projectId: project.id, bankId, cashId, contributionId: (await result.json()).contribution.id };
    }
    const balances = async (code: string) => {
      const f = fixtures[code];
      const overview = await listFinanceAccountsOverview(f.pool);
      return [f.bankId, f.cashId].map((id) => overview.accounts.find((account) => account.id === id)!.balanceAmount);
    };
    for (const code of ["default", "alpha"]) {
      const f = fixtures[code];
      const endpoint = "/api/finance/partnership/contributions/" + f.contributionId + "/receipts";
      const context = { params: Promise.resolve({ id: f.contributionId }) };
      const receiptInput = { amount: "30.00", receivedOn: today, clientOperationKey: sharedOperationKey, paymentAccountId: f.bankId };
      const foreign = fixtures[code === "default" ? "alpha" : "default"];
      const invalid = await addReceipt(request(endpoint, tokens[code], "POST", { ...receiptInput, paymentAccountId: foreign.bankId }), context);
      expect(invalid.status).toBe(404);
      expect(await invalid.json()).toEqual({ status: "finance_account_not_found" });
      expect(await balances(code)).toEqual(["0.0000", "0.0000"]);
      const first = await addReceipt(request(endpoint, tokens[code], "POST", receiptInput), context);
      expect(first.status).toBe(201);
      const receipt = (await first.json()).receipt;
      expect(receipt.paymentAccountName).toBe("Banka");
      expect(await balances(code)).toEqual(["30.0000", "0.0000"]);
      expect((await addReceipt(request(endpoint, tokens[code], "POST", receiptInput), context)).status).toBe(200);
      expect((await addReceipt(request(endpoint, tokens[code], "POST", { ...receiptInput, paymentAccountId: f.cashId }), context)).status).toBe(409);
      const second = await addReceipt(request(endpoint, tokens[code], "POST", { ...receiptInput, amount: "70", paymentAccountId: f.cashId, clientOperationKey: randomUUID() }), context);
      expect(second.status).toBe(201);
      expect((await second.json()).contribution).toMatchObject({ receivedAmount: "100.0000", status: "received" });
      await expect(reverseFinanceTransaction(f.pool, receipt.financeTransactionId, { clientOperationKey: randomUUID(), reason: "Kaynak dışından geri alma" }, { correlationId: "payment-fixture" })).rejects.toBeInstanceOf(FinanceTransactionManagedByExpenseError);
      const reversalInput = { clientOperationKey: randomUUID(), reason: "Yanlış tahsilat geri alındı" };
      const reversalContext = { params: Promise.resolve({ id: receipt.id }) };
      const reversalEndpoint = "/api/finance/partnership/receipts/" + receipt.id + "/reverse";
      const reversed = await reverseReceipt(request(reversalEndpoint, tokens[code], "POST", reversalInput), reversalContext);
      expect(reversed.status).toBe(201);
      expect((await reversed.json()).contribution).toMatchObject({ receivedAmount: "70.0000", status: "partial" });
      expect((await reverseReceipt(request(reversalEndpoint, tokens[code], "POST", reversalInput), reversalContext)).status).toBe(200);
      expect(await balances(code)).toEqual(["0.0000", "70.0000"]);
      const paidInput = { projectId: f.projectId, clientOperationKey: sharedOperationKey, closedOn: today, agencyCollectedOn: today, paidOn: today,
        transactionType: "sale", contributionMode: "user_both", commissionBasisAmount: "100", description: "Komisyon", status: "paid", paymentAccountId: f.bankId };
      const commissionResponse = await createCommission(request("/api/finance/partnership/commissions", tokens[code], "POST", paidInput));
      expect(commissionResponse.status).toBe(201);
      const commission = (await commissionResponse.json()).commission;
      expect(commission.shareAmount).toBe("50.0000");
      expect((await createCommission(request("/api/finance/partnership/commissions", tokens[code], "POST", paidInput))).status).toBe(200);
      expect(await balances(code)).toEqual(["50.0000", "70.0000"]);
      const { clientOperationKey: _key, ...commissionChanges } = paidInput;
      void _key;
      const editEndpoint = "/api/finance/partnership/commissions/" + commission.id;
      const corrected = await updateCommission(request(editEndpoint, tokens[code], "PATCH", { ...commissionChanges, note: null, version: 1, paymentAccountId: f.cashId }), { params: Promise.resolve({ id: commission.id }) });
      expect(corrected.status).toBe(200);
      expect(await balances(code)).toEqual(["0.0000", "120.0000"]);
      const changed = (await corrected.json()).commission;
      const noted = await updateCommission(request(editEndpoint, tokens[code], "PATCH", { ...commissionChanges, note: "Açıklama düzeltildi", version: 2, paymentAccountId: f.cashId }), { params: Promise.resolve({ id: commission.id }) });
      expect(noted.status).toBe(200);
      expect((await noted.json()).commission.financeTransactionId).toBe(changed.financeTransactionId);
      expect(await balances(code)).toEqual(["0.0000", "120.0000"]);
      const list = await listCommissions(request("/api/finance/partnership/commissions", tokens[code]));
      const listed = await list.json();
      expect(listed.accounts.map((account: { id: string }) => account.id).sort()).toEqual([f.bankId, f.cashId].sort());
      expect(listed.commissions[0].paymentAccountName).toBe("Kasa");
      expect(await balances(code === "default" ? "alpha" : "default")).toEqual(code === "default" ? ["0.0000", "0.0000"] : ["0.0000", "120.0000"]);
    }
  }, 60_000);

  it("retains workspace scope on password changes and invalidates the old session", async () => {
    const response = await changePassword(request("/api/account/password", tokens.alpha, "PATCH", { currentPassword: loginPassword, newPassword: changedPassword, confirmation: changedPassword }));
    expect(response.status).toBe(200);
    expect(await authenticatePrincipalRequest(request("/api/customers", tokens.alpha))).toBeNull();
    tokens.alpha = response.cookies.get(sessionCookieName())!.value;
    expect(parseSessionToken(tokens.alpha, "AbcdEFgh12345678")).toMatchObject({ workspaceCode: "alpha" });
    expect((await customers(request("/api/customers", tokens.alpha))).status).toBe(200);
  });

  it("refuses a populated database and immediately closes disabled workspace sessions", async () => {
    await expect(createWorkspace({ code: "third", displayName: "Third", databaseName: names[1], databaseUser: "portal_pusula_test", databasePassword: "portal-pusula-local-test-only", adminEmail: "new@example.invalid", adminPassword: loginPassword }, ownerId, "workspace-fixture")).rejects.toMatchObject({ code: "database_not_empty" });
    await updateWorkspace({ code: "alpha", version: 1, status: "disabled" }, ownerId, "workspace-fixture");
    expect(await authenticatePrincipalRequest(request("/api/customers", tokens.alpha))).toBeNull();
    await expect(resolveWorkspace("alpha")).rejects.toThrow();
    expect((await customers(request("/api/customers", tokens.bravo))).status).toBe(200);
    expect((await customers(request("/api/customers", tokens.default))).status).toBe(200);
  });
});
