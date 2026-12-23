import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClosedAccountPanel } from "../components/ClosedAccountPanel";
import { API_BASE, apiFetch, ApiRequestError } from "./api";
import { closedAccountPass, deleteClosedAccount, downloadClosedAccountData } from "./closed-account";
import { useAppStore } from "./store";

const MESSAGES = join(__dirname, "../messages");
const messages = (locale: string) => JSON.parse(readFileSync(join(MESSAGES, `${locale}.json`), "utf8"));
const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
const PASS = `${b64({ alg: "HS256" })}.${b64({ userId: "u1", tenantId: "t1", typ: "closed_account" })}.sig`;

const part = (page: number, nextCursor: string | null) => ({
  exportedAt: "2026-12-23T00:00:00.000Z",
  profile: { id: "u1" }, tenant: { id: "t1" }, notificationPreferences: null, skillPublisher: null,
  companyMemberships: [], approvalDecisions: [], ownedRuns: [], devices: [], activity: [],
  subscription: { storeSubscriptions: [] },
  exportLimits: { perList: 1000, truncatedLists: nextCursor ? ["activity"] : [], page, nextCursor },
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const fetchMock = vi.fn();

const click = vi.fn();
const link = { href: "", download: "", click, remove: () => {} };

beforeEach(() => {
  fetchMock.mockReset();
  click.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("document", { cookie: "", createElement: () => link, body: { appendChild: () => {} } });
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:x");
  vi.spyOn(URL, "revokeObjectURL").mockReturnValue();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const calls = () => fetchMock.mock.calls.map(([url, init]) => `${init?.method ?? "GET"} ${String(url).slice(API_BASE.length)}`);

describe("the rule in every language", () => {
  it("names 18, asks for nothing, and every text of the closed account is there", () => {
    const files = readdirSync(MESSAGES).filter((f) => f.endsWith(".json"));
    expect(files).toHaveLength(15);
    const keys = Object.keys(messages("en").auth.closed);
    for (const file of files) {
      const { adultsOnly, closed } = messages(file.slice(0, -5)).auth;
      expect(adultsOnly.match(/\d+/g), file).toEqual(["18"]);
      expect(closed.body.match(/\d+/g), file).toEqual(["18"]);
      expect(adultsOnly, file).not.toMatch(/[?؟？]/);
      expect(Object.keys(closed), file).toEqual(keys);
      for (const key of keys) expect(closed[key].trim(), `${file} ${key}`).not.toBe("");
      if (file !== "en.json") expect(adultsOnly).not.toBe(messages("en").auth.adultsOnly);
    }
  });

  it("the sentence is the one the server sends", () => {
    const server = readFileSync(join(__dirname, "../../api/src/lib/account-closure-copy.ts"), "utf8");
    for (const file of readdirSync(MESSAGES)) {
      const locale = file.slice(0, -5);
      if (locale !== "es") expect(server).toContain(JSON.stringify(messages(locale).auth.closed.body));
    }
  });
});

describe("requests", () => {
  it("fetches every part with the pass and without cookies, and saves one whole file", async () => {
    fetchMock.mockResolvedValueOnce(json({ ...part(1, "next"), activity: [{ id: "a" }] }))
      .mockResolvedValueOnce(json({ ...part(2, null), activity: [{ id: "b" }], subscription: { storeSubscriptions: [{ id: "s" }] } }));
    await downloadClosedAccountData(PASS);
    expect(calls()).toEqual(["GET /users/me/export?paged=1", "POST /users/me/export/page"]);
    expect(fetchMock.mock.calls[1][1].body).toBe(JSON.stringify({ cursor: "next" }));
    for (const [, init] of fetchMock.mock.calls) {
      expect(init).toMatchObject({ credentials: "omit", cache: "no-store", headers: { Authorization: `Bearer ${PASS}` } });
    }
    expect(click).toHaveBeenCalledTimes(1);
    expect(link.download).toMatch(/^braavolabs-data-export-[^/]+Z\.json$/);
    const saved = JSON.parse(await (vi.mocked(URL.createObjectURL).mock.calls[0][0] as Blob).text());
    expect(saved).toMatchObject({ profile: { id: "u1" }, activity: [{ id: "a" }, { id: "b" }], subscription: { storeSubscriptions: [{ id: "s" }] } });
    expect(saved).not.toHaveProperty("exportLimits");
  });

  it("saves nothing and says so when a later part fails", async () => {
    fetchMock.mockResolvedValueOnce(json(part(1, "next"))).mockResolvedValueOnce(json({}, 500));
    await expect(downloadClosedAccountData(PASS)).rejects.toThrow();
    expect(click).not.toHaveBeenCalled();
  });

  it("a long history comes completely, not only its first 20 parts", async () => {
    vi.useFakeTimers();
    try {
      for (let n = 1; n <= 45; n++) {
        // The server's limit of 20 further parts a minute.
        if (n === 22 || n === 42) fetchMock.mockResolvedValueOnce(json({ error: "slow down" }, 429));
        fetchMock.mockResolvedValueOnce(json(part(n, n < 45 ? `c${n}` : null)));
      }
      const done = downloadClosedAccountData(PASS);
      await vi.advanceTimersByTimeAsync(3 * 61_000);
      await done;
      expect(fetchMock).toHaveBeenCalledTimes(47);
      expect(click).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("saves nothing that belongs to somebody else", async () => {
    fetchMock.mockResolvedValue(json({ ...part(1, null), profile: { id: "u2" } }));
    await expect(downloadClosedAccountData(PASS)).rejects.toThrow();
    expect(click).not.toHaveBeenCalled();
  });

  it("deletes with the confirmation the server wants", async () => {
    fetchMock.mockResolvedValue(json({ success: true }));
    expect(await deleteClosedAccount(PASS)).toBe(false);
    fetchMock.mockResolvedValueOnce(json({ success: true, appleAccessRemovalRequired: true }));
    expect(await deleteClosedAccount(PASS)).toBe(true);
    fetchMock.mock.calls.pop();
    expect(calls()).toEqual(["DELETE /users/me"]);
    expect(fetchMock.mock.calls[0][1].body).toBe('{"confirm":"DELETE"}');
  });

  it("the refusal at sign-in carries the pass; an open session that is closed ends", async () => {
    fetchMock.mockResolvedValueOnce(json({ error: "x", code: "ACCOUNT_CLOSED", details: { closedAccountToken: PASS } }, 403));
    const refusal = await apiFetch("/auth/login", { method: "POST", body: "{}" }).catch((e) => e);
    expect(closedAccountPass(refusal)).toBe(PASS);
    expect(closedAccountPass(new ApiRequestError(403, "x", "OTHER", undefined, PASS))).toBeNull();
    expect(closedAccountPass(new Error("x"))).toBeNull();

    const location = { pathname: "/dashboard", href: "" };
    vi.stubGlobal("window", { location });
    useAppStore.getState().setAuth("session", "t1", "refresh");
    fetchMock.mockResolvedValueOnce(json({ error: "x", code: "FORBIDDEN" }, 403));
    await apiFetch("/users/me", { token: "session" }).catch(() => {});
    expect(useAppStore.getState().token).toBe("session");
    fetchMock.mockResolvedValueOnce(json({ error: "x", code: "ACCOUNT_CLOSED" }, 403));
    await apiFetch("/users/me", { token: "session" }).catch(() => {});
    expect(useAppStore.getState().token).toBeNull();
    expect(location.href).toBe("/login?closed=1");
  });
});

describe("the panel", () => {
  const show = (pass: string | null) => renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={messages("en")}><ClosedAccountPanel pass={pass} onBack={() => {}} /></NextIntlClientProvider>,
  );

  it("says why, and offers the download and the deletion only with a pass", () => {
    const withPass = show(PASS);
    expect(withPass).toContain("only for people aged 18 and over");
    expect(withPass).toContain("Download my data");
    expect(withPass).toContain("Delete my account");
    expect(withPass).not.toContain(PASS);
    const without = show(null);
    expect(without).toContain("Sign in to download your data or delete your account.");
    expect(without).toContain("Back to sign in");
    expect(without).not.toContain("Download my data");
  });
});
