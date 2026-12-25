/**
 * A small set of runs whose worker is broken at every write (break-harness.ts). The real runner, executor, agent loop, tool gate and routes
 * work on a real database; only the provider, the queue, push and live events are made up. After the break a second worker takes the job as
 * the queue would give it, people answer what waits for them, and the run is followed to its end. Then four sentences must hold:
 *   1. an action outside ran at most once, and where its result is not known the run says so. Without RUN_SINGLE_OWNER nobody can know that
 *      a worker is gone, so a step it was in the middle of starts again; what it did in earlier steps and finished legs is not repeated;
 *   2. nothing a person wrote is lost;
 *   3. no card without a run that waits for it, and no run that waits without a card or a job;
 *   4. the money on record is what the provider was paid, except for the last answer of the worker that is gone.
 */
import { randomUUID } from "node:crypto";
import { expect, vi } from "vitest";
import type { Request, Response, Router } from "express";
import type { PrismaClient } from "@prisma/client";
import { alive, asWorker, installBreakableClient, TestQueue, Worker } from "./break-harness";
import { bindEnvToTestDb, dropTenants, makeClient, seedTenant, type Seed } from "./db-harness";

/** `plain`: every switch off. `exact`: the switches that come before RUN_SINGLE_OWNER. `owner`: that one as well. */
export type Mode = "plain" | "exact" | "owner";
type Message = { role: string; content: string; toolCalls?: { name: string; argumentsJson: string }[] };
type Call = [name: string, input: Record<string, unknown>];
export type Turn = { lane: string; provider: string; text: string; messages: Message[]; world: World };
export type Scenario = {
  name: string;
  steps?: { lane: string; order: number }[];
  manager?: string;
  /** What the made-up model answers; it goes only by what it is shown, as a real one. */
  brain: (t: Turn) => Call[] | Promise<Call[]>;
  /** A person does this while the n-th answer of the model is under way. */
  meanwhile?: { onCall: number; act: (w: World) => Promise<void> };
  /** What a person wrote: the model must have seen it in a call after which the work went on. */
  written?: string;
  /**
   * How many cards a person has to decide, the question with this answer. One more means that an answer was lost. A yes is asked for again
   * when the worker went between using it and acting, or without RUN_SINGLE_OWNER in the middle of the step: `askedAgain`.
   */
  cards?: number;
  askedAgain?: boolean;
  note?: string;
  /** The provider refuses these calls (nothing is paid), and the run may then end with this text. */
  refuses?: (t: Turn) => boolean;
  ends?: RegExp;
  /** What the person starts again is taken up by two workers at the same moment. */
  twice?: boolean;
  /** The run rests as PAUSED: a person goes on like this. */
  paused?: (w: World) => Promise<void>;
  check?: (w: World) => Promise<string[]>;
  /** How many model answers can be under way at once. */
  lanes: number;
};

const CALL_USD = (1000 * 0.27 + 1000 * 1.1) / 1_000_000;
const did = (text: string, what: string) => text.includes(`"did":"${what}"`);
/** One action after the other, then an answer. */
export const inOrder = (...calls: Call[]) => ({ text }: Turn): Call[] => {
  const next = calls.find(([, input]) => !did(text, String(input.what)));
  return next ? [next] : [];
};
export { did };

/** As a provider says that the request itself is wrong; no other provider is tried for it. */
export const REFUSED = "400 the request was refused";
let world: World | null = null;

export class World {
  acted = new Map<string, number>();
  paid = 0;
  /** Whether the last call of an agent showed what the person wrote. */
  heard = new Map<string, boolean>();
  /** Cards a person decided. */
  decided = 0;
  /** A person started the run again after a pause. */
  started = false;
  queue = new TestQueue();
  runId = "";
  log: string[] = [];
  constructor(readonly kit: Kit, readonly scenario: Scenario) {}
}

type Kit = Awaited<ReturnType<typeof openKit>>;
type Handler = (req: Request, res: Response, next: (e?: unknown) => void) => Promise<void>;

