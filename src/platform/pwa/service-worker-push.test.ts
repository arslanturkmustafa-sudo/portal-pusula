import vm from "node:vm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { serviceWorkerSource } from "./service-worker-source";

function worker() {
  const handlers = new Map<string, (event: unknown) => void>();
  const showNotification = vi.fn().mockResolvedValue(undefined);
  const openWindow = vi.fn().mockResolvedValue(undefined);
  const clients = { matchAll: vi.fn().mockResolvedValue([]), openWindow };
  vm.runInNewContext(serviceWorkerSource, {
    URL, Date, setTimeout, clearTimeout,
    self: { location: { origin: "https://portal.example" }, addEventListener: (type: string, fn: (event: unknown) => void) => handlers.set(type, fn), registration: { showNotification }, clients },
  });
  async function dispatch(type: string, extra: object) {
    let completion: Promise<unknown> | undefined;
    handlers.get(type)?.({ ...extra, waitUntil: (promise: Promise<unknown>) => { completion = promise; } });
    await completion;
  }
  return { dispatch, showNotification, openWindow, clients };
}

const message = { title: "Program hatırlatması", body: "Yaklaşan program", url: "/gunluk-plan?date=2026-11-14", tag: "visit-stable-id", expiresAtUtc: "2099-11-14T07:30:00.000Z" };

describe("service worker phone notifications", () => {
  beforeEach(() => vi.clearAllMocks());
  it("shows a push without a page and uses a stable non-realerting tag", async () => {
    const sw = worker();
    await sw.dispatch("push", { data: { json: () => message } });
    expect(sw.showNotification).toHaveBeenCalledWith(message.title, expect.objectContaining({ tag: message.tag, renotify: false, data: expect.objectContaining({ url: message.url }) }));
  });
  it("ignores expired, malformed and external-target notifications", async () => {
    const sw = worker();
    for (const data of [{ ...message, expiresAtUtc: "2000-01-01T00:00:00Z" }, { ...message, url: "https://evil.example" }, { ...message, url: "//evil.example/gunum" }, { ...message, expiresAtUtc: 42 }]) {
      await sw.dispatch("push", { data: { json: () => data } });
    }
    await sw.dispatch("push", { data: { json: () => { throw new Error("malformed"); } } });
    expect(sw.showNotification).not.toHaveBeenCalled();
  });
  it("opens the protected same-origin schedule when clicked", async () => {
    const sw = worker();
    const close = vi.fn();
    await sw.dispatch("notificationclick", { notification: { close, data: { url: message.url } } });
    expect(close).toHaveBeenCalledOnce();
    expect(sw.openWindow).toHaveBeenCalledWith("https://portal.example" + message.url);
    await sw.dispatch("notificationclick", { notification: { close, data: { url: "https://evil.example" } } });
    expect(sw.openWindow).toHaveBeenCalledTimes(1);
  });
});
