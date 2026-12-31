import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { APIRequestContext, BrowserContext, Page, TestInfo } from "@playwright/test";
import Redis from "ioredis";
import en from "../../packages/ui/messages/en.json";
import { API_ORIGIN, UI } from "../ports";

/** Fixtures of the web-journey specs (journey-*.spec.ts). Invented data, loopback only. */

const DB =
  process.env.E2E_DATABASE_URL ??
  `postgresql://${process.env.USER ?? "postgres"}@localhost:5432/aicos_e2e`;

/** The English text behind a message key, so a reworded sentence does not break a selector. */
export function msg(key: string): string {
  let node: unknown = en;
  for (const part of key.split(".")) node = (node as Record<string, unknown> | undefined)?.[part];
  if (typeof node !== "string") throw new Error(`no message for ${key}`);
  return node;
}

export function sql(statement: string): string {
  return execFileSync("psql", [DB, "-v", "ON_ERROR_STOP=1", "-qtA", "-c", statement], { encoding: "utf8" }).trim();
}

/** The auth routes allow a few requests per hour and IP; every spec shares 127.0.0.1. */
export async function clearRateLimits(): Promise<void> {
  const client = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", { lazyConnect: true, maxRetriesPerRequest: 1 });
  try {
    await client.connect();
    const keys = await client.keys("rl:*");
    if (keys.length > 0) await client.del(...keys);
  } finally {
    client.disconnect();
  }
}

/** A picture of the screen in the HTML report. */
export async function snap(page: Page, info: TestInfo, name: string): Promise<void> {
  await info.attach(name, { body: await page.screenshot(), contentType: "image/png" });
}

/** Store a sign-in in the browser before the first page load, as the sign-in screen would. */
export async function signInBrowser(context: BrowserContext, token: string): Promise<void> {
  const { tenantId } = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8")) as { tenantId: string };
  await context.addInitScript(([tok, tenant]) => {
    localStorage.setItem("aicos-auth", JSON.stringify({ state: { token: tok, refreshToken: null, tenantId: tenant, theme: "dark" }, version: 0 }));
  }, [token, tenantId] as const);
}

/**
 * The browser against a real API: its own requests are forwarded as they are (no token is added),
 * so what a screen sends is what the API gets.
 */
export async function proxyVisitorToRealApi(context: BrowserContext, page: Page, request: APIRequestContext, apiOrigin = API_ORIGIN): Promise<void> {
  const cors = {
    "Access-Control-Allow-Origin": UI,
    "Access-Control-Allow-Credentials": "true",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Requested-With",
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  };
  await page.setExtraHTTPHeaders({ "X-Forwarded-Proto": "https" });
  await context.addInitScript(() => localStorage.setItem("cookie_consent", "essential-only"));
  await context.route(/https:\/\/api\.operator\.example\/api\/v1\//, async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    if (url.pathname.endsWith("/stream")) return route.abort();
    const authorization = req.headers()["authorization"];
    try {
      const real = await request.fetch(`${apiOrigin}${url.pathname}${url.search}`, {
        method: req.method(),
        headers: {
          ...(authorization ? { Authorization: authorization } : {}),
          ...(req.postData() ? { "Content-Type": "application/json" } : {}),
        },
        data: req.postDataBuffer() ?? undefined,
        failOnStatusCode: false,
      });
      return route.fulfill({ status: real.status(), headers: { ...cors, "content-type": "application/json" }, body: await real.body() });
    } catch {
      return route.abort().catch(() => undefined);
    }
  });
}

export interface ModelCall { authorization: string; model: string; messages: string }

export interface ModelMessage { role: string; content?: unknown }
/** A text answer, or one tool call. */
export type ModelReply = string | { tool: string; args: Record<string, unknown> };

export interface OwnModel {
  baseUrl: string;
  calls: ModelCall[];
  /** While held, a call is recorded but not answered until `release()`. */
  hold(): void;
  release(): void;
  close(): Promise<void>;
}

/** A small OpenAI-compatible model on a free loopback port. */
export async function startOwnModel(reply: ModelReply | ((messages: ModelMessage[]) => ModelReply)): Promise<OwnModel> {
  const calls: ModelCall[] = [];
  let gate: Promise<void> = Promise.resolve();
  let open = (): void => undefined;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      void (async () => {
        if (req.method !== "POST") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ object: "list", data: [{ id: "e2e-own-model", object: "model" }] }));
          return;
        }
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model?: string; messages?: ModelMessage[] };
        calls.push({ authorization: req.headers.authorization ?? "", model: body.model ?? "", messages: JSON.stringify(body.messages ?? []) });
        await gate;
        const answer = typeof reply === "function" ? reply(body.messages ?? []) : reply;
        const message = typeof answer === "string"
          ? { role: "assistant", content: answer }
          : {
            role: "assistant", content: null,
            tool_calls: [{ id: `own_call_${calls.length}`, type: "function", function: { name: answer.tool, arguments: JSON.stringify(answer.args) } }],
          };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          id: `own-${calls.length}`, object: "chat.completion", created: 1_700_000_000, model: body.model,
          choices: [{ index: 0, message, finish_reason: typeof answer === "string" ? "stop" : "tool_calls" }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }));
      })().catch(() => res.destroy());
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    calls,
    hold() { gate = new Promise<void>((resolve) => { open = resolve; }); },
    release() { open(); },
    close() {
      open();
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