export async function openKit(label: string) {
  bindEnvToTestDb();
  installBreakableClient();
  let processor: ((job: unknown, token?: string) => Promise<void>) | null = null;
  vi.doMock("../../lib/queue", () => ({
    runQueue: { add: (...a: Parameters<TestQueue["add"]>) => world!.queue.add(...a), getJob: (id: string) => world!.queue.getJob(id), getJobs: () => world!.queue.getJobs() },
    scheduleQueue: { add: vi.fn() }, registerWorker: vi.fn(), closeWorkers: async () => undefined,
    createWorker: (_q: string, p: typeof processor) => { processor = p; return { close: async () => undefined }; },
  }));
  vi.doMock("../../services/push", () => ({ notifyUser: vi.fn(), notifyTenantUsers: vi.fn(async () => undefined) }));
  vi.doMock("../../middleware/rateLimit", () => ({ rateLimit: () => (_q: unknown, _s: unknown, next: () => void) => next() }));
  vi.doMock("../../modules/run/handoff.trigger", () => ({ maybeOpenAutoHandoff: vi.fn(async () => undefined) }));
  const events = await vi.importActual<typeof import("../../lib/runEvents")>("../../lib/runEvents");
  vi.doMock("../../lib/runEvents", () => ({ ...events, publishRunEvent: async () => alive() }));
  const client = await vi.importActual<typeof import("../../services/ai-client")>("../../services/ai-client");
  vi.doMock("../../services/ai-client", () => ({
    ...client,
    chatCompletion: async (config: { provider: string; model: string }, system: string, messages: Message[]) => {
      await alive();
      const w = world!;
      const lane = /LANE:(\w+)/.exec(system)?.[1] ?? "?";
      const text = JSON.stringify(messages).replaceAll("\\", "");
      const turn = { lane, provider: config.provider, text, messages, world: w };
      if (w.scenario.refuses?.(turn)) { w.log.push(`refused ${lane}`); throw new Error(REFUSED); }
      // No model answers at once. The cost of the answer before is written beside the work and is on record by then.
      await new Promise((r) => setTimeout(r, 30));
      w.paid += 1;
      const mine = w.paid;
      w.log.push(`ask ${lane}`);
      const { meanwhile, written } = w.scenario;
      if (meanwhile && meanwhile.onCall === mine) await asWorker(new Worker(), () => meanwhile.act(w));
      if (written) {
        w.heard.set(lane, text.includes(written));
        if (text.split(`]: ${written}`).length > 2) w.log.push("SHOWN TWICE");
      }
      const calls = await w.scenario.brain(turn);
      await alive();
      return { content: calls.length ? `${lane} goes on` : `${lane} finished`, inputTokens: 1000, outputTokens: 1000, model: config.model, provider: config.provider,
        toolCalls: calls.map(([name, input], i) => ({ id: `c${mine}_${i}`, name, argumentsJson: JSON.stringify(input) })) };
    },
  }));

  const db: PrismaClient = makeClient();
  const seed: Seed = await seedTenant(db, label);
  const userId = randomUUID();
  await db.user.create({ data: { id: userId, tenantId: seed.tenantId, email: `${userId}@example.invalid`, role: "OWNER", aiConsentAt: new Date() } });
  await db.companyMember.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, userId, role: "OWNER" } });
  const { encryptForTenant } = await import("../../lib/encryption");
  for (const [provider, model, isDefault] of [["DEEPSEEK", "deepseek-chat", true], ["OPENROUTER", "deepseek-chat", false]] as const) {
    await db.userAIConfig.create({ data: { tenantId: seed.tenantId, provider, model, isDefault, encryptedApiKey: encryptForTenant(randomUUID(), seed.tenantId) } });
  }
  const { registerTool } = await import("../../modules/agent/registry");
  const act = async (input: unknown) => {
    await alive();
    const { what } = input as { what: string };
    world!.acted.set(what, (world!.acted.get(what) ?? 0) + 1);
    world!.log.push(`act ${what}`);
    return { did: what };
  };
  const inputSchema = { type: "object" as const, properties: { what: { type: "string" } }, required: ["what"] };
  registerTool({ name: "probe_act", description: "acts outside", inputSchema, meta: { requiresApproval: false, riskLevel: "low" }, handler: act } as never);
  registerTool({ name: "probe_ask", description: "acts outside after a yes", inputSchema, meta: { requiresApproval: true, riskLevel: "high" }, handler: act } as never);
  const agents: Record<string, string> = {};
  for (const lane of ["a", "b", "c", "m"]) {
    ({ id: agents[lane] } = await db.agent.create({ data: { companyId: seed.companyId, name: lane, role: lane, systemPrompt: `LANE:${lane}`,
      tools: ["probe_act", "probe_ask", "ask_user"], autonomy: "BALANCED" } }));
  }
  const routes = { approval: (await import("../../modules/approval/router")).approvalRouter as Router, run: (await import("../../modules/run/router")).runRouter as Router };
  (await import("../../modules/pipeline/runner")).initPipelineRunner();
  const { runWithTenant, runWithoutTenant } = await import("../../lib/tenant-context");
  // How long a job looks out for a step another worker is about to park; nobody is there in these runs.
  Object.assign((await import("../../modules/pipeline/approval-resume")).PARK_WAIT, { maxMs: 200, pollMs: 20 });

  /** A request of the person; the handler behind the route, as it is. */
  const call = async (router: keyof typeof routes, path: string, id: string, body: unknown = {}): Promise<void> => {
    const layer = (routes[router] as unknown as { stack: { route?: { path: string; methods: Record<string, boolean>; stack: { handle: Handler }[] } }[] }).stack
      .find((l) => l.route?.path === path && l.route.methods.post);
    const handler = layer!.route!.stack.at(-1)!.handle;
    let failed: unknown;
    const res = { status() { return res; }, json() { return res; } };
    await runWithTenant(seed.tenantId, () => handler({ params: { id }, body, query: {}, headers: {}, auth: { tenantId: seed.tenantId, userId, role: "OWNER" } } as never, res as never, (e) => { failed = e; }));
    if (failed) throw failed;
  };
  const system = <T>(fn: () => Promise<T>) => runWithoutTenant("test", fn);
  return { db, seed, userId, agents, call, system, processor: (job: unknown, token?: string) => system(() => processor!(job, token)), // lib/queue.ts gives every job this scope
    close: async () => { await dropTenants(db, [seed.tenantId]); await db.$disconnect(); } };
}

