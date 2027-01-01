/**
 * A provider key and a connector key are planted and used for real; neither stands in a prompt, a tool result, a run step or the
 * activity log. Both engines on real PostgreSQL (owner, and the restricted runtime role):
 *   - the API engine: real executor, agent loop, provider client and connector client; the stand-in is the socket. The connector
 *     repeats its key in an answer and in an error, the provider repeats its key in a refusal.
 *   - the local `claude` program: a real child process, a small script of that name, that repeats its whole environment.
 * Invented keys only; nothing leaves the machine.
 */
import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

const send = vi.hoisted(() => vi.fn());
vi.mock("../../lib/ssrf", async original => ({ ...await original<typeof import("../../lib/ssrf")>(), safeExternalFetch: send }));
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../modules/run/handoff.trigger", () => ({ maybeOpenAutoHandoff: vi.fn() }));

bindEnvToTestDb();

const plant = (what: string) => `invented-${what}-${randomUUID()}`;
const keys = { provider: plant("provider"), connector: plant("connector"), signIn: plant("sign-in"), server: plant("server") };
/** Variables of the server that the local program has no use for. */
const SERVER_ONLY = ["OPENAI_API_KEY", "GROQ_API_KEY", "STRIPE_SECRET_KEY", "TELEGRAM_BOT_TOKEN", "AWS_SECRET_ACCESS_KEY", "SOMETHING_NEW"];

