import { describe, expect, it } from "vitest";

import {
  createAccountSessionToken,
  createSessionToken,
  parseSessionToken,
  REMEMBERED_SESSION_TTL_SECONDS,
  sessionCookieOptions,
  SESSION_TTL_SECONDS,
  verifySessionToken,
} from "@/platform/auth/session";

describe("admin session token", () => {
  it("accepts an intact token and rejects tampering or expiry", () => {
    const secret = "AbcdEFgh12345678";
    const now = Date.UTC(2026, 8, 1, 9, 0, 0);
    const token = createSessionToken(secret, now);

    expect(verifySessionToken(token, secret, now + 1_000)).toBe(true);
    expect(verifySessionToken(token + "x", secret, now + 1_000)).toBe(false);
    expect(verifySessionToken(token, "ZbcdEFgh12345678", now + 1_000)).toBe(false);
    expect(
      verifySessionToken(token, secret, now + (SESSION_TTL_SECONDS + 1) * 1_000),
    ).toBe(false);
  });

  it("carries canonical account identity and credential version in v2", () => {
    const secret = "AbcdEFgh12345678";
    const now = Date.UTC(2026, 8, 1, 9, 0, 0);
    const accountId = "11111111-1111-4111-8111-111111111111";
    const token = createAccountSessionToken(secret, accountId, 3, now);

    expect(parseSessionToken(token, secret, now + 1_000)).toEqual({
      accountId,
      credentialVersion: 3,
      kind: "account",
    });
    expect(parseSessionToken(token.replace(".3.", ".4."), secret, now + 1_000)).toBeNull();
  });

  it("parses v1 only as a bounded transition session", () => {
    const secret = "AbcdEFgh12345678";
    const now = Date.UTC(2026, 8, 1, 9, 0, 0);

    expect(parseSessionToken(createSessionToken(secret, now), secret, now)).toEqual({
      kind: "legacy",
    });
  });

  it.each([undefined, "alpha"])("expires a remembered account session after 30 days (workspace %s)", (workspaceCode) => {
    const secret = "AbcdEFgh12345678";
    const now = Date.UTC(2026, 8, 1, 9, 0, 0);
    const accountId = "11111111-1111-4111-8111-111111111111";
    const standard = createAccountSessionToken(secret, accountId, 3, now, workspaceCode);
    const remembered = createAccountSessionToken(secret, accountId, 3, now, workspaceCode, true);
    const standardExpiry = now + SESSION_TTL_SECONDS * 1_000;
    const rememberedExpiry = now + REMEMBERED_SESSION_TTL_SECONDS * 1_000;

    expect(parseSessionToken(standard, secret, standardExpiry)).toBeNull();
    expect(parseSessionToken(remembered, secret, standardExpiry)).toEqual({
      accountId,
      credentialVersion: 3,
      kind: "account",
      ...(workspaceCode ? { workspaceCode } : {}),
    });
    expect(verifySessionToken(remembered, secret, rememberedExpiry - 1_000)).toBe(true);
    expect(verifySessionToken(remembered, secret, rememberedExpiry)).toBe(false);
    expect(sessionCookieOptions(true, true)).toMatchObject({
      httpOnly: true,
      maxAge: REMEMBERED_SESSION_TTL_SECONDS,
      path: "/",
      sameSite: "lax",
      secure: true,
    });
  });
});
