import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";

import { e2eAdminPassword, signIn } from "./auth";

function expectUnavailableDiagnostics(body: unknown, errorCode: string) {
  expect(body).toEqual({
    status: "error", phase: "configuration", errorCode, elapsedMs: expect.any(Number), history: null,
    counts: {
      sourceVisits: null, googleActiveEvents: null, googleCancelledEvents: null,
      googleCancelledWithoutEtagEvents: null, googlePages: null,
      googleImplicitConfirmedEvents: null, googleImplicitOpaqueEvents: null,
      plannedInsert: null, plannedUpdate: null, plannedDelete: null,
    },
  });
}

test("shows the disabled automatic calendar accurately without asking for permission or offering a manual sync", async ({ page }) => {
  await page.addInitScript(() => {
    let permissionRequests = 0;
    Object.defineProperty(window, "__calendarE2ePermissionRequests", { get: () => permissionRequests });
    if ("Notification" in window) {
      Notification.requestPermission = () => {
        permissionRequests += 1;
        return Promise.resolve(Notification.permission);
      };
    }
  });
  await signIn(page);
  await page.goto("/ayarlar");
  const card = page.getByRole("region", { name: "Google Takvim", exact: true });
  await expect(card).toBeVisible();
  await expect(card.getByText("Otomatik takvim eşitleme kapalı.", { exact: true })).toBeVisible();
  await expect(card.getByText("Takvim güncel.", { exact: true })).toHaveCount(0);
  await expect(card.getByRole("button")).toHaveCount(0);
  await expect(card.getByText("Son başarılı eşitleme", { exact: true })).toHaveCount(0);

  // Use the browser cookie context: the auth cookie is Secure even on loopback.
  const settings = await page.evaluate(async () => {
    const response = await fetch("/api/settings/calendar", { cache: "no-store", credentials: "same-origin" });
    return { status: response.status, cacheControl: response.headers.get("cache-control"), body: await response.json() };
  });
  expect(settings.status).toBe(200);
  expect(settings.cacheControl).toContain("private, no-store");
  expect(settings.body).toEqual({ status: "disabled", lastSyncedAtUtc: null });
  const diagnostics = await page.evaluate(async () => {
    const response = await fetch("/api/settings/calendar/diagnostics", { cache: "no-store", credentials: "same-origin" });
    return { status: response.status, cacheControl: response.headers.get("cache-control"), body: await response.json() };
  });
  expect(diagnostics.status).toBe(409);
  expect(diagnostics.cacheControl).toContain("private, no-store");
  expectUnavailableDiagnostics(diagnostics.body, "configuration_disabled");
  expect(await page.evaluate(() => Reflect.get(window, "__calendarE2ePermissionRequests"))).toBe(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("keeps calendar health private to the owner and hides its card from a member", async ({ page, playwright, baseURL }) => {
  const unauthenticated = await playwright.request.newContext({ baseURL });
  try {
    const response = await unauthenticated.get("/api/settings/calendar");
    expect(response.status()).toBe(401);
    expect(await response.json()).toEqual({ status: "unauthorized" });
    expect(response.headers()["cache-control"]).toContain("private, no-store");
    const diagnostics = await unauthenticated.get("/api/settings/calendar/diagnostics");
    expect(diagnostics.status()).toBe(401);
    expect(diagnostics.headers()["cache-control"]).toContain("private, no-store");
    expect(await diagnostics.json()).toEqual({ status: "unauthorized" });
  } finally {
    await unauthenticated.dispose();
  }

  await signIn(page);
  const email = `calendar-member-${randomUUID()}@example.test`;
  const creationStatus = await page.evaluate(async (input) => {
    const response = await fetch("/api/users", {
      method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
    return response.status;
  }, { displayName: "Takvim yetki testi", email, password: e2eAdminPassword, confirmation: e2eAdminPassword, permissions: [] });
  expect(creationStatus).toBe(201);
  await page.evaluate(async () => { await fetch("/api/auth/logout", { method: "POST", credentials: "same-origin" }); });
  await page.goto("/giris");
  await page.getByLabel("E-posta").fill(email);
  await page.getByLabel("Parola").fill(e2eAdminPassword);
  await page.getByRole("button", { name: "Giriş yap" }).click();
  await expect(page).toHaveURL(/\/hesabim$/u);

  const settings = await page.evaluate(async () => {
    const response = await fetch("/api/settings/calendar", { cache: "no-store", credentials: "same-origin" });
    return { status: response.status, cacheControl: response.headers.get("cache-control"), body: await response.json() };
  });
  expect(settings.status).toBe(403);
  expect(settings.body).toEqual({ status: "forbidden" });
  expect(settings.cacheControl).toContain("private, no-store");
  const diagnostics = await page.evaluate(async () => {
    const response = await fetch("/api/settings/calendar/diagnostics", { cache: "no-store", credentials: "same-origin" });
    return { status: response.status, cacheControl: response.headers.get("cache-control"), body: await response.json() };
  });
  expect(diagnostics.status).toBe(403);
  expect(diagnostics.cacheControl).toContain("private, no-store");
  expectUnavailableDiagnostics(diagnostics.body, "forbidden");
  await page.goto("/ayarlar");
  await expect(page.getByRole("heading", { level: 1, name: "Bu modül hesabınıza açık değil" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Google Takvim", exact: true })).toHaveCount(0);
});