const FINAL = ["COMPLETED", "FAILED", "CANCELLED"];

async function start(kit: Kit, scenario: Scenario): Promise<World> {
  const { db, seed, agents } = kit;
  const w = world = new World(kit, scenario);
  const pipeline = await db.pipeline.create({ data: { companyId: seed.companyId, name: scenario.name, trigger: "MANUAL",
    steps: (scenario.steps ?? []).map((s, i) => ({ name: `${s.lane}${i}`, order: s.order, agentRole: s.lane })) as never,
    ...(scenario.manager ? { pipelineType: "HIERARCHICAL" as const, managerAgentId: agents[scenario.manager] } : {}) } });
  w.runId = (await db.run.create({ data: { pipelineId: pipeline.id, tenantId: seed.tenantId, workspaceId: seed.companyId, ownerUserId: kit.userId, status: "PENDING",
    ...(process.env.JOB_STATE_DUAL_WRITE === "true" ? { state: "READY" as const } : {}), input: { task: "do it" }, budgetUsd: 1 } })).id;
  const { enqueueRun } = await import("../../modules/pipeline/runner");
  await kit.system(() => enqueueRun(w.runId));
  return w;
}

const open = (w: World) => w.kit.db.approval.findMany({ where: { runId: w.runId, status: "PENDING" }, orderBy: { createdAt: "asc" } });
const run = (w: World) => w.kit.db.run.findUniqueOrThrow({ where: { id: w.runId } });

/** What the periodic jobs of the server do for a run nobody works on. Time is moved, not waited for. */
async function sweeps(w: World): Promise<void> {
  const long = Date.now() + 30 * 60_000;
  await w.kit.system(async () => {
    const { runPendingSweep } = await import("../../modules/run/pending-sweeper");
    const { sweepLostResumes } = await import("../../modules/run/approval-resume-sweeper");
    const { sweepAbandonedRuns } = await import("../../modules/run/owner-sweeper");
    await runPendingSweep({ tenantId: w.kit.seed.tenantId, now: long });
    await sweepLostResumes({ tenantId: w.kit.seed.tenantId, now: long });
    await sweepAbandonedRuns({ tenantId: w.kit.seed.tenantId, now: long });
  });
}

