import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PushNotificationSettings } from "@/components/home/push-notification-settings";
import { WorkspaceProvider } from "@/components/portal/workspace-context";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const device = { id: "device-1", label: "Android telefon", lastAcceptedAtUtc: null, lastErrorCode: null };
const settings = { enabled: true, publicKey: "BGE", device: null };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function browser(permission: NotificationPermission = "default", subscribed = false) {
  const notification = { permission, requestPermission: vi.fn().mockResolvedValue("granted") };
  const subscription = {
    options: { applicationServerKey: new Uint8Array([4, 97]).buffer },
    toJSON: () => ({ endpoint: "https://push.example.com/device", keys: { p256dh: "key", auth: "auth" } }),
    unsubscribe: vi.fn().mockResolvedValue(true),
  };
  const registration = {
    active: { scriptURL: `${window.location.origin}/sw.js` },
    pushManager: {
      getSubscription: vi.fn().mockResolvedValue(subscribed ? subscription : null),
      subscribe: vi.fn().mockResolvedValue(subscription),
    },
  };
  vi.stubGlobal("Notification", notification);
  vi.stubGlobal("PushManager", class {});
  vi.stubGlobal("navigator", {
    userAgent: "Android",
    serviceWorker: { getRegistration: vi.fn().mockResolvedValue(registration), ready: Promise.resolve(registration) },
  });
  return { notification, registration, subscription };
}

