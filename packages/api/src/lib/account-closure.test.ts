import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  rows: [] as Array<{ id: string; action: string; resourceId: string; details: unknown }>,
  findMany: vi.fn(),
  count: vi.fn(),
  findFirst: vi.fn(),
}));
vi.mock("./db", () => ({ prisma: { activityLog: { findMany: h.findMany }, user: { count: h.count, findFirst: h.findFirst } } }));
vi.mock("../config/env", () => ({ env: { JWT_SECRET: "unit-test-secret-of-32-characters!!" } }));

import jwt from "jsonwebtoken";
import { NOTIFICATION_LOCALES } from "./notificationLocale";
import { ACCOUNT_CLOSED, accountClosedMessage, accountClosedMessageFor } from "./account-closure-copy";
import { activeClosures, CLOSED_ACTION, closedAccountMay, closureOfWork, isAccountClosed, REOPENED_ACTION } from "./account-closure";
import { accountClosedError, closedAccountPass, refuseSessionOfClosedAccount } from "./account-closure-pass";
import { authMiddleware } from "../middleware/auth";
import { errorHandler } from "../middleware/error";

const closed = (id: string, userId: string) => ({ id, action: CLOSED_ACTION, resourceId: userId, details: { reference: "SUP-1" } });
const reopened = (id: string, userId: string, releases: unknown) => ({ id, action: REOPENED_ACTION, resourceId: userId, details: { releases } });

function response() {
  const res = { locals: {} as Record<string, unknown>, status: vi.fn(), json: vi.fn(), setHeader: vi.fn(), set: vi.fn() };
  res.status.mockReturnValue(res);
  res.json.mockReturnValue(res);
  return res;
}

beforeEach(() => {
  vi.stubEnv("ACCOUNT_CLOSURE", "true");
  h.rows = [];
  h.findMany.mockReset().mockImplementation(async () => h.rows);
  h.count.mockReset().mockResolvedValue(1);
  h.findFirst.mockReset().mockResolvedValue({ id: "u1", tenantId: "t1", role: "MEMBER" });
});
afterEach(() => vi.unstubAllEnvs());

describe("the ledger", () => {
  it("a closing holds until a reopening of the same person names it", async () => {
    const read = async () => [...await activeClosures({ activityLog: { findMany: h.findMany } }, "t1")];
    h.rows = [closed("c1", "u1"), closed("c2", "u2")];
    expect(await read()).toEqual([["u1", "c1"], ["u2", "c2"]]);
    // Order does not matter; a reopening of someone else, or a damaged one, releases nothing.
    h.rows = [reopened("r1", "u1", ["c1"]), closed("c1", "u1"), closed("c2", "u2"), reopened("r2", "u1", ["c2"]), reopened("r3", "u2", "c2")];
    expect(await read()).toEqual([["u2", "c2"]]);
    h.rows = [...h.rows, closed("c3", "u1")];
    expect(await read()).toEqual([["u2", "c2"], ["u1", "c3"]]);
    expect(h.findMany.mock.calls[0][0].where).toMatchObject({ tenantId: "t1", resource: "user" });
  });

  it("reads nothing while the switch is off", async () => {
    vi.stubEnv("ACCOUNT_CLOSURE", "");
    h.rows = [closed("c1", "u1")];
    expect(await isAccountClosed("t1", "u1")).toBe(false);
    expect(await closureOfWork("t1", "u1")).toBeNull();
    await refuseSessionOfClosedAccount({ userId: "u1", tenantId: "t1", role: "OWNER" });
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it("stops the person's work, and all work once nobody is open", async () => {
    h.rows = [closed("c1", "u1")];
    expect(await closureOfWork("t1", "u1")).toBe("c1");
    expect(await closureOfWork("t1", "u2")).toBeNull();
    expect(await closureOfWork("t1")).toBeNull();
    h.count.mockResolvedValue(0);
    expect(await closureOfWork("t1")).toBe("c1");
    expect(h.count.mock.calls[0][0].where).toEqual({ tenantId: "t1", id: { notIn: ["u1"] } });
  });
});

describe("the sentence", () => {
  it("is there in every language, names 18 and says nothing about the person's age", () => {
    const all = NOTIFICATION_LOCALES.map(accountClosedMessage);
    expect(new Set(all).size).toBe(NOTIFICATION_LOCALES.length);
    for (const text of all) expect(text.match(/\d+/g)).toEqual(["18"]);
    expect(accountClosedMessageFor("tr-TR,tr;q=0.9")).toBe(accountClosedMessage("tr"));
    expect(accountClosedMessageFor(undefined)).toBe(accountClosedMessage("en"));
  });

  it("the error handler answers in the language of the request and keeps the pass", () => {
    const res = response();
    errorHandler(accountClosedError("pass"), { headers: { "accept-language": "tr" } } as never, res as never, vi.fn());
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json.mock.calls[0][0]).toMatchObject({ code: ACCOUNT_CLOSED, error: accountClosedMessage("tr"), details: { closedAccountToken: "pass" } });
  });
});

describe("requests", () => {
  const sign = (extra: object = {}) => jwt.sign({ userId: "u1", tenantId: "t1", role: "OWNER", ...extra }, "unit-test-secret-of-32-characters!!");
  async function ask(token: string, marked = false) {
    const res = response();
    const next = vi.fn();
    closedAccountMay("GET /me/export")({ method: "GET", path: marked ? "/me/export" : "/me" } as never, res as never, vi.fn());
    await authMiddleware({ headers: { authorization: `Bearer ${token}` }, method: "GET", cookies: {} } as never, res as never, next);
    return { status: res.status.mock.calls[0]?.[0] ?? null, passed: next.mock.calls.length === 1 };
  }

  it("refuses a session of a closed account except on a marked route", async () => {
    h.rows = [closed("c1", "u1")];
    expect(await ask(sign())).toEqual({ status: 403, passed: false });
    expect(await ask(sign(), true)).toEqual({ status: null, passed: true });
    h.rows = [];
    expect(await ask(sign())).toEqual({ status: null, passed: true });
  });

  it("refuses to guess when the state cannot be read", async () => {
    h.findMany.mockRejectedValue(new Error("down"));
    expect(await ask(sign())).toEqual({ status: 503, passed: false });
  });

  it("the pass opens a marked route only, with the switch on or off", async () => {
    h.rows = [closed("c1", "u1")];
    const refusal = await refuseSessionOfClosedAccount({ userId: "u1", tenantId: "t1", role: "OWNER" }).catch((err) => err);
    const pass = closedAccountPass(refusal).closedAccountToken;
    for (const flag of ["true", "false"]) {
      vi.stubEnv("ACCOUNT_CLOSURE", flag);
      expect(await ask(pass)).toEqual({ status: 403, passed: false });
      expect(await ask(pass, true)).toEqual({ status: null, passed: true });
    }
    const other = new Error("other");
    expect(() => closedAccountPass(other)).toThrow(other);
  });
});
