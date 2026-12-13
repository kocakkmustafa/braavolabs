import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const storage = (seed: Record<string, string> = {}) => {
  const values = new Map<string, string>(Object.entries(seed));
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
};
const response = (status = 200, body: unknown = {}) => ({ status, ok: status < 300, json: async () => body });
const legacy = JSON.stringify({ state: { token: "old-jwt", refreshToken: "old-refresh", tenantId: "t1", theme: "light" }, version: 0 });

const fetchMock = vi.fn();
async function load(cookieMode: boolean, seed: Record<string, string> = {}) {
  vi.resetModules();
  vi.stubEnv("NEXT_PUBLIC_AUTH_COOKIE_MODE", cookieMode ? "true" : "false");
  const ls = storage(seed);
  vi.stubGlobal("localStorage", ls);
  // zustand persist reads window.localStorage; the node test env has no window.
  vi.stubGlobal("window", { localStorage: ls, location: { pathname: "/dashboard", href: "" } });
  const store = await import("./store");
  const guard = await import("./useAuthGuard");
  return { ...store, ...guard };
}
beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("sessionStorage", storage());
  vi.stubGlobal("document", { cookie: "" });
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe("BRA-018 (ii) cookie mode: session restore on reload", () => {
  it("F5 with no in-memory token silently refreshes before deciding, and does not redirect on success", async () => {
    const m = await load(true);
    m.useAppStore.setState({ token: null, tenantId: "t1", refreshToken: null });
    fetchMock.mockResolvedValueOnce(response(200, { tenant: { id: "t1" } }));
    const redirect = vi.fn();
    await m.runAuthGuard({ hydrated: true, token: null, redirect });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain("/auth/refresh");
    expect(m.useAppStore.getState().token).toBeTruthy();
    expect(redirect).not.toHaveBeenCalled();
  });

  it("redirects to /login only after the silent refresh fails", async () => {
    const m = await load(true);
    fetchMock.mockResolvedValueOnce(response(401));
    const redirect = vi.fn();
    await m.runAuthGuard({ hydrated: true, token: null, redirect });
    expect(redirect).toHaveBeenCalledWith("/login");
  });

  it("does nothing while not hydrated or when a session already exists", async () => {
    const m = await load(true);
    const redirect = vi.fn();
    await m.runAuthGuard({ hydrated: false, token: null, redirect });
    await m.runAuthGuard({ hydrated: true, token: "x", redirect });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(redirect).not.toHaveBeenCalled();
  });

  it("hydration deletes legacy localStorage token and refreshToken", async () => {
    const m = await load(true, { "aicos-auth": legacy });
    await m.useAppStore.persist.rehydrate();
    expect(m.useAppStore.getState().token).toBeNull();
    expect(m.useAppStore.getState().refreshToken).toBeNull();
    const stored = JSON.parse(localStorage.getItem("aicos-auth") as string).state;
    expect(stored.token).toBeUndefined();
    expect(stored.refreshToken).toBeUndefined();
    expect(stored.tenantId).toBe("t1");
  });
});

describe("BRA-018 (ii) flag OFF: behaviour unchanged (pinned)", () => {
  it("no token -> redirect to /login immediately, without a refresh call", async () => {
    const m = await load(false);
    const redirect = vi.fn();
    await m.runAuthGuard({ hydrated: true, token: null, redirect });
    expect(redirect).toHaveBeenCalledWith("/login");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("hydration keeps the stored token and refreshToken", async () => {
    const m = await load(false, { "aicos-auth": legacy });
    await m.useAppStore.persist.rehydrate();
    expect(m.useAppStore.getState().token).toBe("old-jwt");
    expect(m.useAppStore.getState().refreshToken).toBe("old-refresh");
    expect(JSON.parse(localStorage.getItem("aicos-auth") as string).state.token).toBe("old-jwt");
  });
});
