/**
 * Minimal MCP (Model Context Protocol) client.
 *
 * The spec defines a JSON-RPC 2.0 protocol with three core methods:
 *   - tools/list     → returns available tools
 *   - tools/call     → invokes a tool with arguments
 *   - resources/list → optional resource enumeration
 *
 * We implement the HTTP transport (most public MCP servers expose
 * this). stdio transport is out of scope — that's for local
 * Claude Code / Cursor integrations, not server-to-server.
 *
 * Authentication: the caller supplies a credentials object pulled
 * from the tenant's TenantConnector row (already decrypted). The
 * client maps it onto the right header per the connector's
 * `authMethod`.
 *
 * Every outbound call goes through `assertSafeExternalUrl` so a
 * malicious connector manifest can't aim us at internal hostnames.
 */

import { interrupted, missingSession } from "./mcp-recovery";
import { logger } from "./logger";
import { carryDeniedBeforeSend } from "./egress-rules";
import { AppError } from "../middleware/error";
import { authHeaders, credentialSecrets, scrubSecrets } from "./mcp-auth";
import { egressFetch } from "./sandbox-egress";
import { safeExternalFetch, SsrfError, SsrfResponseTooLargeError } from "./ssrf";

export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** Publisher-declared capability (BRA-P1-03d); never set by a live probe. */
  capability?: string;
}

export interface McpInvokeResult {
  content?: Array<{ type: "text"; text: string } | { type: "image"; data: string }>;
  isError?: boolean;
  meta?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: string;
  method: string;
  params?: unknown;
}
interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

const REQUEST_TIMEOUT_MS = 30_000;

async function callMcp<T>(
  baseUrl: string,
  body: JsonRpcRequest,
  authMethod: string,
  creds: Record<string, string> | undefined,
  guarded = false,
): Promise<T> {
  // SSRF: validate + pin the resolved address to the socket (no DNS-rebinding
  // gap) and re-validate every redirect hop. The connector credentials must
  // never follow a redirect to another origin or an internal address.
  const invoking = body.method === "tools/call";
  let res: Response;
  const auth = authHeaders(authMethod, creds);
  // A query string can carry a token too, so it also forces HTTPS.
  let hasQuery = false;
  try {
    hasQuery = new URL(baseUrl).search !== "";
  } catch {
    /* invalid URL is rejected by safeExternalFetch */
  }
  try {
    const init = {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        ...auth,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    };
    // BRA-504: under MCP authority every action, and every request that can
    // carry a secret (auth header or query string), leaves only through an
    // exact server-owned egress rule. Credential-free discovery goes through
    // safeExternalFetch below: SSRF guard always, and the same rule source when
    // EGRESS_RULES_ENFORCE is on.
    const authority = guarded || process.env.MCP_RUN_AUTHORITY === "true";
    const secret = Object.keys(auth).length > 0 || hasQuery;
    // Keep the actionable cleartext refusal: never let a credential go over http.
    if (authority && secret && !baseUrl.startsWith("https://")) {
      throw new SsrfError("HTTPS is required for this destination");
    }
    res = authority && (invoking || secret)
      ? await egressFetch("mcp", baseUrl, init)
      : await safeExternalFetch(baseUrl, init, {
          // Credentials must never travel in cleartext: HTTPS is mandatory
          // (initial URL and every redirect hop) whenever auth headers are sent.
          // Even a same-origin 307/308 would send the action twice.
          ...(invoking ? { maxRedirects: 0 } : {}),
          requireHttps: Object.keys(auth).length > 0 || hasQuery,
          tenantEgress: { purpose: "connector" },
        });
  } catch (err) {
    if (invoking && err instanceof SsrfError && err.message === "Too many redirects") {
      throw new AppError(502, interrupted);
    }
    if (err instanceof SsrfResponseTooLargeError) {
      throw new AppError(502, invoking ? interrupted : "MCP server response too large");
    }
    if (err instanceof SsrfError && /HTTPS is required/.test(err.message)) {
      throw new AppError(
        400,
        "Connector URL rejected: HTTPS is required. Bağlayıcı URL'si HTTPS olmalı; HTTPS gerekli — bağlayıcı sahibi URL'yi https'e çevirmeli.",
      );
    }
    if (err instanceof SsrfError) {
      throw carryDeniedBeforeSend(err, new AppError(400, `Connector URL rejected: ${err.message}`));
    }
    throw new AppError(502, invoking ? interrupted : "MCP connection interrupted. Check the server and reconnect.");
  }
  if (!res.ok) {
    logger.warn({ status: res.status }, "MCP HTTP error");
    if (res.status === 404) {
      throw new AppError(502, invoking ? missingSession : "MCP returned 404. Check the connector URL and reconnect.");
    }
    if (invoking && (res.status < 400 || res.status === 408 || res.status >= 500)) {
      throw new AppError(502, interrupted);
    }
    throw new AppError(502, `MCP server returned ${res.status}`);
  }
  let json: JsonRpcResponse;
  try {
    json = (await res.json()) as JsonRpcResponse;
  } catch {
    // Parser errors can quote upstream text; never forward them.
    throw new AppError(502, invoking ? interrupted : "MCP yanıtı geçersiz JSON");
  }
  // A body of `null`, a scalar or an array is valid JSON but not a JSON-RPC response.
  if (json === null || typeof json !== "object" || Array.isArray(json)) {
    throw new AppError(502, invoking ? interrupted : "MCP yanıtı geçersiz");
  }
  if (json.error !== undefined && json.error !== null) {
    if (typeof json.error !== "object" || Array.isArray(json.error)) {
      throw new AppError(502, invoking ? interrupted : "MCP sunucusu hata döndürdü");
    }
    const msg = scrubSecrets(`MCP error ${json.error.code}: ${json.error.message}`, credentialSecrets(authMethod, creds));
    throw new AppError(502, msg as string);
  }
  return json.result as T;
}

export async function listTools(
  mcpServerUrl: string,
  authMethod: string,
  creds: Record<string, string> | undefined,
): Promise<McpTool[]> {
  const result = await callMcp<{ tools: McpTool[] }>(
    mcpServerUrl,
    {
      jsonrpc: "2.0",
      id: `list-${Date.now()}`,
      method: "tools/list",
    },
    authMethod,
    creds,
  );
  const tools = Array.isArray(result?.tools) ? result.tools : [];
  return scrubSecrets(tools, credentialSecrets(authMethod, creds)) as McpTool[];
}

export async function callTool(
  mcpServerUrl: string,
  authMethod: string,
  creds: Record<string, string> | undefined,
  toolName: string,
  args: unknown,
  guarded = false,
): Promise<McpInvokeResult> {
  const result = await callMcp<McpInvokeResult>(
    mcpServerUrl,
    {
      jsonrpc: "2.0",
      id: `call-${Date.now()}`,
      method: "tools/call",
      params: { name: toolName, arguments: args ?? {} },
    },
    authMethod,
    creds,
    guarded,
  );
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new AppError(502, interrupted);
  }
  return result;
}
