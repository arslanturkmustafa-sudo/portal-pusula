import { PORTAL_ROUTE_ROOTS } from "../navigation/portal-return-path";

const navigationRacePaths = [
  "/satis",
  ...PORTAL_ROUTE_ROOTS.flatMap((root) => [root, `${root}/*`]),
];

export const serviceWorkerSource = `const CACHE_PREFIX = "portal-pusula-static-";
const CACHE_NAME = \`\${CACHE_PREFIX}v2\`;
const STATIC_ALLOWLIST = [
  "/offline-v1.html",
  "/icons/portal-pusula-192-v1.png",
  "/icons/portal-pusula-512-v1.png",
  "/icons/portal-pusula-maskable-512-v1.png",
];
const NAVIGATION_RACE_PATHS = ${JSON.stringify(navigationRacePaths)};
const supportsStaticRouting = typeof InstallEvent !== "undefined" &&
  typeof InstallEvent.prototype.addRoutes === "function";

function usesNavigationRace(pathname) {
  return supportsStaticRouting && NAVIGATION_RACE_PATHS.some((pattern) =>
    pattern.endsWith("/*") ? pathname.startsWith(pattern.slice(0, -1)) : pathname === pattern,
  );
}

// Deadlines also cover JSON body transfer. Business responses stay in memory
// only and are never written to Cache Storage.
async function fetchWithinDeadline(request, timeoutMs, readJson = false) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  request.signal.addEventListener("abort", cancel, { once: true });
  if (request.signal.aborted) cancel();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new DOMException("Connection timed out", "TimeoutError"));
      controller.abort();
    }, timeoutMs);
  });
  try {
    const network = (async () => {
      const response = await fetch(request, { cache: "no-store", signal: controller.signal });
      if (!readJson || response.body === null || !response.headers.get("content-type")?.includes("application/json")) {
        return response;
      }
      const body = await response.arrayBuffer();
      const headers = new Headers(response.headers);
      headers.delete("content-encoding");
      headers.delete("content-length");
      headers.set("Cache-Control", "private, no-store, max-age=0");
      return new Response(body, { status: response.status, statusText: response.statusText, headers });
    })();
    return await Promise.race([network, deadline]);
  } finally {
    clearTimeout(timer);
    request.signal.removeEventListener("abort", cancel);
  }
}

self.addEventListener("install", (event) => {
  if (typeof event.addRoutes === "function") {
    const baseURL = self.location.origin;
    // Sign-in, its assets, and sales requests can start without the worker.
    const directRoutes = ["/", "/giris", "/api/auth/*", "/_next/static/*", "/api/sales"].map((pathname) => ({
      condition: { urlPattern: { baseURL, pathname } },
      source: "network",
    }));
    // Redirect destinations retain the offline page when the network fails.
    const navigationRoutes = NAVIGATION_RACE_PATHS.map((pathname) => ({
      condition: { urlPattern: { baseURL, pathname }, requestMethod: "GET", requestMode: "navigate" },
      source: "race-network-and-fetch-handler",
    }));
    event.addRoutes([...directRoutes, ...navigationRoutes]);
  }
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      cache.addAll(STATIC_ALLOWLIST.map((path) => new Request(path, { cache: "reload" }))),
    ),
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
            .map((key) => caches.delete(key)),
        ),
      ),
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);

  if (request.method !== "GET" || url.origin !== self.location.origin) {
    return;
  }

  if (STATIC_ALLOWLIST.includes(url.pathname) && url.search === "") {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const cached = await cache.match(url.pathname);
        return cached ?? fetch(request);
      }),
    );
    return;
  }

  if (request.mode === "navigate") {
    // Let Chromium finish the network race before showing the offline page.
    // Forward the original request so the worker can reuse the browser's fetch.
    const network = usesNavigationRace(url.pathname)
      ? fetch(request)
      : fetchWithinDeadline(request, 15000);
    event.respondWith(
      network.catch(async () => {
        const cache = await caches.open(CACHE_NAME);
        const offline = await cache.match("/offline-v1.html");
        return offline ?? Response.error();
      }),
    );
    return;
  }

  if (url.pathname.startsWith("/api/") && !url.pathname.startsWith("/api/health/")) {
    let network = fetchWithinDeadline(request, 20000, true);
    if (url.pathname === "/api/finance/expenses") {
      // The read can be repeated once if response transfer stalls.
      network = network.catch((error) => {
        if (error.name !== "TimeoutError" || request.signal.aborted) throw error;
        return fetchWithinDeadline(request, 20000, true);
      });
    }
    event.respondWith(network.catch((error) => {
      if (error.name !== "TimeoutError") throw error;
      return Response.json(
        { status: "service_unavailable" },
        { status: 504, headers: { "Cache-Control": "private, no-store, max-age=0" } },
      );
    }));
  }
});

function notificationTarget(value) {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//")) return null;
  try {
    const target = new URL(value, self.location.origin);
    if (target.origin !== self.location.origin || !["/gunluk-plan", "/gunum", "/ayarlar"].includes(target.pathname)) return null;
    return target.href;
  } catch { return null; }
}

self.addEventListener("push", (event) => {
  event.waitUntil((async () => {
    let message;
    try { message = event.data?.json(); } catch { return; }
    if (!message || typeof message.title !== "string" || typeof message.body !== "string" ||
        typeof message.tag !== "string" || message.title.length > 100 || message.body.length > 300 || message.tag.length > 191) return;
    const target = notificationTarget(message.url);
    const rawExpiry = message.expiresAtUtc;
    const expiry = typeof rawExpiry === "string" ? Date.parse(rawExpiry.includes("T") ? rawExpiry : rawExpiry.replace(" ", "T").slice(0, 23) + "Z") : NaN;
    if (!target || !Number.isFinite(expiry) || expiry <= Date.now()) return;
    await self.registration.showNotification(message.title, {
      body: message.body,
      tag: message.tag,
      renotify: false,
      icon: "/icons/portal-pusula-192-v1.png",
      badge: "/icons/portal-pusula-192-v1.png",
      data: { url: new URL(target).pathname + new URL(target).search, expiresAt: expiry },
    });
  })());
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const target = notificationTarget(event.notification.data?.url);
    if (!target) return;
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const existing = windows.find((client) => new URL(client.url).origin === self.location.origin);
    if (existing) {
      await existing.navigate(target);
      await existing.focus();
      return;
    }
    await self.clients.openWindow(target);
  })());
});
`;