describe("PushNotificationSettings", () => {
  it("explains unsupported browsers without requesting permission or enrolling", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    render(<PushNotificationSettings />);
    expect(await screen.findByText("Bu tarayıcı telefon bildirimlerini desteklemiyor.")).toBeVisible();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Bu cihazda bildirimleri aç" })).not.toBeInTheDocument();
  });

  it("does not request permission when server configuration is disabled", async () => {
    const { notification, registration } = browser();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ ...settings, enabled: false, publicKey: null })));
    render(<PushNotificationSettings />);
    expect(await screen.findByText("Telefon bildirimleri henüz etkinleştirilmemiş.")).toBeVisible();
    expect(notification.requestPermission).not.toHaveBeenCalled();
    expect(registration.pushManager.subscribe).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Bu cihazda bildirimleri aç" })).not.toBeInTheDocument();
  });

  it("explains a denied browser permission without requesting it again", async () => {
    const { notification } = browser("denied");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json(settings)));
    render(<PushNotificationSettings />);
    expect(await screen.findByText("Bu site için bildirim izni kapalı.")).toBeVisible();
    expect(notification.requestPermission).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Bu cihazda bildirimleri aç" })).not.toBeInTheDocument();
  });

  it("requires a deliberate click to request permission and bind a browser subscription", async () => {
    const { notification, subscription } = browser();
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json(settings))
      .mockResolvedValueOnce(json({ ...settings, device }));
    vi.stubGlobal("fetch", fetchMock);
    render(<PushNotificationSettings />);
    const enable = await screen.findByRole("button", { name: "Bu cihazda bildirimleri aç" });
    expect(notification.requestPermission).not.toHaveBeenCalled();
    fireEvent.click(enable);
    expect(await screen.findByText("Bu cihaz bağlı.")).toBeVisible();
    expect(notification.requestPermission).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenLastCalledWith("/api/settings/push", expect.objectContaining({
      method: "POST", credentials: "same-origin", cache: "no-store",
      body: JSON.stringify({ subscription: subscription.toJSON(), deviceLabel: "Android telefon" }),
    }));
  });

  it("replaces a potentially expired browser subscription only after explicit enrollment when no current server binding exists", async () => {
    const { notification, registration, subscription } = browser("granted", true);
    const replacement = { ...subscription, toJSON: () => ({ endpoint: "https://push.example.com/fresh-device", keys: { p256dh: "fresh-key", auth: "fresh-auth" } }) };
    registration.pushManager.subscribe.mockResolvedValue(replacement);
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json(settings))
      .mockResolvedValueOnce(json({ status: "revoked" }))
      .mockResolvedValueOnce(json({ ...settings, device }));
    vi.stubGlobal("fetch", fetchMock);
    render(<PushNotificationSettings />);
    const enable = await screen.findByRole("button", { name: "Bu cihazda bildirimleri aç" });
    expect(screen.getByText("Bu cihaz henüz bağlı değil.")).toBeVisible();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(subscription.unsubscribe).not.toHaveBeenCalled();
    fireEvent.click(enable);
    expect(await screen.findByText("Bu cihaz bağlı.")).toBeVisible();
    expect(notification.requestPermission).not.toHaveBeenCalled();
    expect(subscription.unsubscribe).toHaveBeenCalledOnce();
    expect(registration.pushManager.subscribe).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenNthCalledWith(2, "/api/settings/push", expect.objectContaining({ method: "DELETE", body: "{}" }));
    expect(fetchMock).toHaveBeenLastCalledWith("/api/settings/push", expect.objectContaining({
      method: "POST", body: JSON.stringify({ subscription: replacement.toJSON(), deviceLabel: "Android telefon" }),
    }));
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("keeps the device unbound if saving the subscription fails and allows retry", async () => {
    browser("granted");
    vi.stubGlobal("fetch", vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json(settings))
      .mockResolvedValueOnce(json({ status: "service_unavailable" }, 503)));
    render(<PushNotificationSettings />);
    fireEvent.click(await screen.findByRole("button", { name: "Bu cihazda bildirimleri aç" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Bildirim işlemi tamamlanamadı.");
    expect(screen.getByText("Bu cihaz henüz bağlı değil.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Bu cihazda bildirimleri aç" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Deneme bildirimi gönder" })).not.toBeInTheDocument();
  });

  it.each([
    { reason: "a rotated application key", oldKey: true, lastErrorCode: null },
    { reason: "a recorded provider error", oldKey: false, lastErrorCode: "delivery_failed" },
  ])("reconnects $reason by revoking the server before replacing the browser subscription", async ({ oldKey, lastErrorCode }) => {
    const { notification, registration, subscription } = browser("granted", true);
    if (oldKey) subscription.options.applicationServerKey = new Uint8Array([1, 2]).buffer;
    const events: string[] = [];
    subscription.unsubscribe.mockImplementation(async () => { events.push("unsubscribe"); return true; });
    const replacement = { ...subscription, toJSON: () => ({ endpoint: "https://push.example.com/replacement", keys: { p256dh: "new-key", auth: "new-auth" } }) };
    registration.pushManager.subscribe.mockImplementation(async () => { events.push("subscribe"); return replacement; });
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ ...settings, device: { ...device, lastErrorCode } }))
      .mockImplementationOnce(async () => { events.push("revoke"); return json({ status: "revoked" }); })
      .mockImplementationOnce(async () => { events.push("enroll"); return json({ ...settings, device }); });
    vi.stubGlobal("fetch", fetchMock);
    render(<PushNotificationSettings />);
    const reconnect = await screen.findByRole("button", { name: "Bu cihazı yeniden bağla" });
    expect(notification.requestPermission).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledOnce();
    fireEvent.click(reconnect);
    expect(await screen.findByText("Bu cihaz bağlı.")).toBeVisible();
    expect(events).toEqual(["revoke", "unsubscribe", "subscribe", "enroll"]);
    expect(registration.pushManager.subscribe).toHaveBeenCalledWith({ userVisibleOnly: true, applicationServerKey: new Uint8Array([4, 97]) });
    expect(fetchMock).toHaveBeenNthCalledWith(2, "/api/settings/push", expect.objectContaining({ method: "DELETE", body: "{}" }));
    expect(fetchMock).toHaveBeenLastCalledWith("/api/settings/push", expect.objectContaining({
      method: "POST", body: JSON.stringify({ subscription: replacement.toJSON(), deviceLabel: "Android telefon" }),
    }));
  });

  it("leaves the existing browser subscription intact if rotation cannot revoke the server binding", async () => {
    const { registration, subscription } = browser("granted", true);
    subscription.options.applicationServerKey = new Uint8Array([1, 2]).buffer;
    vi.stubGlobal("fetch", vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ ...settings, device }))
      .mockResolvedValueOnce(json({ status: "service_unavailable" }, 503)));
    render(<PushNotificationSettings />);
    fireEvent.click(await screen.findByRole("button", { name: "Bu cihazı yeniden bağla" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Bildirim işlemi tamamlanamadı.");
    expect(subscription.unsubscribe).not.toHaveBeenCalled();
    expect(registration.pushManager.subscribe).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Bu cihazı yeniden bağla" })).toBeEnabled();
  });

  it("bounds a request including a stalled response body to 12 seconds", async () => {
    browser();
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockImplementation(async (_url, options) => ({
      ok: true,
      status: 200,
      json: () => new Promise((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      }),
    } as Response)));
    render(<PushNotificationSettings />);
    await act(() => vi.advanceTimersByTimeAsync(12_000));
    expect(screen.getByRole("alert")).toHaveTextContent("Telefon bildirimi durumuna şu anda ulaşılamıyor.");
    expect(screen.getByRole("button", { name: "Durumu yenile" })).toBeEnabled();
    expect(screen.queryByText("Telefon bildirimi durumu yükleniyor…")).not.toBeInTheDocument();
  });

  it("uses the real server test route and does not claim delivery to the phone", async () => {
    browser("granted", true);
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ ...settings, device }))
      .mockResolvedValueOnce(json({ status: "accepted" }, 202));
    vi.stubGlobal("fetch", fetchMock);
    render(<PushNotificationSettings />);
    fireEvent.click(await screen.findByRole("button", { name: "Deneme bildirimi gönder" }));
    expect(await screen.findByText(/Deneme bildirimi için gönderim isteği alındı/u)).toBeVisible();
    expect(fetchMock).toHaveBeenLastCalledWith("/api/settings/push/test", expect.objectContaining({ method: "POST", body: "{}", credentials: "same-origin" }));
  });

  it("bounds waiting for a missing service worker without registering a second worker", async () => {
    browser("granted");
    const register = vi.fn();
    vi.stubGlobal("navigator", {
      userAgent: "Android",
      serviceWorker: { getRegistration: vi.fn().mockResolvedValue(undefined), ready: new Promise(() => {}), register },
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json(settings)));
    render(<PushNotificationSettings />);
    const enable = await screen.findByRole("button", { name: "Bu cihazda bildirimleri aç" });
    vi.useFakeTimers();
    fireEvent.click(enable);
    await act(() => vi.advanceTimersByTimeAsync(4_000));
    expect(screen.getByRole("alert")).toHaveTextContent("Telefon bildirimleri henüz hazır değil.");
    expect(screen.getByRole("button", { name: "Bu cihazda bildirimleri aç" })).toBeEnabled();
    expect(register).not.toHaveBeenCalled();
  });

  it("revokes the server device before unsubscribing and clears active controls", async () => {
    const { subscription } = browser("granted", true);
    let confirmRevocation: ((response: Response) => void) | undefined;
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ ...settings, device }))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { confirmRevocation = resolve; }));
    vi.stubGlobal("fetch", fetchMock);
    render(<PushNotificationSettings />);
    fireEvent.click(await screen.findByRole("button", { name: "Bu cihazda kapat" }));
    expect(subscription.unsubscribe).not.toHaveBeenCalled();
    confirmRevocation?.(json({ status: "revoked" }));
    await waitFor(() => expect(subscription.unsubscribe).toHaveBeenCalledOnce());
    expect(screen.getByText("Bu cihaz henüz bağlı değil.")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Deneme bildirimi gönder" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Bu cihazda bildirimleri aç" })).toBeEnabled();
  });

  it("reloads server binding after switching workspaces without silently rebinding", async () => {
    browser("granted", true);
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ ...settings, device }))
      .mockResolvedValueOnce(json(settings));
    vi.stubGlobal("fetch", fetchMock);
    const { rerender } = render(<WorkspaceProvider workspace={{ code: "default", displayName: "Birinci" }}><PushNotificationSettings /></WorkspaceProvider>);
    expect(await screen.findByText("Bu cihaz bağlı.")).toBeVisible();
    rerender(<WorkspaceProvider workspace={{ code: "ikinci", displayName: "İkinci" }}><PushNotificationSettings /></WorkspaceProvider>);
    expect(await screen.findByText("Bu cihaz henüz bağlı değil.")).toBeVisible();
    expect(screen.getByText(/İkinci için telefon bildirimlerini/u)).toBeVisible();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.every(([, options]) => options?.method !== "POST")).toBe(true);
  });
});
