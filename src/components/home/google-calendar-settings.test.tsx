import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { GoogleCalendarSettings } from "@/components/home/google-calendar-settings";
import { WorkspaceProvider } from "@/components/portal/workspace-context";

const login = vi.hoisted(() => vi.fn());
vi.mock("@/platform/navigation/portal-return-path", () => ({ redirectToPortalLogin: login }));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  login.mockClear();
});

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
}

describe("GoogleCalendarSettings", () => {
  it.each([
    ["disabled", "Otomatik takvim eşitleme kapalı."],
    ["setup_required", "Takvim bağlantısının kurulumu tamamlanmalı."],
    ["pending", "Takvim eşitlemesi bekliyor."],
    ["synced", "Takvim güncel."],
    ["retrying", "Takvim eşitlemesi yeniden deneniyor."],
    ["attention", "Takvim bağlantısı kontrol edilmeli."],
  ])("truthfully shows %s and offers manual sync only for a configured connection", async (status, title) => {
    const permission = vi.fn();
    vi.stubGlobal("Notification", { requestPermission: permission });
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(json({ status, lastSyncedAtUtc: null }));
    vi.stubGlobal("fetch", fetchMock);
    render(<GoogleCalendarSettings />);
    expect(await screen.findByText(title)).toBeVisible();
    if (status === "disabled" || status === "setup_required") expect(screen.queryByRole("button")).not.toBeInTheDocument();
    else expect(screen.getByRole("button", { name: "Şimdi eşitle" })).toBeEnabled();
    expect(permission).not.toHaveBeenCalled();
    expect(login).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledWith("/api/settings/calendar", expect.objectContaining({ cache: "no-store", credentials: "same-origin", signal: expect.any(AbortSignal) }));
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("queues one manual request and confirms only a later successful synchronization", async () => {
    vi.useFakeTimers(); vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    let completed = false;
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url) => url === "/api/settings/calendar/sync"
      ? json({ status: "queued", requestedAtUtc: "2026-11-29T12:00:30.000Z" }, 202)
      : json({ status: "synced", lastSyncedAtUtc: completed ? "2026-11-29T12:01:00.000Z" : "2026-11-29T12:00:00.000Z" }));
    vi.stubGlobal("fetch", fetchMock); render(<GoogleCalendarSettings />);
    await act(() => vi.advanceTimersByTimeAsync(0));
    fireEvent.click(screen.getByRole("button", { name: "Şimdi eşitle" }));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByText(/Eşitleme isteği alındı/u)).toBeVisible();
    expect(screen.queryByText("Takvim güncel.")).not.toBeInTheDocument();
    expect(screen.queryByText("İstediğiniz eşitleme tamamlandı.")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Şimdi eşitle" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Şimdi eşitle" }));
    expect(fetchMock.mock.calls.filter(([url]) => url === "/api/settings/calendar/sync")).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledWith("/api/settings/calendar/sync", expect.objectContaining({ method: "POST", body: "{}",
      cache: "no-store", credentials: "same-origin", headers: { "Content-Type": "application/json" }, signal: expect.any(AbortSignal) }));
    completed = true; await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(screen.getByText("İstediğiniz eşitleme tamamlandı.")).toBeVisible();
    expect(screen.getByText("Takvim güncel.")).toBeVisible();
    expect(screen.queryByText(/Eşitleme isteği alındı/u)).not.toBeInTheDocument();
  });

  it("honors the server cooldown and keeps retry available afterward", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockImplementation(async url => url === "/api/settings/calendar/sync"
      ? new Response(JSON.stringify({ status: "rate_limited" }), { status: 429, headers: { "Retry-After": "59" } })
      : json({ status: "attention", lastSyncedAtUtc: null })));
    render(<GoogleCalendarSettings />); await act(() => vi.advanceTimersByTimeAsync(0));
    fireEvent.click(screen.getByRole("button", { name: "Şimdi eşitle" })); await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByText("Yeniden denemek için 59 saniye bekleyin.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Şimdi eşitle" })).toBeDisabled();
    await act(() => vi.advanceTimersByTimeAsync(59_000));
    expect(screen.getByRole("button", { name: "Şimdi eşitle" })).toBeEnabled();
    expect(screen.queryByText(/Eşitleme isteği alındı/u)).not.toBeInTheDocument();
  });

  it("shows a safe manual request failure and never presents it as successful synchronization", async () => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockImplementation(async url => url === "/api/settings/calendar/sync"
      ? json({ error: "private-provider-detail" }, 503) : json({ status: "attention", lastSyncedAtUtc: null })));
    render(<GoogleCalendarSettings />); await screen.findByText("Takvim bağlantısı kontrol edilmeli.");
    fireEvent.click(screen.getByRole("button", { name: "Şimdi eşitle" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Eşitleme isteği gönderilemedi.");
    expect(screen.queryByText(/private-provider/u)).not.toBeInTheDocument();
    expect(screen.queryByText("İstediğiniz eşitleme tamamlandı.")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Şimdi eşitle" })).toBeEnabled();
  });

  it("aborts pending manual writes when the workspace is left", async () => {
    let writeSignal: AbortSignal | null | undefined;
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url, options) => {
      if (url !== "/api/settings/calendar/sync") return json({ status: "attention", lastSyncedAtUtc: null });
      writeSignal = options?.signal; return new Promise((_resolve, reject) => {
        writeSignal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const { rerender } = render(<WorkspaceProvider workspace={{ code: "default", displayName: "Ana" }}><GoogleCalendarSettings /></WorkspaceProvider>);
    await screen.findByText("Takvim bağlantısı kontrol edilmeli.");
    fireEvent.click(screen.getByRole("button", { name: "Şimdi eşitle" }));
    rerender(<WorkspaceProvider workspace={{ code: "other", displayName: "Diğer" }}><GoogleCalendarSettings /></WorkspaceProvider>);
    expect(writeSignal?.aborted).toBe(true);
    expect(screen.queryByRole("button", { name: "Şimdi eşitle" })).not.toBeInTheDocument();
  });

  it("shows the last actual success in Istanbul time without presenting a pending change as synced", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ status: "pending", lastSyncedAtUtc: "2026-11-14T12:00:00.000Z" })));
    render(<GoogleCalendarSettings />);
    expect(await screen.findByText("Takvim eşitlemesi bekliyor.")).toBeVisible();
    expect(screen.getByText("Son başarılı eşitleme")).toBeVisible();
    expect(screen.getByText(/15:00/u)).toHaveAttribute("datetime", "2026-11-14T12:00:00.000Z");
    expect(screen.getByText("İstanbul saati")).toBeVisible();
    expect(screen.queryByText("Takvim güncel.")).not.toBeInTheDocument();
  });

  it("refreshes health metadata automatically without sending a write or forcing synchronization", async () => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ status: "pending", lastSyncedAtUtc: null }))
      .mockResolvedValueOnce(json({ status: "synced", lastSyncedAtUtc: "2026-11-14T12:00:00.000Z" }));
    vi.stubGlobal("fetch", fetchMock);
    vi.useFakeTimers();
    render(<GoogleCalendarSettings />);
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByText("Takvim eşitlemesi bekliyor.")).toBeVisible();
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(screen.getByText("Takvim güncel.")).toBeVisible();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.every(([, options]) => options?.method === undefined)).toBe(true);
  });

  it("hides a prior success if a later status read fails, without showing provider details", async () => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    vi.stubGlobal("fetch", vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ status: "synced", lastSyncedAtUtc: "2026-11-14T12:00:00.000Z" }))
      .mockResolvedValueOnce(json({ message: "private-provider-calendar" }, 503)));
    vi.useFakeTimers();
    render(<GoogleCalendarSettings />);
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByText("Takvim güncel.")).toBeVisible();
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(screen.getByRole("alert")).toHaveTextContent("Takvim eşitleme durumu şu anda okunamıyor.");
    expect(screen.queryByText("Takvim güncel.")).not.toBeInTheDocument();
    expect(screen.queryByText(/private-provider/u)).not.toBeInTheDocument();
  });

  it("bounds a stalled response body and leaves an honest unavailable status", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockImplementation(async (_url, options) => ({
      ok: true, status: 200,
      json: () => new Promise((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      }),
    } as Response)));
    render(<GoogleCalendarSettings />);
    await act(() => vi.advanceTimersByTimeAsync(12_000));
    expect(screen.getByRole("alert")).toBeVisible();
    expect(screen.queryByText("Takvim eşitleme durumu yükleniyor…")).not.toBeInTheDocument();
  });

  it("redirects an expired session instead of displaying successful synchronization", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ status: "unauthorized" }, 401)));
    render(<GoogleCalendarSettings />);
    await waitFor(() => expect(login).toHaveBeenCalledOnce());
    expect(screen.queryByText("Takvim güncel.")).not.toBeInTheDocument();
  });

  it("aborts the request and removes the primary-only card when the workspace changes", async () => {
    let requestSignal: AbortSignal | undefined;
    const fetchMock = vi.fn<typeof fetch>().mockImplementation((_url, options) => new Promise((_resolve, reject) => {
      requestSignal = options?.signal ?? undefined;
      requestSignal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    }));
    vi.stubGlobal("fetch", fetchMock);
    const { rerender } = render(<WorkspaceProvider workspace={{ code: "default", displayName: "Ana" }}><GoogleCalendarSettings /></WorkspaceProvider>);
    expect(screen.getByRole("heading", { name: "Google Takvim" })).toBeVisible();
    rerender(<WorkspaceProvider workspace={{ code: "other", displayName: "Diğer" }}><GoogleCalendarSettings /></WorkspaceProvider>);
    expect(requestSignal?.aborted).toBe(true);
    expect(screen.queryByRole("heading", { name: "Google Takvim" })).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});
