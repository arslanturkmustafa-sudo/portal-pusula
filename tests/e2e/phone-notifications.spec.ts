import { expect, test } from "@playwright/test";

import { signIn } from "./auth";

test("shows the disabled phone channel accurately without asking for browser permission", async ({ page }) => {
  await page.addInitScript(() => {
    let requests = 0;
    Object.defineProperty(window, "__phoneE2ePermissionRequests", { get: () => requests });
    if ("Notification" in window) {
      Notification.requestPermission = () => {
        requests += 1;
        return Promise.resolve(Notification.permission);
      };
    }
  });
  await signIn(page);
  await page.goto("/ayarlar");
  const initialPermission = await page.evaluate(() => Notification.permission);
  await expect(page.getByRole("heading", { level: 2, name: "Telefon bildirimleri" })).toBeVisible();
  await expect(page.getByText("Telefon bildirimleri henüz etkinleştirilmemiş.", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Bu cihazda bildirimleri aç" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Deneme bildirimi gönder" })).toHaveCount(0);
  // Chromium treats HTTP loopback as secure for browser cookies; the separate
  // APIRequestContext does not send those Secure cookies over plain HTTP.
  const settings = await page.evaluate(async () => {
    const response = await fetch("/api/settings/push", { cache: "no-store", credentials: "same-origin" });
    return { status: response.status, cacheControl: response.headers.get("cache-control"), body: await response.json() };
  });
  expect(settings.status).toBe(200);
  expect(settings.cacheControl).toContain("no-store");
  expect(settings.body).toEqual({ enabled: false, publicKey: null, device: null });
  expect(await page.evaluate(() => Reflect.get(window, "__phoneE2ePermissionRequests"))).toBe(0);
  expect(await page.evaluate(() => Notification.permission)).toBe(initialPermission);
  await page.getByRole("button", { name: "Durumu yenile" }).click();
  await expect(page.getByText("Telefon bildirimleri henüz etkinleştirilmemiş.", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => Reflect.get(window, "__phoneE2ePermissionRequests"))).toBe(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("opens the notification's date and downloads a separate private personal calendar", async ({ page, playwright, baseURL }, testInfo) => {
  const date = "2031-05-17";
  const calendarPath = `/api/daily-plan/personal-calendar?date=${date}&view=week`;
  const unauthenticated = await playwright.request.newContext({ baseURL });
  try {
    expect((await unauthenticated.get(calendarPath)).status()).toBe(401);
  } finally {
    await unauthenticated.dispose();
  }
  await signIn(page);
  await page.goto(`/gunluk-plan?date=${date}&view=week`);
  await expect(page.getByLabel("Plan tarihi")).toHaveValue(date);
  await expect(page.getByRole("button", { name: "Haftalık", exact: true })).toHaveAttribute("aria-pressed", "true");
  const personalCalendar = page.getByRole("link", { name: "Telefon takvimi için indir" });
  await expect(personalCalendar).toHaveAttribute("href", calendarPath);
  await expect(page.getByText(/Google Takvim’de dosyayı bilgisayardan içe aktarın/u)).toBeVisible();
  await expect(page.getByText(/Dosya otomatik eşitlenmez/u)).toBeVisible();
  await expect(page.getByRole("link", { name: "ICS indir", exact: true })).toHaveCount(0);
  const response = await page.evaluate(async (path) => {
    const result = await fetch(path, { cache: "no-store", credentials: "same-origin" });
    return { status: result.status, cacheControl: result.headers.get("cache-control"),
      contentType: result.headers.get("content-type"), body: await result.text() };
  }, calendarPath);
  expect(response.status).toBe(200);
  expect(response.cacheControl).toContain("private, no-store");
  expect(response.contentType).toContain("text/calendar");
  expect(response.body).toContain("BEGIN:VCALENDAR\r\n");
  const downloadPromise = page.waitForEvent("download");
  await personalCalendar.click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe("portal-pusula-kisisel-hatirlatmalar.ics");
  await download.saveAs(testInfo.outputPath("personal-calendar.ics"));
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});