/** Follows the run to its end. The first worker breaks at `breakAt`, a number or a name (0: never). Returns what does not hold. */
export async function play(kit: Kit, scenario: Scenario, breakAt: number | string): Promise<{ wrong: string[]; broke: string | null; passed: string[]; end: string }> {
  const { db } = kit;
  const w = await start(kit, scenario);
  const wrong: string[] = [];
  let broke: string | null = null;
  /** One count over all pickups before the break. */
  const passed: string[] = [];
  let quiet = 0;
  /** Whose step was under way when the worker went. An action is named after its agent: `a_one`. */
  let cut: string[] = [];
  for (let round = 0; ; round++) {
    if (round > 40) { wrong.push("no end after 40 rounds"); break; }
    if (w.queue.waiting.length) {
      quiet = 0;
      const worker = broke ? new Worker() : new Worker(breakAt, passed);
      const beside = scenario.twice && w.started && w.queue.waiting.length > 1;
      const first = w.queue.work(kit.processor, worker);
      const other = broke ? new Worker() : new Worker(breakAt, passed);
      const second = beside ? w.queue.work(kit.processor, other) : null;
      const died = [await first, await second].includes(true);
      if (died) {
        broke = worker.broke ?? other.broke;
        w.log.push(`BREAK ${broke}`);
        cut = (await db.runStep.findMany({ where: { runId: w.runId, status: "RUNNING" }, select: { agent: { select: { name: true } } } })).map((r) => r.agent?.name ?? "");
        // Its ownership runs out.
        await db.run.updateMany({ where: { id: w.runId, ownerUntil: { not: null } }, data: { ownerUntil: new Date(0) } });
      }
      continue;
    }
    const { status } = await run(w);
    if (FINAL.includes(status)) break;
    const cards = await open(w);
    if (cards.length && status !== "WAITING_APPROVAL") wrong.push(`a card, but the run is ${status}`);
    if (status === "WAITING_APPROVAL" && !cards.length) {
      await sweeps(w);
      if (!w.queue.waiting.length) { wrong.push("the run waits for an approval that does not exist"); break; }
      continue;
    }
    w.log.push(`rest ${status} cards ${cards.length}`);
    if (cards.length) {
      for (const card of cards) {
        w.decided += 1;
        await kit.call("approval", "/:id/decide", card.id, { decision: "APPROVED", ...(card.type === "INPUT" ? { note: scenario.note } : {}) });
      }
    } else if (status === "PAUSED" && scenario.paused) {
      await scenario.paused(w);
      if (scenario.twice && !w.started) w.queue.double();
      w.started = true;
    }
    else await sweeps(w);
    if (!w.queue.waiting.length && ++quiet > 1) { wrong.push(`the run rests as ${status} and nothing goes on`); break; }
  }
  const last = await run(w);
  const unknown = /not known/i.test(last.error ?? "");
  const startedOver = process.env.RUN_SINGLE_OWNER !== "true" && cut.length > 0;
  const again = (what: string) => process.env.RUN_SINGLE_OWNER !== "true" && cut.includes(what.split("_")[0]!);
  // Two jobs that both start a cut step over: that is what RUN_SINGLE_OWNER is for, without it nothing holds them apart.
  const twoStartOver = !!scenario.twice && startedOver;
  for (const [what, times] of w.acted) if (times > (again(what) ? 2 : 1) && !twoStartOver) wrong.push(`${what} ran ${times} times`);
  const refused = last.status === "FAILED" && !!scenario.ends?.test(last.error ?? "");
  if (!broke && last.status !== "COMPLETED" && !refused) wrong.push(`ended as ${last.status} without a break: ${last.error}`);
  if (broke && last.status === "FAILED" && !unknown && !refused) wrong.push(`failed after the break: ${last.error}`);
  if (scenario.written && last.status === "COMPLETED" && ![...w.heard.values()].some(Boolean)) wrong.push("what the person wrote was never shown to the model");
  if (w.log.includes("SHOWN TWICE")) wrong.push("what the person wrote was shown twice to one model");
  if (w.decided > (scenario.cards ?? 0) + (broke && (scenario.askedAgain || startedOver) ? 1 : 0)) wrong.push(`asked a person ${w.decided} times`);
  if ((await open(w)).length) wrong.push("a card is left on a finished run");
  const usd = Number(last.costUsd);
  const calls = usd / CALL_USD;
  if (calls > w.paid + 0.01) wrong.push(`on record ${calls.toFixed(2)} calls, paid ${w.paid}`);
  if (calls < w.paid - (broke ? scenario.lanes : 0) - 0.01 && !twoStartOver) wrong.push(`on record only ${calls.toFixed(2)} calls, paid ${w.paid}`);
  if (scenario.check && !unknown) wrong.push(...await scenario.check(w));
  if (wrong.length) wrong.push(w.log.join(" | "), ...w.queue.errors.map((e) => e.split("\n").slice(0, 4).join(" ")));
  await db.run.delete({ where: { id: w.runId } }).catch(() => undefined);
  return { wrong, broke, passed, end: `${last.status}${unknown ? " (not known)" : ""}` };
}

