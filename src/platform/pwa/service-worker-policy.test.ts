import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";

import { serviceWorkerSource } from "@/platform/pwa/service-worker-source";

const origin = "https://portal.example";

async function installWorker(supportsStaticRouting: boolean) {
  const listeners = new Map<string, (event: unknown) => void>();
  const addAll = vi.fn<(requests: Request[]) => Promise<void>>().mockResolvedValue(undefined);
  const open = vi.fn(async () => ({ addAll }));
  const addRoutes = vi.fn();
  const waitUntil = vi.fn<(completion: Promise<unknown>) => void>();
  vm.runInNewContext(serviceWorkerSource, {
    self: {
      location: { origin },
      addEventListener: (name: string, handler: (event: unknown) => void) => listeners.set(name, handler),
      skipWaiting: vi.fn(),
    },
    caches: { open },
    Request: class extends Request {
      constructor(path: string, init: RequestInit) {
        super(new URL(path, origin), init);
      }
    },
  });
  listeners.get("install")!({ waitUntil, addRoutes: supportsStaticRouting ? addRoutes : undefined });
  await Promise.all(waitUntil.mock.calls.map(([completion]) => completion));
  return { addAll, addRoutes, open };
}

describe("service worker cache policy", () => {
  const source = serviceWorkerSource;

  it.each([true, false])("only precaches safe static files when static routing support is %s", async (supportsStaticRouting) => {
    const { addAll, open } = await installWorker(supportsStaticRouting);
    expect(open).toHaveBeenCalledWith("portal-pusula-static-v2");
    expect(addAll).toHaveBeenCalledOnce();
    expect(addAll.mock.calls[0][0].map((request) => new URL(request.url).pathname)).toEqual([
      "/offline-v1.html",
      "/icons/portal-pusula-192-v1.png",
      "/icons/portal-pusula-512-v1.png",
      "/icons/portal-pusula-maskable-512-v1.png",
    ]);
  });

  it("routes sign-in and sales directly and only races read-only landing navigations", async () => {
    const { addRoutes } = await installWorker(true);
    expect(addRoutes).toHaveBeenCalledOnce();
    const routes = addRoutes.mock.calls[0][0];
    expect(routes).toEqual(expect.arrayContaining(["/", "/giris", "/api/auth/*", "/_next/static/*", "/api/sales"].map((pathname) => ({
      condition: { urlPattern: { baseURL: origin, pathname } },
      source: "network",
    }))));
    expect(routes).toContainEqual({
      condition: { urlPattern: { baseURL: origin, pathname: "/finans/*" }, requestMethod: "GET", requestMode: "navigate" },
      source: "race-network-and-fetch-handler",
    });
    for (const route of routes.filter((rule: { source: string }) => rule.source === "race-network-and-fetch-handler")) {
      expect(route.condition).toMatchObject({ requestMethod: "GET", requestMode: "navigate" });
    }
  });

  it("never stores navigation, API, auth or business responses", () => {
    expect(source).toContain('request.mode === "navigate"');
    expect(source).toContain('fetch(request, { cache: "no-store", signal: controller.signal })');
    expect(source).not.toContain("cache.put");
    expect(source).not.toMatch(/localStorage|indexedDB|pushManager|sync\.register/);
  });
});
