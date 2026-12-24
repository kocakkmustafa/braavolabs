import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const storage = () => {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
};
const response = (status = 200, body: unknown = {}) => ({ status, ok: status < 300, json: async () => body });

async function load(cookieMode: boolean) {
  vi.resetModules();
  vi.stubEnv("NEXT_PUBLIC_AUTH_COOKIE_MODE", cookieMode ? "true" : "false");
  const store = await import("./store");
  const api = await import("./api");
  return { ...store, ...api };
}

const fetchMock = vi.fn();
beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("localStorage", storage());
  vi.stubGlobal("sessionStorage", storage());
  vi.stubGlobal("document", { cookie: "" });
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe("BRA-018 (iii) cookie mode: refresh without JS-held tokens", () => {
  it("setAuth does not keep a refresh token in memory in cookie mode", async () => {
    const { useAppStore } = await load(true);
    useAppStore.getState().setAuth("jwt-a", "t1", "refresh-a");
    expect(useAppStore.getState().refreshToken).toBeNull();
  });

  it("a 401 refreshes from the cookie even though the memory token is empty-handed", async () => {
    const m = await load(true);
    // session marker only (no real JWT, no refresh token in memory)
    m.useAppStore.setState({ token: m.COOKIE_SESSION_MARKER, tenantId: "t1", refreshToken: null });
    fetchMock
      .mockResolvedValueOnce(response(401))
      .mockResolvedValueOnce(response(200, { tenant: { id: "t1" } }))
      .mockResolvedValueOnce(response(200, { ok: true }));
    await expect(m.apiFetch("/things", { token: m.COOKIE_SESSION_MARKER })).resolves.toEqual({ ok: true });
    const refreshCall = fetchMock.mock.calls[1];
    expect(refreshCall[0]).toContain("/auth/refresh");
    expect(refreshCall[1].credentials).toBe("include");
    expect(new Headers(refreshCall[1].headers).get("X-Requested-With")).toBe("XMLHttpRequest");
    expect(JSON.parse(refreshCall[1].body ?? "{}").refreshToken).toBeUndefined();
    // the cookie-mode replay carries no Authorization header
    expect(new Headers(fetchMock.mock.calls[2][1].headers).get("Authorization")).toBeNull();
  });

  it("an unauthenticated call (no token passed) never triggers a refresh, even in cookie mode", async () => {
    const m = await load(true);
    m.useAppStore.setState({ token: null, tenantId: null, refreshToken: null });
    fetchMock.mockResolvedValueOnce(response(401)).mockResolvedValueOnce(response(401));
    await expect(m.apiFetch("/things")).rejects.toBeDefined();
    expect(fetchMock.mock.calls.some(c => String(c[0]).includes("/auth/refresh"))).toBe(false);
  });

  it("register builds the session from a body without tokens", async () => {
    const { useAppStore } = await load(true);
    useAppStore.getState().setAuth(undefined as unknown as string, "t9", undefined);
    expect(useAppStore.getState().token).toBeTruthy();
    expect(useAppStore.getState().tenantId).toBe("t9");
    expect(useAppStore.getState().refreshToken).toBeNull();
  });
});

describe.each([true, false])("sending the address check again with an expired session (cookie mode %s)", cookieMode => {
  const RESEND = "/auth/verify-email/resend";
  const open = async () => {
    const m = await load(cookieMode);
    const token = cookieMode ? m.COOKIE_SESSION_MARKER : "old";
    m.useAppStore.setState({ token, tenantId: "t1", refreshToken: cookieMode ? null : crypto.randomUUID() });
    return { ...m, token };
  };
  const paths = () => fetchMock.mock.calls.map(c => String(c[0]).replace(/^.*\/api\/v1/, ""));
  const renewed = () => response(200, { token: "new", refreshToken: crypto.randomUUID(), tenant: { id: "t1" } });

  it("refreshes once and sends once more", async () => {
    const m = await open();
    fetchMock.mockResolvedValueOnce(response(401)).mockResolvedValueOnce(renewed()).mockResolvedValueOnce(response(200, { message: "ok" }));
    await expect(m.apiFetch(RESEND, { method: "POST", token: m.token })).resolves.toEqual({ message: "ok" });
    expect(paths()).toEqual([RESEND, "/auth/refresh", RESEND]);
  });

  it("signs out after a second 401", async () => {
    const m = await open();
    fetchMock.mockResolvedValueOnce(response(401)).mockResolvedValueOnce(renewed()).mockResolvedValue(response(401));
    await expect(m.apiFetch(RESEND, { method: "POST", token: m.token })).rejects.toBeDefined();
    expect(paths().filter(p => p === RESEND)).toHaveLength(2);
    expect(m.useAppStore.getState().token).toBeNull();
  });

  it("still reads a 401 from another account route as a wrong password", async () => {
    const m = await open();
    fetchMock.mockResolvedValueOnce(response(401));
    await expect(m.apiFetch("/auth/login", { method: "POST", token: m.token })).rejects.toBeDefined();
    expect(paths()).toEqual(["/auth/login"]);
  });
});

describe("BRA-018 (iii) flag OFF: behaviour unchanged (pinned)", () => {
  it("setAuth keeps the refresh token in memory", async () => {
    const { useAppStore } = await load(false);
    useAppStore.getState().setAuth("jwt-a", "t1", "refresh-a");
    expect(useAppStore.getState().refreshToken).toBe("refresh-a");
    expect(useAppStore.getState().token).toBe("jwt-a");
  });

  it("refresh without an in-memory refresh token does not call the network", async () => {
    const m = await load(false);
    m.useAppStore.setState({ token: "old", tenantId: "t1", refreshToken: null });
    fetchMock.mockResolvedValueOnce(response(401));
    await expect(m.apiFetch("/things", { token: "old" })).rejects.toBeDefined();
    expect(fetchMock.mock.calls.filter(c => String(c[0]).includes("/auth/refresh"))).toHaveLength(0);
  });

  it("refresh sends the stored refresh token in the body and replays with Bearer", async () => {
    const m = await load(false);
    m.useAppStore.setState({ token: "old", tenantId: "t1", refreshToken: "r-old" });
    fetchMock
      .mockResolvedValueOnce(response(401))
      .mockResolvedValueOnce(response(200, { token: "new", refreshToken: "r-new", tenant: { id: "t1" } }))
      .mockResolvedValueOnce(response(200, { ok: true }));
    await m.apiFetch("/things", { token: "old" });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ refreshToken: "r-old" });
    expect(new Headers(fetchMock.mock.calls[2][1].headers).get("Authorization")).toBe("Bearer new");
    expect(m.useAppStore.getState().refreshToken).toBe("r-new");
  });
});
