import { beforeEach, expect, it, vi } from "vitest";
const fetch = vi.hoisted(() => vi.fn());
vi.mock("../../lib/ssrf", () => ({ safeExternalFetch: fetch }));
vi.mock("./connector-lifecycle", () => ({ isToolInScope: (s: string[], name: string) => s.includes(name) }));
import { githubSubject, githubRef } from "./github-subject";

const endpoint = "https://api.githubcopilot.com/mcp/";
const connector = { mcpServerUrl: endpoint, authMethod: "API_KEY" };
const install = { connector, scopes: ["get_me"], audience: new URL(endpoint).origin };
const creds = { apiKey: "synthetic_only" };
beforeEach(() => fetch.mockReset());

it("compares two provider subjects over identical dispatch credentials with no redirects", async () => {
  fetch.mockResolvedValueOnce(Response.json({ id: 42 })).mockImplementationOnce((_, init) => {
    const body = JSON.parse(init.body);
    expect(body.params).toEqual({ name: "get_me", arguments: {} });
    return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: '{"id":42}' }] } });
  });
  expect(await githubSubject(install, creds)).toBe(githubRef(42));
  expect(fetch.mock.calls.map(args => args[0])).toEqual(["https://api.github.com/user", endpoint]);
  for (const [, init, options] of fetch.mock.calls) {
    expect(init.headers.Authorization).toBe("Bearer synthetic_only");
    expect(options).toMatchObject({ maxRedirects: 0, requireHttps: true });
  }
});

it("rejects alternate paths, headers, credentials, audiences and excluded probes before network", async () => {
  for (const change of [
    { connector: { ...connector, mcpServerUrl: endpoint + "?alternate" } },
    { connector: { ...connector, authMethod: "OAUTH2" } },
    { scopes: ["read"] }, { audience: null },
  ]) await expect(githubSubject({ ...install, ...change }, creds)).rejects.toThrow();
  await expect(githubSubject(install, { ...creds, headerName: "Authorization" })).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
});

it("rejects a login alone, tools/list, different subjects and mismatched RPC ids", async () => {
  for (const text of [undefined, '{"tools":[]}', '{"id":43}', '{"id":42}']) {
    fetch.mockResolvedValueOnce(Response.json({ id: 42 })).mockImplementationOnce((_, init) =>
      text ? Response.json({ jsonrpc: "2.0", id: text.includes("42") ? "wrong" : JSON.parse(init.body).id,
        result: { content: [{ type: "text", text }] } }) : new Response(null, { status: 401 }));
    await expect(githubSubject(install, creds)).rejects.toThrow("MCP provider identity unavailable");
  }
});
