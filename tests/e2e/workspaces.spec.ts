import { expect, test } from "@playwright/test";
import { signIn } from "./auth";

test("primary owner manages businesses without reusing the primary database", async ({ page }) => {
  await signIn(page);
  await page.goto("/ayarlar");
  await page.getByRole("link", { name: "İşletmeleri yönet" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "İşletmeler" })).toBeVisible();
  await page.getByLabel("İşletme adı", { exact: true }).fill("Fixture Company");
  await page.getByLabel("İşletme kodu", { exact: true }).fill("fixture-company");
  await page.getByLabel("Veritabanı adı", { exact: true }).fill("portal_pusula_migration_test");
  await page.getByLabel("Veritabanı kullanıcısı", { exact: true }).fill("portal_pusula_test");
  await page.getByLabel("Veritabanı parolası", { exact: true }).fill("portal-pusula-local-test-only");
  await page.getByLabel("E-posta", { exact: true }).fill("fixture@example.invalid");
  await page.getByLabel("İlk parola", { exact: true }).fill("fake-e2e-password");
  await page.getByRole("button", { name: "İşletmeyi oluştur", exact: true }).click();
  await expect(page.getByRole("main").getByRole("alert")).toHaveText("Ana işletmenin veritabanı başka bir işletmeye bağlanamaz.");
  await expect(page.getByLabel("Veritabanı parolası", { exact: true })).toHaveValue("");
  await expect(page.getByLabel("İlk parola", { exact: true })).toHaveValue("");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});
