import assert from "node:assert/strict";
import { afterEach, mock, test } from "node:test";

import worker from "./worker.mjs";

const token = "a".repeat(43);
const environment = { CRON_BEARER_TOKEN: token };

afterEach(() => mock.restoreAll());

test("scheduled invocation sends only an empty authenticated POST to the fixed portal", async () => {
  const fetchMock = mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "https://portal.muhendiskafasi.com.tr/api/internal/cron/dispatch");
    assert.equal(options.method, "POST");
    assert.deepEqual(options.headers, { Authorization: `Bearer ${token}`, "Cache-Control": "no-store" });
    assert.equal(new Headers(options.headers).has("Cookie"), false);
    assert.equal(new Headers(options.headers).has("Content-Type"), false);
    assert.equal(Object.hasOwn(options, "credentials"), false);
    assert.equal(options.redirect, "manual");
    assert.equal(Object.hasOwn(options, "cache"), false);
    assert.equal(options.body, undefined);
    assert.equal(options.signal instanceof AbortSignal, true);
    assert.equal(options.signal.aborted, false);
    return new Response(null, { status: 202 });
  });
  await worker.scheduled({}, environment);
  assert.equal(fetchMock.mock.callCount(), 1);
});

test("public HTTP calls never dispatch, regardless of method or supplied credentials", async () => {
  const fetchMock = mock.method(globalThis, "fetch", async () => { throw new Error("must_not_dispatch"); });
  for (const method of ["GET", "POST", "DELETE"]) {
    const response = await worker.fetch(new Request("https://scheduler.example.com/?run=true", {
      method, headers: { Authorization: `Bearer ${token}` },
    }), environment);
    assert.equal(response.status, 404);
    assert.equal(await response.text(), "");
    assert.equal(response.headers.get("Cache-Control"), "no-store");
  }
  assert.equal(fetchMock.mock.callCount(), 0);
});

test("missing or malformed secret fails without making a request or exposing its value", async () => {
  const fetchMock = mock.method(globalThis, "fetch", async () => { throw new Error("must_not_dispatch"); });
  for (const secret of [undefined, "", "bad-secret", `${token}\n`]) {
    await assert.rejects(worker.scheduled({}, { CRON_BEARER_TOKEN: secret }), {
      message: "Notification scheduler configuration is invalid.",
    });
  }
  assert.equal(fetchMock.mock.callCount(), 0);
});

test("non-202 responses surface a failure without reading or exposing response bodies", async () => {
  for (const status of [200, 301, 401, 404, 429, 503]) {
    const response = new Response("sensitive-provider-details", { status });
    const textMock = mock.method(response, "text", async () => { throw new Error("must_not_read"); });
    mock.method(globalThis, "fetch", async () => response);
    await assert.rejects(worker.scheduled({}, environment), { message: `Notification dispatch was not accepted (HTTP ${status}).` });
    assert.equal(textMock.mock.callCount(), 0);
  }
});

test("redirect responses fail without following their location or forwarding credentials", async () => {
  const fetchMock = mock.method(globalThis, "fetch", async (_url, options) => {
    assert.equal(options.redirect, "manual");
    return new Response(null, { status: 302, headers: { Location: "https://other.example/receive" } });
  });
  await assert.rejects(worker.scheduled({}, environment), { message: "Notification dispatch was not accepted (HTTP 302)." });
  assert.equal(fetchMock.mock.callCount(), 1);
});

test("network failure details are not leaked", async () => {
  mock.method(globalThis, "fetch", async (_url, options) => {
    assert.equal(options.redirect, "manual");
    throw new TypeError(`network error with ${token}`);
  });
  await assert.rejects(worker.scheduled({}, environment), { message: "Notification dispatch failed (TypeError/request_failed)." });
});

test("the outbound request has an absolute 170-second timeout and reports a safe timeout label", async () => {
  const timeoutMock = mock.method(AbortSignal, "timeout", (duration) => {
    assert.equal(duration, 170_000);
    return AbortSignal.abort(new DOMException("timed out", "TimeoutError"));
  });
  mock.method(globalThis, "fetch", async (_url, options) => {
    assert.equal(options.signal.aborted, true);
    throw options.signal.reason;
  });
  await assert.rejects(worker.scheduled({}, environment), { message: "Notification dispatch failed (TimeoutError/timeout)." });
  assert.equal(timeoutMock.mock.callCount(), 1);
});

test("known runtime failures expose only allowlisted names and static compatibility codes", async () => {
  for (const [message, expected] of [
    ["The 'cache' field on RequestInitializerDict is not implemented", "cache_unsupported"],
    ["Unsupported redirect mode: error", "redirect_unsupported"],
    ["credentials field is not supported", "credentials_unsupported"],
    ["AbortSignal is not defined", "abort_signal_unsupported"],
    ["AbortSignal.timeout is not a function", "abort_signal_unsupported"],
  ]) {
    mock.method(globalThis, "fetch", async () => { throw new TypeError(`${message}; secret=${token}; https://private.example/path`); });
    await assert.rejects(worker.scheduled({}, environment), {
      message: `Notification dispatch failed (TypeError/${expected}).`,
    });
  }
});

test("arbitrary error names, values and messages cannot leak into diagnostics", async () => {
  for (const failure of [
    { name: `PrivateError-${token}`, message: "https://private.example/path" },
    token,
    { get name() { throw new Error(token); } },
  ]) {
    mock.method(globalThis, "fetch", async () => { throw failure; });
    await assert.rejects(worker.scheduled({}, environment), {
      message: "Notification dispatch failed (UnknownError/request_failed).",
    });
  }
});