export function setMode(mode: Mode): void {
  vi.stubEnv("JOB_STATE_DUAL_WRITE", String(mode !== "plain"));
  vi.stubEnv("EXACT_ACTION_APPROVAL", String(mode !== "plain"));
  vi.stubEnv("RUN_SINGLE_OWNER", String(mode === "owner"));
}

const report = async (line: string) => { if (process.env.BREAK_REPORT) (await import("node:fs")).appendFileSync(process.env.BREAK_REPORT, `${line}\n`); };

/** In place of a moment: the run is followed without a break. */
const NO_BREAK = "no break";

/** The moments of `FIXED` (break-scenarios.ts). One the run does not reach any more is an error: its name has to be looked up again. */
export async function breakAtNames(kit: Kit, scenario: Scenario, names: string[]): Promise<void> {
  const found: string[] = [];
  for (const name of names) {
    const t0 = Date.now();
    const r = await play(kit, scenario, name);
    await report(`  ${r.broke} ${r.end} ${Date.now() - t0} ms${r.wrong.map((x) => `\n      ${x}`).join("")}`);
    if (!r.broke && name !== NO_BREAK) found.push(`${name}: this write is not made any more; run the whole sweep and name the write that took its place`);
    if (r.wrong.length) found.push(`${name}\n    ${r.wrong.join("\n    ")}`);
  }
  await report(`${expect.getState().currentTestName}: ${names.length} fixed, ${found.length} wrong`);
  expect(found, scenario.name).toEqual([]);
}

/** Every moment of the run, one after the other, until a run passes without being broken. `names` are moments every whole run has. */
export async function breakEverywhere(kit: Kit, scenario: Scenario, names: string[]): Promise<void> {
  const whole = await play(kit, scenario, 0);
  await report(`  whole ${JSON.stringify(whole.passed)}`);
  const found = whole.wrong.length ? [`without a break: ${whole.wrong.join("\n    ")}`] : [];
  // Two jobs at once: how much of its work the second one finds done differs from run to run.
  if (!scenario.twice && whole.passed.at(-1) !== names.at(-1)) found.push(`the last write is ${whole.passed.at(-1)}, not ${names.at(-1)}`);
  found.push(...names.filter((n) => n !== NO_BREAK && !whole.passed.includes(n)).map((n) => `${n} is not a write of this run any more: the name in FIXED has to be looked up again, nothing went wrong at it`));
  const ends: Record<string, number> = {};
  let points = 0;
  for (let at = 1; at < 1_000; at++) {
    const t0 = Date.now();
    const r = await play(kit, scenario, at);
    await report(`  #${at} ${r.broke} ${r.end} ${Date.now() - t0} ms${r.wrong.map((x) => `\n      ${x}`).join("")}`);
    if (!r.broke) { if (r.wrong.length) found.push(`#${at} not broken: ${r.wrong.join("; ")}`); break; }
    points = at;
    ends[r.end] = (ends[r.end] ?? 0) + 1;
    if (r.wrong.length) found.push(`#${at} ${r.broke}\n    ${r.wrong.join("\n    ")}`);
  }
  await report(`${expect.getState().currentTestName}: ${points} points, whole run ${whole.passed.length}, ${JSON.stringify(ends)}, ${found.length} wrong`);
  // Side by side the order of the writes changes from run to run, so the number may differ by a few.
  expect(points).toBeGreaterThanOrEqual(whole.passed.length - 6);
  expect(found, `${scenario.name}: ${found.length} remarks on ${points} moments, first: ${found[0]?.slice(0, 200)}`).toEqual([]);
}
