import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { authHeaders } from "../../lib/mcp-auth";
import { githubProviderFetch, githubMcpEndpoint as endpoint, githubIdentityEndpoint } from "../../lib/sandbox-egress";
import { isToolInScope } from "./connector-lifecycle";

const subject = z.object({ id: z.number().int().positive().safe() });

// Only this fixed provider pair is trusted. Neither URL, identity field nor
// header mapping is configurable by a publisher. Never forward response text.
export async function githubSubject(
  install: { connector: { mcpServerUrl: string; authMethod: string }; scopes: string[]; audience: string | null },
  credentials: unknown,
): Promise<string> {
  try {
    if (install.connector.mcpServerUrl !== endpoint || install.audience !== new URL(endpoint).origin ||
        install.connector.authMethod !== "API_KEY" || !isToolInScope(install.scopes, "get_me")) throw new Error();
    const creds = z.strictObject({ apiKey: z.string().regex(/^[A-Za-z0-9_]+$/) }).parse(credentials);
    const headers = { ...authHeaders("API_KEY", creds), "User-Agent": "Braavolabs", Accept: "application/json" };
    const signal = AbortSignal.timeout(8000);
    const user = await githubProviderFetch("identity", githubIdentityEndpoint, { headers, signal });
    if (user.status !== 200) throw new Error();
    const account = subject.parse(await user.json());
    const id = randomUUID();
    const response = await githubProviderFetch("probe", endpoint, {
      method: "POST", headers: { ...headers, "Content-Type": "application/json" }, signal,
      body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "get_me", arguments: {} } }),
    });
    if (response.status !== 200) throw new Error();
    const { result } = z.object({
      jsonrpc: z.literal("2.0"), id: z.literal(id), error: z.never().optional(),
      result: z.object({
        isError: z.literal(false).optional(),
        content: z.tuple([z.object({ type: z.literal("text"), text: z.string() })]),
      }),
    }).parse(await response.json());
    if (subject.parse(JSON.parse(result.content[0].text)).id !== account.id) throw new Error();
    return githubRef(account.id);
  } catch {
    throw new Error("MCP provider identity unavailable");
  }
}

export function githubRef(id: number) {
  return createHash("sha256").update(JSON.stringify([endpoint, id])).digest("hex");
}
