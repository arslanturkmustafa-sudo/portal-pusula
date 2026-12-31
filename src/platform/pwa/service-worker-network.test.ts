// @vitest-environment node
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";

import { serviceWorkerSource } from "@/platform/pwa/service-worker-source";

function worker(supportsStaticRouting = false) {
  const handlers = new Map<string, (event: unknown) => void>();
  const offline = new Response("Bağlantı bekleniyor. Yeniden dene", {
    headers: { "Content-Type": "text/html" },
  });
  const cache = { match: vi.fn(async () => offline) };
  const caches = { open: vi.fn(async () => cache) };
  const fetch = vi.fn<typeof globalThis.fetch>();
  vm.runInNewContext(serviceWorkerSource, {
    self: {
      location: { origin: "https://portal.example" },
      addEventListener: (name: string, handler: (event: unknown) => void) => handlers.set(name, handler),
    },
    caches, fetch, URL, Headers, Response, AbortController, DOMException,
    InstallEvent: supportsStaticRouting ? class { addRoutes() {} } : undefined,
    setTimeout, clearTimeout,
  });
  function request(path: string, mode = "cors", method = "GET") {
    const respondWith = vi.fn();
    handlers.get("fetch")!({
      request: { url: new URL(path, "https://portal.example").href, mode, method, signal: new AbortController().signal },
      respondWith,
    });
    return respondWith.mock.calls[0]?.[0] as Promise<Response> | undefined;
  }
  return { fetch, caches, cache, request };
}

afterEach(() => vi.useRealTimers());

describe("service worker connection recovery", () => {
  it("replaces a stalled navigation with the neutral cached retry page", async () => {
    vi.useFakeTimers();
    const app = worker();
    app.fetch.mockImplementation(() => new Promise(() => {}));
    const response = app.request("/satis", "navigate")!;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await (await response).text()).toContain("Yeniden dene");
    expect(app.fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(app.cache.match).toHaveBeenCalledWith("/offline-v1.html");
  });

  it("returns fresh navigation and releases its deadline", async () => {
    vi.useFakeTimers();
    const app = worker();
    app.fetch.mockResolvedValue(new Response("fresh page"));
    expect(await (await app.request("/satis", "navigate")!).text()).toBe("fresh page");
    expect(app.caches.open).not.toHaveBeenCalled();
    expect(app.fetch.mock.calls[0][1]?.cache).toBe("no-store");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits for the original network response on a slow raced expense navigation", async () => {
    vi.useFakeTimers();
    const app = worker(true);
    app.fetch.mockImplementation(() => new Promise((resolve) => {
      setTimeout(() => resolve(new Response("Gider ekle")), 17_000);
    }));
    const response = app.request("/finans/giderler?action=create", "navigate")!;
    await vi.advanceTimersByTimeAsync(17_000);
    expect(await (await response).text()).toBe("Gider ekle");
    expect(app.fetch.mock.calls[0]).toHaveLength(1);
    expect(app.caches.open).not.toHaveBeenCalled();
  });

  it("still shows the offline page when a raced navigation loses its connection", async () => {
    const app = worker(true);
    app.fetch.mockRejectedValue(new TypeError("Failed to fetch"));
    const response = await app.request("/finans/giderler?action=create", "navigate");
    expect(await response?.text()).toContain("Yeniden dene");
    expect(app.cache.match).toHaveBeenCalledWith("/offline-v1.html");
  });

  it("bounds a JSON body that stalls after response headers", async () => {
    vi.useFakeTimers();
    const app = worker();
    app.fetch.mockResolvedValue(new Response(new ReadableStream(), {
      headers: { "Content-Type": "application/json" },
    }));
    const response = app.request("/api/sales")!;
    await vi.advanceTimersByTimeAsync(20_000);
    const result = await response;
    expect(result.status).toBe(504);
    expect(await result.json()).toEqual({ status: "service_unavailable" });
    expect(result.headers.get("cache-control")).toContain("no-store");
    expect(app.caches.open).not.toHaveBeenCalled();
    expect(app.fetch).toHaveBeenCalledTimes(1);
  });

  it("retries a stalled expense read once without using the cache", async () => {
    vi.useFakeTimers();
    const app = worker(true);
    app.fetch.mockResolvedValueOnce(new Response(new ReadableStream(), {
      headers: { "Content-Type": "application/json" },
    }));
    app.fetch.mockResolvedValueOnce(Response.json({ expenses: [] }));
    const response = app.request("/api/finance/expenses?month=2026-11")!;
    await vi.advanceTimersByTimeAsync(20_000);
    const result = await response;
    expect(await result.json()).toEqual({ expenses: [] });
    expect(result.headers.get("cache-control")).toContain("no-store");
    expect(app.fetch).toHaveBeenCalledTimes(2);
    expect(app.caches.open).not.toHaveBeenCalled();
  });

  it("returns 504 when both expense read attempts stall and leaves expense writes alone", async () => {
    vi.useFakeTimers();
    const app = worker(true);
    app.fetch.mockImplementation(() => new Promise(() => {}));
    expect(app.request("/api/finance/expenses", "cors", "POST")).toBeUndefined();
    const response = app.request("/api/finance/expenses")!;
    await vi.advanceTimersByTimeAsync(40_000);
    expect((await response).status).toBe(504);
    expect(app.fetch).toHaveBeenCalledTimes(2);
  });

  it("preserves authentication failures without caching private JSON", async () => {
    const app = worker();
    app.fetch.mockResolvedValue(Response.json({ status: "unauthenticated" }, {
      status: 401,
      headers: { "Content-Encoding": "br", "Content-Length": "42" },
    }));
    const response = await app.request("/api/sales")!;
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ status: "unauthenticated" });
    expect(response.headers.get("content-encoding")).toBeNull();
    expect(response.headers.get("content-length")).toBeNull();
    expect(app.caches.open).not.toHaveBeenCalled();
  });

  it("leaves writes, external requests, health probes and static chunks alone", () => {
    const app = worker();
    expect(app.request("/api/sales", "cors", "POST")).toBeUndefined();
    expect(app.request("https://other.example/api/sales")).toBeUndefined();
    expect(app.request("/api/health/live")).toBeUndefined();
    expect(app.request("/_next/static/chunks/app.js")).toBeUndefined();
    expect(app.fetch).not.toHaveBeenCalled();
  });

  it("preserves empty and streaming download responses", async () => {
    const app = worker();
    const empty = new Response(null, { status: 204, headers: { "Content-Type": "application/json" } });
    app.fetch.mockResolvedValueOnce(empty);
    expect(await app.request("/api/sales")!).toBe(empty);
    const download = new Response("document", { headers: { "Content-Type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document" } });
    app.fetch.mockResolvedValueOnce(download);
    expect(await app.request("/api/sales?format=docx")!).toBe(download);
  });

  it("propagates offline API failures without presenting old business data", async () => {
    const app = worker();
    app.fetch.mockRejectedValue(new TypeError("Failed to fetch"));
    await expect(app.request("/api/sales")!).rejects.toThrow("Failed to fetch");
    expect(app.caches.open).not.toHaveBeenCalled();
  });
});
