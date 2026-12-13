import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fetchMock = vi.fn();
async function start(cookieMode: boolean, token: string) {
  vi.resetModules();
  vi.stubEnv("NEXT_PUBLIC_AUTH_COOKIE_MODE", cookieMode ? "true" : "false");
  const { streamRun } = await import("./runStream");
  const stop = streamRun(token, "run-1", {});
  await Promise.resolve();
  stop();
  return fetchMock.mock.calls[0][1] as RequestInit;
}
beforeEach(() => {
  fetchMock.mockReset().mockResolvedValue({ ok: false, status: 500, body: null });
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe("BRA-018 (iv) SSE in cookie mode", () => {
  it("sends credentials: include and no Authorization header for the session marker", async () => {
    const init = await start(true, "cookie-session");
    expect(init.credentials).toBe("include");
    const h = new Headers(init.headers);
    expect(h.get("Authorization")).toBeNull();
    expect(h.get("Accept")).toBe("text/event-stream");
  });

  it("works with an empty token in cookie mode", async () => {
    const init = await start(true, "");
    expect(init.credentials).toBe("include");
    expect(new Headers(init.headers).get("Authorization")).toBeNull();
  });
});

describe("BRA-018 (iv) flag OFF: behaviour unchanged (pinned)", () => {
  it("sends the Bearer header and does not add credentials", async () => {
    const init = await start(false, "jwt-1");
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer jwt-1");
    expect(init.credentials).toBeUndefined();
  });
});
