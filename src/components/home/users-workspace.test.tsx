import { render, screen, within, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { UsersWorkspace } from "./users-workspace";

afterEach(() => vi.unstubAllGlobals());

it("resets a member password separately from grants and clears the form after success", async () => {
  const user = { id: "20000000-0000-4000-8000-000000000001", displayName: "Ekip Üyesi", email: "ekip@example.test", role: "member", status: "active", credentialVersion: 1, permissions: ["tasks.read"], projectIds: [], customerIds: [] };
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") return Response.json({ status: "password_reset" });
    if (url === "/api/projects") return Response.json({ projects: [] });
    if (url === "/api/customers") return Response.json({ customers: [] });
    return Response.json({ users: [user] });
  });
  vi.stubGlobal("fetch", fetchMock);
  const interaction = userEvent.setup(); render(<UsersWorkspace />);
  await interaction.click(await screen.findByText("Ekip Üyesi"));
  await interaction.click(screen.getByText("Parolayı yenile"));
  const password = "portal-pusula-local-test-only";
  await interaction.type(screen.getByLabelText("Yeni parola", { exact: true }), password);
  await interaction.type(screen.getByLabelText("Yeni parola tekrarı"), password);
  await interaction.click(screen.getByRole("button", { name: "Yeni parolayı kaydet" }));
  expect(await screen.findByRole("status")).toHaveTextContent("Parola yenilendi");
  expect(screen.getByLabelText("Yeni parola", { exact: true })).toHaveValue("");
  expect(fetchMock).toHaveBeenCalledWith(`/api/users/${user.id}/password`, expect.objectContaining({ method: "POST", body: JSON.stringify({ newPassword: password, confirmation: password }) }));
  expect(fetchMock.mock.calls.some(([, init]) => init?.method === "PATCH")).toBe(false);
});

it("saves removal of the last project as no access and disables global modules", async () => {
  const projectId = "10000000-0000-4000-8000-000000000001";
  const user = { id: "20000000-0000-4000-8000-000000000001", displayName: "Ekip Üyesi", email: "ekip@example.test", role: "member", status: "active", credentialVersion: 1, permissions: ["tasks.read"], projectIds: [projectId] };
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "PATCH") return Response.json({ user: { ...user, credentialVersion: 2, projectIds: [] } });
    if (url === "/api/customers") return Response.json({ customers: [] });
    return Response.json(url === "/api/projects" ? { projects: [{ id: projectId, displayName: "Alpha", shortCode: "ALPHA" }] } : { users: [user] });
  });
  vi.stubGlobal("fetch", fetchMock);
  const interaction = userEvent.setup();
  render(<UsersWorkspace />);
  await interaction.click(await screen.findByText("Ekip Üyesi"));
  const save = await screen.findByRole("button", { name: "Yetkileri kaydet" });
  const editor = within(save.closest("form")!);
  expect(editor.getByLabelText("Finans raporlarını gör")).toBeDisabled();
  const project = editor.getByLabelText("Alpha · ALPHA");
  expect(project).toBeChecked();
  await interaction.click(project);
  await interaction.click(save);
  await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(`/api/users/${user.id}`, expect.objectContaining({ method: "PATCH", body: JSON.stringify({ permissions: ["tasks.read"], projectIds: [], customerIds: null, status: "active" }) })));
  expect(await screen.findByText("Yetkiler kaydedildi; sonraki istekte geçerli.")).toBeInTheDocument();
});

it("saves independent firm grants, keeps scoped modules closed and starts new members with no firms", async () => {
  const companyId = "30000000-0000-4000-8000-000000000001";
  const user = { id: "20000000-0000-4000-8000-000000000001", displayName: "Firma Üyesi", email: "firma@example.invalid", role: "member", status: "active", credentialVersion: 1, permissions: ["tasks.read"], projectIds: null, customerIds: [companyId] };
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "PATCH") return Response.json({ user: { ...user, credentialVersion: 2, customerIds: [] } });
    if (url === "/api/projects") return Response.json({ projects: [] });
    if (url === "/api/customers") return Response.json({ customers: [{ id: companyId, displayName: "Firma A", shortCode: "FIRMA_A" }] });
    return Response.json({ users: [user] });
  });
  vi.stubGlobal("fetch", fetchMock);
  const interaction = userEvent.setup();
  render(<UsersWorkspace />);
  await interaction.click(await screen.findByText("Firma Üyesi"));
  const save = await screen.findByRole("button", { name: "Yetkileri kaydet" });
  const editor = within(save.closest("form")!);
  expect(editor.getByLabelText("Tüm projeler (sonradan açılanlar dahil)")).toBeChecked();
  expect(editor.getByLabelText("Firma A · FIRMA_A")).toBeChecked();
  expect(editor.getByLabelText("Finans raporlarını gör")).toBeDisabled();
  expect(editor.getByLabelText("Projeleri düzenle")).toBeDisabled();
  await interaction.click(editor.getByLabelText("Firma A · FIRMA_A"));
  await interaction.click(save);
  await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(`/api/users/${user.id}`, expect.objectContaining({ body: JSON.stringify({ permissions: ["tasks.read"], projectIds: null, customerIds: [], status: "active" }) })));
  await interaction.click(screen.getByText("Yeni ekip hesabı oluştur"));
  const createForm = within(screen.getByRole("button", { name: "Hesabı oluştur" }).closest("form")!);
  expect(createForm.getByLabelText("Tüm firmalar (sonradan eklenenler dahil)")).not.toBeChecked();
  expect(createForm.getByLabelText("Firma A · FIRMA_A")).not.toBeChecked();
});