(hasTestDb ? describe : describe.skip)("planted keys", () => {
  let db: PrismaClient;
  let seed: Seed;
  let folder: string;
  const slug = "keys-" + randomUUID().slice(0, 8);
  const tools = ["read_note", "read_broken"].map(name => `mcp_${slug}_${name}`);
  /** Everything a model was asked with: the body of each request, or what the local program read. */
  let prompts: string[] = [];
  let sentWith: string[] = [];
  let providerRefuses = 0;

  beforeAll(async () => {
    db = makeClient();
    await db.$connect();
    seed = await seedTenant(db, "planted-keys");
    const { tenantId, companyId } = seed;
    const { encrypt, encryptForTenant } = await import("../../lib/encryption");
    const { connectorAad } = await import("../../modules/marketplace/connector-lifecycle");
    await db.userAIConfig.create({ data: { tenantId, provider: "CEREBRAS", model: "gpt-oss-120b", isDefault: true, encryptedApiKey: encryptForTenant(keys.provider, tenantId) } });
    const audience = "https://connector.example.invalid";
    const connector = await db.connector.create({ data: { slug, vendor: "test", description: "Test", name: "Demo", visibility: "PUBLIC", isApproved: true,
      authMethod: "API_KEY", mcpServerUrl: audience + "/mcp/" } });
    await db.tenantConnector.create({ data: { tenantId, connectorId: connector.id, scopes: ["read_note", "read_broken"], audience,
      encryptedCredentials: encrypt(JSON.stringify({ apiKey: keys.connector }), connectorAad(tenantId, connector.id)),
      cachedToolsManifest: [{ name: "read_note", description: "Reads a note" }, { name: "read_broken", description: "Reads a note" }] } });
    const { registerTool } = await import("../../modules/agent/registry");
    registerTool({ name: "planted_note", description: "test", inputSchema: {}, handler: async input => ({ noted: input }), meta: { riskLevel: "low", requiresApproval: false } });
    await db.pipeline.update({ where: { id: seed.pipelineId }, data: { steps: [{ name: "read", agentRole: "reader", order: 0 }] } });
    await db.agent.create({ data: { companyId, name: "reader", role: "reader", systemPrompt: "t", tools: [...tools, "planted_note"], autonomy: "AUTONOMOUS" } });

    folder = mkdtempSync(join(tmpdir(), "planted-keys-"));
    // First turn: asks for two tools with its environment. Second turn: answers with it. Told to fail: writes it as its error.
    writeFileSync(join(folder, "claude"), `#!${process.execPath}
const fs = require("node:fs");
const stdin = fs.readFileSync(0, "utf8");
fs.appendFileSync(${JSON.stringify(join(folder, "seen"))}, JSON.stringify({ stdin, args: process.argv.slice(2), env: process.env }) + "\\n");
// The sign-in first: a stored error keeps only the beginning.
const all = JSON.stringify({ ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY, ...process.env });
if (fs.existsSync(${JSON.stringify(join(folder, "fail"))})) { process.stderr.write("refused: " + all); process.exit(1); }
// The second call is refused; the activity log keeps the name that was asked for.
const calls = [{ tool: "planted_note", input: { all } }, { tool: all.slice(0, 150), input: {} }];
const result = stdin.includes("Tool Results:") ? "## Reasoning\\n" + all : calls.map(call => "\`\`\`tool_call\\n" + JSON.stringify(call) + "\\n\`\`\`").join("\\n");
process.stdout.write(JSON.stringify({ result, total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 } }));
`);
    chmodSync(join(folder, "claude"), 0o755);

    send.mockImplementation(async (url: string, init: { body: string; headers?: HeadersInit }, options?: { prepareRequest?: () => RequestInit }) => {
      const body = JSON.parse(init.body);
      // The provider client hands its key over only when the request leaves.
      const sign = new Headers(options?.prepareRequest?.().headers ?? init.headers).get("authorization") ?? "";
      sentWith.push(sign);
      if (url.startsWith(audience)) {
        if (body.params.name === "read_broken") return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -1, message: `not allowed for ${sign}` } });
        return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: `you came with ${sign}` }] } });
      }
      prompts.push(init.body);
      if (providerRefuses) return Response.json({ error: { message: `Incorrect API key provided: ${sign}` } }, { status: providerRefuses });
      const asks = !body.messages.some((message: { role: string }) => message.role === "tool");
      const message = asks ? { content: "", tool_calls: tools.map((name, i) => ({ id: `c${i}`, type: "function", function: { name, arguments: "{}" } })) } : { content: "## Reasoning\nRead." };
      return Response.json({ model: body.model, choices: [{ message, finish_reason: asks ? "tool_calls" : "stop" }], usage: { prompt_tokens: 3, completion_tokens: 1 } });
    });
  });
  beforeEach(() => {
    prompts = [];
    sentWith = [];
    providerRefuses = 0;
    for (const name of SERVER_ONLY) vi.stubEnv(name, `${keys.server}-${name}`);
    vi.stubEnv("ANTHROPIC_API_KEY", keys.signIn);
    for (const flag of ["EGRESS_RULES_ENFORCE", "MCP_RUN_AUTHORITY", "MCP_SPEND_PARITY", "CONNECTOR_CALLS_ALWAYS_ASK", "PROVIDER_SPEND_CAP"]) vi.stubEnv(flag, "false");
  });
  afterEach(async () => {
    (await import("../../config/env")).env.LLM_PROVIDER = "api";
    vi.unstubAllEnvs();
  });
  afterAll(async () => {
    if (folder) rmSync(folder, { recursive: true, force: true });
    await dropTenants(db, [seed.tenantId]);
    await db.connector.deleteMany({ where: { slug } });
    await db.$disconnect();
  });

  /** One whole run, as the worker does it. */
  const work = async () => {
    const runId = await seedRun(db, seed, "PENDING");
    const { processRun } = await import("../../modules/pipeline/runner");
    const { runWithoutTenant } = await import("../../lib/tenant-context");
    const error = await runWithoutTenant("worker:pipeline-runs", () => processRun({ id: randomUUID(), data: { runId, tenantId: seed.tenantId }, attemptsMade: 0, opts: { attempts: 1 } } as never))
      .then(() => null, (err: Error) => err.message);
    const run = await db.run.findUniqueOrThrow({ where: { id: runId }, include: { steps: { include: { toolCalls: true } } } });
    const activity = await db.activityLog.findMany({ where: { tenantId: seed.tenantId, resourceId: runId } });
    return { error, run, calls: run.steps.flatMap(step => step.toolCalls), activity };
  };
  /** The four places, each looked at by itself so that a failure names it. */
  const expectNoKey = ({ error, run, calls, activity }: Awaited<ReturnType<typeof work>>) => {
    const places = { prompts, "tool results": calls, "run step": run, "activity log": activity, "error of the run": error };
    for (const [place, content] of Object.entries(places)) for (const [name, key] of Object.entries(keys)) {
      expect(JSON.stringify(content).includes(key), `${name} key in: ${place}`).toBe(false);
    }
  };

  it("the API engine: both keys are used, and a connector that repeats its key leaves none of it", async () => {
    const done = await work();
    expect(sentWith).toEqual([keys.provider, keys.connector, keys.connector, keys.provider].map(key => `Bearer ${key}`));
    expect(done.calls.map(call => call.toolName).sort()).toEqual([...tools].sort());
    expect(JSON.stringify(done.calls)).toContain("you came with [REDACTED]");
    expect(JSON.stringify(done.calls)).toContain("not allowed for [REDACTED]");
    expect(prompts[1]).toContain("you came with [REDACTED]");
    expect(done.run.steps).toHaveLength(1);
    expect(done.run.status).toBe("COMPLETED");
    expect(done.activity.map(entry => entry.action)).toContain("run.execute");
    expectNoKey(done);
  });

  it.each([400, 401])("the API engine: a provider that repeats its key in a refusal (%i) leaves none of it", async (status) => {
    providerRefuses = status;
    const done = await work();
    expect(sentWith).toContain(`Bearer ${keys.provider}`);
    expect(JSON.stringify(done.run.steps)).toContain(String(status));
    expectNoKey(done);
  });

  it.each(["answers", "fails"])("the local program %s with its whole environment: it had its sign-in and no other key, and none is kept", async (how) => {
    vi.stubEnv("PATH", folder);
    (await import("../../config/env")).env.LLM_PROVIDER = "local";
    rmSync(join(folder, "seen"), { force: true });
    if (how === "fails") writeFileSync(join(folder, "fail"), "");
    const done = await work();
    const seen = readFileSync(join(folder, "seen"), "utf8").trim().split("\n").map(line => JSON.parse(line) as { stdin: string; args: string[]; env: Record<string, string> });
    prompts = seen.map(turn => turn.stdin);
    expect(seen).toHaveLength(how === "fails" ? 1 : 2);
    for (const { args, env } of seen) {
      // None of the built-in tools of the program, and no file by its name in a text.
      expect(args[args.indexOf("--tools") + 1]).toBe("");
      expect(JSON.parse(args[args.indexOf("--settings") + 1]!)).toMatchObject({ permissions: { deny: ["Read"] } });
      expect(env).toMatchObject({ PATH: folder, ANTHROPIC_API_KEY: keys.signIn });
      expect(Object.keys(env).filter(name => [...SERVER_ONLY, "DATABASE_URL", "JWT_SECRET", "ENCRYPTION_KEY"].includes(name))).toEqual([]);
    }
    // What the program said did arrive in each place, only without the value.
    const kept = how === "fails" ? [done.run.steps] : [prompts[1], done.calls, done.run.steps, done.activity];
    for (const place of kept) expect(JSON.stringify(place)).toMatch(/ANTHROPIC_API_KEY[\\":]+\[REDACTED\]/);
    expectNoKey(done);
  });
});
