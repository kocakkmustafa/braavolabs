// MAL-01 b: server store for usage reports from an executor that holds the
// provider key itself (CLI, desktop). Table usage_reports (schema batch 1,
// migration 20261221000300). Founder spending policy 2026-12-20: metadata only,
// never prompts, content or keys; unknown cost is null, never zero.
//
// Trust: the client reports the route, model and token counts; the cost is
// priced here from the server's price table (route-policy settledMicros), never
// taken from the client. An unpriced model is stored with cost null. Tokens are
// the customer's own claim about the customer's own key: they can only tighten
// the customer's own budget, never loosen ours (the platform route is refused).
//
// Accept-once: the binding is a server-side fingerprint of every reported
// field. An identical redelivery is a duplicate, a different report under the
// same callId is a conflict. The table itself refuses UPDATE and DELETE.
//
// MAL-01 c: every write here first takes the tenant's spend fence (the row lock
// admissions use), so the quota check and the insert are one step and no
// admission reads the ledger half-way. A MEMBER reports only their own calls
// (`own` reporter). An ADMIN settles one unknown-cost report by an audited
// `usage.report.settle` activity row, or states another cost for a known one
// (`usage.report.correct`); the report itself never changes. A report a cap
// refused leaves a `usage.report.refused` row.
import { createHash } from "node:crypto";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { LOCAL_PROVIDERS, type AIProviderType } from "../services/ai-client";
import { cacheTokens, settledMicros, unusualCacheRead, type CacheTokens } from "../modules/spend-cap/route-policy";
import { HOLD_RESOURCE, holdOfReport, holdResourceId, replaceHoldByReport, sessionExposure } from "./session-hold-ledger";

type Tx = Prisma.TransactionClient;

const id = z.string().min(1).max(200);
/** Upper bound per report: far above any single call, keeps sums far from overflow. */
const MAX_TOKENS = 1_000_000_000;
const tokens = z.number().int().min(0).max(MAX_TOKENS);
const PROVIDERS = ["ANTHROPIC", "OPENAI", "GOOGLE", "MISTRAL", "GROQ", "OPENROUTER", "DEEPSEEK", "KIMI", "QWEN",
  "CEREBRAS", "ZHIPU", "OLLAMA", "LMSTUDIO", "CUSTOM"] as const;

export const ClientUsageReportSchema = z.object({
  version: z.literal("client-usage-report.v1"),
  // Same pattern the table's CHECK enforces.
  callId: z.string().regex(/^[A-Za-z0-9_:.-]{1,200}$/),
  route: z.enum(["tenant-key", "local", "subscription"]),
  provider: z.enum(PROVIDERS),
  // A model id, not free text: no spaces or newlines, so no prompt fragment fits.
  model: z.string().regex(/^[A-Za-z0-9._:/@+-]{1,200}$/),
  /** null = the client could not read usage (recorded as unknown). */
  inputTokens: tokens.nullable(),
  outputTokens: tokens.nullable(),
  /** Parts of `inputTokens` written to or read from the provider's prompt cache, when the provider reported them. */
  cacheWriteTokens: tokens.optional(),
  cacheReadTokens: tokens.optional(),
  reportedAt: z.string().datetime({ offset: true }),
  scope: z.object({ companyId: id, projectId: id.optional(), agentId: id.optional(), runId: id.optional() }).strict(),
}).strict().refine(r => (r.cacheWriteTokens ?? 0) + (r.cacheReadTokens ?? 0) <= (r.inputTokens ?? 0));
type ClientProvider = (typeof PROVIDERS)[number];
export type ClientUsageReport = z.infer<typeof ClientUsageReportSchema>;

export type RecordResult =
  | { status: "recorded" | "duplicate"; costMicros: string | null }
  | { status: "conflict" | "invalid" | "unknown-scope" }
  /** `traced`: the refusal is written down, so an administrator sees a call the ledger does not count. */
  | { status: "quota" | "too-large"; reason: RefusedReason; traced: boolean };
/** The cap that refused a report. */
export type RefusedReason = "tenant-daily" | "member-daily" | "open-unknown" | "token-cap";
/** Refusals written down per person in 24 hours, so a client that repeats itself cannot fill the log. */
export const DAILY_REFUSED_TRACES = 200;

/** New rows per tenant in any rolling 24 hours. Rows are retained, so growth is bounded here. */
export const DAILY_REPORT_QUOTA = 10_000;
/** Of those, new rows one MEMBER may add, so one member cannot use up the tenant's quota. */
export const MEMBER_DAILY_REPORT_QUOTA = 2_000;

/**
 * Unsettled unknown-cost reports one MEMBER may have open this month. While one
 * is open, budgeted metered calls are already refused; the cap keeps the list
 * an administrator has to settle short. A refused report is not stored, only
 * traced: its spend is counted if the client sends it again after the settlement.
 */
export const MEMBER_OPEN_UNKNOWN = 20;
/** Tokens per direction in one MEMBER report: above any single call of a priced model, far below MAX_TOKENS. */
export const MEMBER_MAX_TOKENS = 2_000_000;

/** Who reports, from the verified session. `tenant` (ADMIN+): any scope of the tenant. `own` (MEMBER): only their own calls. */
export type Reporter = Readonly<{ userId: string; reach: "tenant" | "own" }>;

/**
 * Activity rows of this ledger. resourceId is `usage-report:<callId>`: the
 * client chooses the callId, and some timelines read by resourceId alone, so a
 * bare one could name a company and show up there.
 */
export const REPORT_RESOURCE = "usage-report";
export const REPORT_ACTION = { record: "usage.report.record", settle: "usage.report.settle", bound: "usage.report.bound",
  correct: "usage.report.correct", refused: "usage.report.refused", unusualCache: "usage.cache-read.unusual" } as const;
const resourceIdOf = (callId: string) => `${REPORT_RESOURCE}:${callId}`;
const callIdOf = (resourceId: string | null) =>
  resourceId?.startsWith(`${REPORT_RESOURCE}:`) ? resourceId.slice(REPORT_RESOURCE.length + 1) : null;

/**
 * The tenant's spend fence: the same row lock every spend admission and
 * settlement takes (lib/spend-store.ts), held until this transaction ends.
 * Returns the database clock at the moment the lock was held.
 */
export async function takeFence(tx: Tx, tenantId: string): Promise<Date> {
  await tx.spendFence.createMany({ data: [{ tenantId }], skipDuplicates: true });
  const fence = await tx.spendFence.update({ where: { tenantId }, data: { targetRun: null, revision: { increment: 1 } },
    select: { observedAt: true } });
  return fence.observedAt;
}

/** Canonical fingerprint of the whole report (field order fixed here, not by the client). Without cache parts it is what it always was. */
export function reportBinding(r: ClientUsageReport): string {
  const canonical = JSON.stringify([r.version, r.callId, r.route, r.provider, r.model, r.inputTokens, r.outputTokens,
    new Date(r.reportedAt).toISOString(), r.scope.companyId, r.scope.projectId ?? null, r.scope.agentId ?? null,
    r.scope.runId ?? null, ...(r.cacheWriteTokens || r.cacheReadTokens ? [r.cacheWriteTokens ?? 0, r.cacheReadTokens ?? 0] : [])]);
  return `ur1:${createHash("sha256").update(canonical).digest("hex")}`;
}

/** Server price for a tenant-key report; null for unknown usage, an unpriced model, local or subscription. */
export function reportCost(r: ClientUsageReport): bigint | null {
  if (r.route !== "tenant-key" || r.inputTokens === null || r.outputTokens === null) return null;
  return settledMicros(r.model, r.inputTokens, r.outputTokens, r);
}

/** The route must match the provider: a local endpoint is never metered, a cloud one never local. */
function routeMatchesProvider(r: ClientUsageReport): boolean {
  const local = LOCAL_PROVIDERS.has(r.provider as AIProviderType);
  return r.route === "local" ? local : !local;
}

/** Every scope id must belong to the tenant and to each other (company > project > run; agent in company). */
async function scopeBelongs(tx: Tx, tenantId: string, s: ClientUsageReport["scope"]): Promise<boolean> {
  const company = await tx.company.findFirst({ where: { id: s.companyId, tenantId }, select: { id: true } });
  if (!company) return false;
  if (s.projectId && !await tx.pipeline.findFirst({ where: { id: s.projectId, companyId: s.companyId, company: { tenantId } },
    select: { id: true } })) return false;
  if (s.agentId && !await tx.agent.findFirst({ where: { id: s.agentId, companyId: s.companyId, company: { tenantId } },
    select: { id: true } })) return false;
  if (s.runId) {
    if (!s.projectId) return false;
    if (!await tx.run.findFirst({ where: { id: s.runId, pipelineId: s.projectId, pipeline: { companyId: s.companyId,
      company: { tenantId } } }, select: { id: true } })) return false;
  }
  return true;
}

/**
 * A member's own call: they are a current member of the company, and the run, if
 * one is named, is theirs (and a named agent worked in it). A run-less report
 * may not name a project or agent: nothing ties the call to that budget. The
 * provider key need not be registered here: a key kept only on the member's own
 * machine is spent just the same, and a report can only add to a budget, within
 * the member caps. The first report says in its audit row whether one is known.
 */
async function ownCall(tx: Tx, tenantId: string, userId: string, r: ClientUsageReport): Promise<boolean> {
  const { companyId, projectId, agentId, runId } = r.scope;
  if (!userId) return false;
  const member = await tx.companyMember.findFirst({
    where: { tenantId, companyId, userId, company: { tenantId }, user: { tenantId } }, select: { id: true } });
  if (!member) return false;
  if (runId) {
    const run = await tx.run.findFirst({ where: { id: runId, ownerUserId: userId, pipeline: { companyId, company: { tenantId } } },
      select: { id: true } });
    if (!run) return false;
    return !agentId || !!await tx.runStep.findFirst({
      where: { runId, agentId, run: { pipeline: { companyId, company: { tenantId } } } }, select: { id: true } });
  }
  return !projectId && !agentId && r.route === "tenant-key";
}

/** Whether the reporter registered a key for the provider in this company (metadata for the audit row, never a condition). */
async function keyRegistered(tx: Tx, tenantId: string, userId: string, r: ClientUsageReport): Promise<boolean> {
  return !!await tx.memberProviderKey.findFirst({ where: { tenantId, provider: r.provider as ClientProvider,
    membership: { tenantId, companyId: r.scope.companyId, userId } }, select: { provider: true } });
}

/** Write down once per report (call id and content) that a cap refused it. Metadata only. Call under the fence. */
async function traceRefusal(tx: Tx, tenantId: string, userId: string, r: ClientUsageReport, reason: RefusedReason, at: Date): Promise<boolean> {
  const row = { tenantId, action: REPORT_ACTION.refused, resource: REPORT_RESOURCE }, binding = reportBinding(r);
  if (await tx.activityLog.findFirst({ where: { ...row, resourceId: resourceIdOf(r.callId), actor: userId,
    details: { path: ["binding"], equals: binding } }, select: { id: true } })) return true;
  if (await tx.activityLog.count({ where: { ...row, actor: userId, createdAt: { gte: new Date(at.getTime() - 86_400_000) } } }) >= DAILY_REFUSED_TRACES) {
    return false;
  }
  await tx.activityLog.create({ data: { ...row, actor: userId, resourceId: resourceIdOf(r.callId), createdAt: at, details: { reason, binding,
    companyId: r.scope.companyId, runId: r.scope.runId ?? null, route: r.route, provider: r.provider, model: r.model,
    inputTokens: r.inputTokens, outputTokens: r.outputTokens, ...cacheTokens(r) } } });
  return true;
}

/**
 * Mark a client's count that says practically the whole prompt came from the
 * cache (route-policy.ts `unusualCacheRead`), so that an administrator can find
 * it. Nothing is refused or priced differently. Counts and ids only. Same
 * transaction as the row it is about.
 */
export async function markUnusualCache(tx: Tx, tenantId: string, userId: string, at: Date, source: "report" | "hold",
    call: { callId: string; companyId: string | null; provider: string; model: string; inputTokens: number; outputTokens: number } & CacheTokens,
    cost: bigint): Promise<void> {
  const without = unusualCacheRead(call.model, call.inputTokens, call.outputTokens, call);
  if (without === null) return;
  await tx.activityLog.create({ data: { tenantId, actor: userId, action: REPORT_ACTION.unusualCache, createdAt: at,
    ...(source === "report" ? { resource: REPORT_RESOURCE, resourceId: resourceIdOf(call.callId) }
      : { resource: HOLD_RESOURCE, resourceId: holdResourceId(call.callId) }),
    details: { callId: call.callId, companyId: call.companyId, provider: call.provider, model: call.model, inputTokens: call.inputTokens,
      outputTokens: call.outputTokens, ...cacheTokens(call), costMicros: cost.toString(), withoutCacheMicros: without.toString() } } });
}

const OPEN_READ = 1_000;

/**
 * The member already has MEMBER_OPEN_UNKNOWN unsettled unknown-cost reports
 * this month. Reads page by page until that many are found or the month is
 * read, so settled reports never hide older open ones. Call under the fence:
 * no report or settlement of the tenant can appear between two pages.
 */
async function tooManyOpenUnknown(tx: Tx, tenantId: string, userId: string, at: Date): Promise<boolean> {
  const month = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1));
  let open = 0;
  for (let cursor: string | undefined; ;) {
    const rows: { id: string; resourceId: string | null }[] = await tx.activityLog.findMany({
      where: { tenantId, actor: userId, action: REPORT_ACTION.record, resource: REPORT_RESOURCE, createdAt: { gte: month },
        details: { path: ["unknownCost"], equals: true } },
      select: { id: true, resourceId: true }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: OPEN_READ,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    const settled = rows.length === 0 ? [] : await tx.activityLog.findMany({ select: { resourceId: true },
      where: { ...countedOf(tenantId), resourceId: { in: rows.map(r => r.resourceId!) } } });
    open += rows.length - new Set(settled.map(s => s.resourceId)).size;
    if (open >= MEMBER_OPEN_UNKNOWN) return true;
    if (rows.length < OPEN_READ) return false;
    cursor = rows[rows.length - 1].id;
  }
}

/**
 * Record one report under the tenant fence (call inside tenantTx). Never
 * updates a stored row: a redelivery is compared by binding. A scope the
 * reporter may not use answers like one that does not exist.
 */
export async function recordUsageReport(tx: Tx, tenantId: string, reporter: Reporter, raw: unknown): Promise<RecordResult> {
  const parsed = ClientUsageReportSchema.safeParse(raw);
  if (!parsed.success || !tenantId) return { status: "invalid" };
  const report = parsed.data;
  if (!routeMatchesProvider(report)) return { status: "invalid" };
  if ((report.inputTokens === null) !== (report.outputTokens === null)) return { status: "invalid" };
  if (!await scopeBelongs(tx, tenantId, report.scope)) return { status: "unknown-scope" };
  if (reporter.reach !== "tenant" && !await ownCall(tx, tenantId, reporter.userId, report)) return { status: "unknown-scope" };
  const member = reporter.reach !== "tenant";
  const { userId } = reporter;
  if (member && Math.max(report.inputTokens ?? 0, report.outputTokens ?? 0) > MEMBER_MAX_TOKENS) {
    return { status: "too-large", reason: "token-cap", traced: await traceRefusal(tx, tenantId, userId, report, "token-cap", await takeFence(tx, tenantId)) };
  }
  const binding = reportBinding(report);
  const cost = reportCost(report);
  // A stored report never changes, so a redelivery is answered without the fence and whatever the quota says.
  const stored = async (): Promise<RecordResult | null> => {
    const prior = await tx.usageReport.findUnique({
      where: { tenantId_callId: { tenantId, callId: report.callId } }, select: { binding: true, costMicros: true },
    });
    if (!prior) return null;
    if (prior.binding !== binding) return { status: "conflict" };
    return { status: "duplicate", costMicros: prior.costMicros === null ? null : prior.costMicros.toString() };
  };
  const before = await stored();
  if (before) return before;
  // From here on this tenant's reports are serialized: count and insert cannot interleave.
  const at = await takeFence(tx, tenantId);
  const since = new Date(at.getTime() - 86_400_000);
  const unknownCost = report.route === "tenant-key" && cost === null;
  const full: RefusedReason | null =
    await tx.usageReport.count({ where: { tenantId, receivedAt: { gte: since } } }) >= DAILY_REPORT_QUOTA ? "tenant-daily"
      : member && await tx.activityLog.count({ where: { tenantId, createdAt: { gte: since }, actor: userId,
        action: REPORT_ACTION.record, resource: REPORT_RESOURCE } }) >= MEMBER_DAILY_REPORT_QUOTA ? "member-daily"
        : member && unknownCost && await tooManyOpenUnknown(tx, tenantId, userId, at) ? "open-unknown" : null;
  // The same report may have been stored while this one waited for the fence.
  if (full) return await stored() ?? { status: "quota", reason: full, traced: await traceRefusal(tx, tenantId, userId, report, full, at) };
  // KOD-10: a call that reserved first. Its report must describe the same call, and then carries the cost alone.
  const held = await holdOfReport(tx, tenantId, reporter.userId, { callId: report.callId, route: report.route, model: report.model,
    companyId: report.scope.companyId });
  if (held === "conflict") return await stored() ?? { status: "conflict" };
  // ON CONFLICT DO NOTHING: a duplicate key never aborts the surrounding transaction.
  const inserted = await tx.usageReport.createMany({
    data: [{
      tenantId, callId: report.callId, binding, companyId: report.scope.companyId,
      projectId: report.scope.projectId ?? null, agentId: report.scope.agentId ?? null, runId: report.scope.runId ?? null,
      route: report.route, provider: report.provider, model: report.model,
      inputTokens: report.inputTokens === null ? null : BigInt(report.inputTokens),
      outputTokens: report.outputTokens === null ? null : BigInt(report.outputTokens),
      costMicros: cost, reportedAt: new Date(report.reportedAt),
    }],
    skipDuplicates: true,
  });
  if (inserted.count === 1) {
    if (held) {
      await replaceHoldByReport(tx, held, at);
      // KOD-10: a cut call has no counts, but its reservation bounds it. The report stays unknown to every reader and counts
      // as that amount in the budgets, so one interrupted call does not stop the tenant's paid calls. An administrator's
      // statement takes its place.
      const bound = held.state === "open" ? held.maximum : held.state === "settled" ? held.actual : null;
      if (unknownCost && bound !== null && bound <= MAX_SETTLED_MICROS) {
        // Dated like the report itself: at a month's edge both belong to the same month.
        const { receivedAt } = await tx.usageReport.findUniqueOrThrow({
          where: { tenantId_callId: { tenantId, callId: report.callId } }, select: { receivedAt: true } });
        await tx.activityLog.create({ data: { tenantId, actor: "system", action: REPORT_ACTION.bound, resource: REPORT_RESOURCE,
          resourceId: resourceIdOf(report.callId), createdAt: receivedAt,
          details: { binding, costMicros: bound.toString(), companyId: report.scope.companyId, runId: report.scope.runId ?? null } } });
      }
    }
    // Who reported what (metadata only), in the same transaction as the row.
    await tx.activityLog.create({ data: { tenantId, actor: reporter.userId, action: REPORT_ACTION.record, resource: REPORT_RESOURCE,
      resourceId: resourceIdOf(report.callId), createdAt: at, details: { unknownCost, companyId: report.scope.companyId, runId: report.scope.runId ?? null,
        route: report.route, provider: report.provider, model: report.model, costMicros: cost === null ? null : cost.toString(), ...cacheTokens(report),
        ...(member && !report.scope.runId ? { keyRegistered: await keyRegistered(tx, tenantId, userId, report) } : {}) } } });
    if (cost !== null) {
      await markUnusualCache(tx, tenantId, userId, at, "report", { ...report, companyId: report.scope.companyId,
        inputTokens: report.inputTokens!, outputTokens: report.outputTokens! }, cost);
    }
    return { status: "recorded", costMicros: cost === null ? null : cost.toString() };
  }
  return await stored() ?? { status: "conflict" };
}

/** 1,000,000 USD, the top of every budget: a settlement above it is a typing error. */
const MAX_SETTLED_MICROS = 1_000_000_000_000n;

/** What a call really cost, in micro-USD, read by a person from the provider's bill. Zero is a statement, not a default. */
const statedCost = z.string().regex(/^(0|[1-9][0-9]{0,12})$/).refine(v => /^[0-9]{1,13}$/.test(v) && BigInt(v) <= MAX_SETTLED_MICROS);
// PostgreSQL refuses NUL in text.
const statedReason = z.string().trim().min(3).max(500).refine(v => !v.includes("\0"));

export const UsageSettlementSchema = z.object({
  version: z.literal("usage-report-settlement.v1"), costMicros: statedCost, reason: statedReason }).strict();

/** Many reports at once. Each entry is its own statement: own amount, own reason, own audit row. */
export const UsageSettlementsSchema = z.object({
  version: z.literal("usage-report-settlements.v1"),
  settlements: z.array(z.object({ callId: z.string().regex(/^[A-Za-z0-9_:.-]{1,200}$/), costMicros: statedCost, reason: statedReason }).strict())
    .min(1).max(100).refine(list => new Set(list.map(s => s.callId)).size === list.length),
}).strict();

export type SettleResult =
  | { status: "settled" | "duplicate"; costMicros: string }
  | { status: "conflict" | "invalid" | "unknown-report" | "cost-known" };

type Settled = { callId: string; binding: string; cost: bigint };

/** One stored settlement row. Unreadable data throws: the caller refuses instead of guessing. */
function readSettlement(row: { resourceId: string | null; details: unknown }): Settled {
  const d = row.details as { binding?: unknown; costMicros?: unknown } | null;
  const callId = callIdOf(row.resourceId);
  if (!callId || !d || typeof d.binding !== "string" || typeof d.costMicros !== "string" ||
      !/^[0-9]{1,13}$/.test(d.costMicros)) throw new Error("Invalid usage settlement");
  return { callId, binding: d.binding, cost: BigInt(d.costMicros) };
}

const settlementsOf = (tenantId: string) => ({ tenantId, action: REPORT_ACTION.settle, resource: REPORT_RESOURCE });
/** What gives an unknown-cost report an amount in the budgets: a person's statement, or the reservation of the call. */
const countedOf = (tenantId: string) => ({ tenantId, action: { in: [REPORT_ACTION.settle, REPORT_ACTION.bound] }, resource: REPORT_RESOURCE });

/**
 * An administrator states the real cost of ONE tenant-key report whose cost is
 * unknown. The report row stays as it is (cost null); the statement is an
 * activity row with the person, the reason and the report's fingerprint. Once
 * per report: the same cost again is a duplicate, another cost a conflict. From
 * then on the report counts as that cost, in the month it was received.
 */
export async function settleUsageReport(tx: Tx, tenantId: string, userId: string, callId: string, raw: unknown): Promise<SettleResult> {
  const parsed = UsageSettlementSchema.safeParse(raw);
  if (!parsed.success || !tenantId || !userId) return { status: "invalid" };
  return settleOne(tx, tenantId, userId, { callId, ...parsed.data }, await takeFence(tx, tenantId));
}

/** One statement, under the fence taken at `at`. */
async function settleOne(tx: Tx, tenantId: string, userId: string,
    { callId, costMicros, reason }: { callId: string; costMicros: string; reason: string }, at: Date): Promise<SettleResult> {
  const report = await tx.usageReport.findUnique({ where: { tenantId_callId: { tenantId, callId } } });
  if (!report || report.route !== "tenant-key") return { status: "unknown-report" };
  if (report.costMicros !== null) return { status: "cost-known" };
  const prior = await tx.activityLog.findFirst({ where: { ...settlementsOf(tenantId), resourceId: resourceIdOf(callId) },
    select: { resourceId: true, details: true } });
  if (prior) {
    return readSettlement(prior).cost === BigInt(costMicros) ? { status: "duplicate", costMicros } : { status: "conflict" };
  }
  await tx.activityLog.create({ data: { ...settlementsOf(tenantId), actor: userId, resourceId: resourceIdOf(callId), createdAt: at,
    details: { binding: report.binding, costMicros, reason, companyId: report.companyId, runId: report.runId } } });
  return { status: "settled", costMicros };
}

export type SettleManyResult =
  /** `remaining`: reports of unknown cost that still have no statement. */
  | { status: "ok"; results: ({ callId: string } & SettleResult)[]; remaining: number }
  | { status: "invalid" };

/** Settle up to 100 reports in one step. An entry that cannot be settled says why and does not stop the others; the same request again changes nothing. */
export async function settleUsageReports(tx: Tx, tenantId: string, userId: string, raw: unknown): Promise<SettleManyResult> {
  const parsed = UsageSettlementsSchema.safeParse(raw);
  if (!parsed.success || !tenantId || !userId) return { status: "invalid" };
  const at = await takeFence(tx, tenantId);
  const results: ({ callId: string } & SettleResult)[] = [];
  for (const entry of parsed.data.settlements) results.push({ callId: entry.callId, ...await settleOne(tx, tenantId, userId, entry, at) });
  const unknown = await tx.usageReport.count({ where: { tenantId, route: "tenant-key", costMicros: null } });
  return { status: "ok", results, remaining: unknown - await tx.activityLog.count({ where: settlementsOf(tenantId) }) };
}

export const UsageCorrectionSchema = z.object({
  version: z.literal("usage-report-correction.v1"),
  /** The cost the person saw. Another one now means somebody else corrected it first. */
  expectedCostMicros: statedCost, costMicros: statedCost, reason: statedReason }).strict();

export type CorrectResult =
  | { status: "corrected" | "duplicate"; costMicros: string }
  /** `costMicros`: what counts now. */
  | { status: "conflict"; costMicros: string }
  | { status: "invalid" | "unknown-report" | "cost-unknown" };

/** All corrections of a tenant share one resource id: its index finds them without reading the rest of the log. */
const correctionsOf = (tenantId: string) => ({ tenantId, action: REPORT_ACTION.correct, resource: REPORT_RESOURCE,
  resourceId: `usage-report-corrections:${tenantId}` });
type Correction = Readonly<{ callId: string; binding: string; revision: number; base: bigint; from: bigint; cost: bigint; receivedAt: Date;
  companyId: string; projectId: string | null; agentId: string | null; runId: string | null }>;

function readCorrection(details: unknown): Correction {
  const d = details as Record<string, unknown> | null;
  const text = (v: unknown): v is string => typeof v === "string" && v !== "";
  const amount = (v: unknown): v is string => typeof v === "string" && /^[0-9]{1,18}$/.test(v);
  const optional = (v: unknown): v is string | null => v === null || text(v);
  if (!d || !text(d.callId) || !text(d.binding) || !text(d.companyId) || !optional(d.projectId) || !optional(d.agentId) || !optional(d.runId) ||
      !Number.isSafeInteger(d.revision) || !amount(d.baseMicros) || !amount(d.fromMicros) || !amount(d.costMicros) ||
      !text(d.receivedAt) || !Number.isFinite(Date.parse(d.receivedAt))) throw new Error("Invalid usage correction");
  return { callId: d.callId, binding: d.binding, revision: d.revision as number, base: BigInt(d.baseMicros), from: BigInt(d.fromMicros),
    cost: BigInt(d.costMicros), receivedAt: new Date(d.receivedAt), companyId: d.companyId, projectId: d.projectId, agentId: d.agentId, runId: d.runId };
}

const CORRECTION_READ = 1_000;
/** The newest correction of each report that matches. */
async function corrections(tx: Tx, tenantId: string, where: Prisma.ActivityLogWhereInput = {}): Promise<Map<string, Correction>> {
  const newest = new Map<string, Correction>();
  for (let cursor: string | undefined; ;) {
    const rows: { id: string; details: unknown }[] = await tx.activityLog.findMany({ where: { AND: [correctionsOf(tenantId), where] },
      select: { id: true, details: true }, orderBy: { id: "asc" }, take: CORRECTION_READ, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}) });
    for (const row of rows) {
      const c = readCorrection(row.details);
      if ((newest.get(c.callId)?.revision ?? 0) < c.revision) newest.set(c.callId, c);
    }
    if (rows.length < CORRECTION_READ) return newest;
    cursor = rows[rows.length - 1].id;
  }
}
const correctionOf = async (tx: Tx, tenantId: string, callId: string) =>
  (await corrections(tx, tenantId, { details: { path: ["callId"], equals: callId } })).get(callId);

/**
 * An administrator states another cost for a tenant-key report whose cost is
 * already known (priced here, or settled by a person). The report and every
 * earlier statement stay as they are; the newest correction counts, in the
 * month the report was received. The same correction again is a duplicate.
 */
export async function correctUsageReport(tx: Tx, tenantId: string, userId: string, callId: string, raw: unknown): Promise<CorrectResult> {
  const parsed = UsageCorrectionSchema.safeParse(raw);
  if (!parsed.success || !tenantId || !userId) return { status: "invalid" };
  const { expectedCostMicros, costMicros, reason } = parsed.data;
  const at = await takeFence(tx, tenantId);
  const report = await tx.usageReport.findUnique({ where: { tenantId_callId: { tenantId, callId } } });
  if (!report || report.route !== "tenant-key") return { status: "unknown-report" };
  const statement = report.costMicros !== null ? null : await tx.activityLog.findFirst({
    where: { ...settlementsOf(tenantId), resourceId: resourceIdOf(callId) }, select: { resourceId: true, details: true } });
  const base = report.costMicros ?? (statement ? readSettlement(statement).cost : null);
  if (base === null) return { status: "cost-unknown" };
  const last = await correctionOf(tx, tenantId, callId);
  const current = last?.cost ?? base;
  if (current === BigInt(costMicros) && (last?.from ?? base) === BigInt(expectedCostMicros)) return { status: "duplicate", costMicros };
  if (current !== BigInt(expectedCostMicros)) return { status: "conflict", costMicros: current.toString() };
  if (current === BigInt(costMicros)) return { status: "duplicate", costMicros };
  await tx.activityLog.create({ data: { ...correctionsOf(tenantId), actor: userId, createdAt: at, details: { callId, binding: report.binding,
    revision: (last?.revision ?? 0) + 1, baseMicros: base.toString(), fromMicros: current.toString(), costMicros, reason,
    receivedAt: report.receivedAt.toISOString(), companyId: report.companyId, projectId: report.projectId, agentId: report.agentId, runId: report.runId } } });
  return { status: "corrected", costMicros };
}

export type ListedReport = Readonly<{ callId: string; companyId: string; projectId: string | null; agentId: string | null;
  runId: string | null; provider: string; model: string; inputTokens: string | null; outputTokens: string | null;
  receivedAt: string; reportedBy: string | null;
  /** Priced here; null = unknown at receipt. */
  costMicros: string | null;
  /** Stated by an administrator for a report of unknown cost. */
  settledCostMicros: string | null;
  /** The newest correction; it counts instead of the other two. */
  correctedCostMicros: string | null }>;
const UNKNOWN_PAGE = 100;

/**
 * Tenant-key reports, newest first, with what administrators stated: those of
 * unknown cost (to settle) or those priced here (to correct).
 */
async function listTenantKeyReports(tx: Tx, tenantId: string, kind: "unknown" | "known", after?: string):
    Promise<{ reports: ListedReport[]; next: string | null }> {
  const rows = await tx.usageReport.findMany({
    where: { tenantId, route: "tenant-key", costMicros: kind === "unknown" ? null : { not: null } }, orderBy: [{ receivedAt: "desc" }, { callId: "desc" }],
    take: UNKNOWN_PAGE + 1, ...(after ? { cursor: { tenantId_callId: { tenantId, callId: after } }, skip: 1 } : {}),
  });
  const page = rows.slice(0, UNKNOWN_PAGE);
  const logs = await tx.activityLog.findMany({
    where: { tenantId, resource: REPORT_RESOURCE, resourceId: { in: page.map(r => resourceIdOf(r.callId)) },
      action: { in: [REPORT_ACTION.record, REPORT_ACTION.settle] } },
    select: { action: true, actor: true, resourceId: true, details: true },
  });
  const settled = new Map(logs.filter(l => l.action === REPORT_ACTION.settle).map(l => [callIdOf(l.resourceId), readSettlement(l).cost.toString()]));
  const actor = new Map(logs.filter(l => l.action === REPORT_ACTION.record).map(l => [callIdOf(l.resourceId), l.actor]));
  const corrected = page.length === 0 ? new Map<string, Correction>() : await corrections(tx, tenantId);
  return {
    reports: page.map(r => ({ callId: r.callId, companyId: r.companyId, projectId: r.projectId, agentId: r.agentId, runId: r.runId,
      provider: r.provider, model: r.model, inputTokens: r.inputTokens?.toString() ?? null, outputTokens: r.outputTokens?.toString() ?? null,
      receivedAt: r.receivedAt.toISOString(), reportedBy: actor.get(r.callId) ?? null, costMicros: r.costMicros?.toString() ?? null,
      settledCostMicros: settled.get(r.callId) ?? null, correctedCostMicros: corrected.get(r.callId)?.cost.toString() ?? null })),
    next: rows.length > UNKNOWN_PAGE ? page[page.length - 1].callId : null,
  };
}

export const listUnknownReports = (tx: Tx, tenantId: string, after?: string) => listTenantKeyReports(tx, tenantId, "unknown", after);
export const listKnownReports = (tx: Tx, tenantId: string, after?: string) => listTenantKeyReports(tx, tenantId, "known", after);

export type RefusedReport = Readonly<{ id: string; callId: string; reason: RefusedReason; refusedAt: string; reportedBy: string; companyId: string;
  runId: string | null; route: string; provider: string; model: string; inputTokens: number | null; outputTokens: number | null;
  /** The client sent the same report again and it was stored: nothing is missing any more. Other content under the call id does not count. */
  storedSince: boolean }>;

/** Reports a cap refused, newest first: calls the ledger does not count unless they were stored since. */
export async function listRefusedReports(tx: Tx, tenantId: string, after?: string): Promise<{ reports: RefusedReport[]; next: string | null }> {
  // A cursor names a row of this list or nothing: an id of another row must not act as a position.
  if (after && !await tx.activityLog.findFirst({ where: { id: after, tenantId, action: REPORT_ACTION.refused }, select: { id: true } })) {
    return { reports: [], next: null };
  }
  const rows = await tx.activityLog.findMany({ where: { tenantId, action: REPORT_ACTION.refused, resource: REPORT_RESOURCE },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: UNKNOWN_PAGE + 1, ...(after ? { cursor: { id: after }, skip: 1 } : {}) });
  const page = rows.slice(0, UNKNOWN_PAGE).map(r => ({ ...r, callId: callIdOf(r.resourceId)! }));
  const stored = new Map((page.length === 0 ? [] : await tx.usageReport.findMany({
    where: { tenantId, callId: { in: page.map(r => r.callId) } }, select: { callId: true, binding: true } })).map(r => [r.callId, r.binding]));
  type Details = Omit<RefusedReport, "id" | "callId" | "refusedAt" | "reportedBy" | "storedSince"> & { binding: string };
  return {
    reports: page.map(r => {
      const d = r.details as unknown as Details;
      return { id: r.id, callId: r.callId, reason: d.reason, refusedAt: r.createdAt.toISOString(), reportedBy: r.actor, companyId: d.companyId,
        runId: d.runId, route: d.route, provider: d.provider, model: d.model, inputTokens: d.inputTokens, outputTokens: d.outputTokens,
        storedSince: stored.get(r.callId) === d.binding };
    }),
    next: rows.length > UNKNOWN_PAGE ? page[page.length - 1].id : null,
  };
}

export type UnusualCacheCall = Readonly<{ id: string; callId: string; markedAt: string; reportedBy: string;
  /** Where the count was stated: a usage report, or the close of a session hold. One call can stand here once for each. */
  source: "report" | "hold"; companyId: string | null; provider: string; model: string; inputTokens: number; outputTokens: number;
  cacheWriteTokens: number; cacheReadTokens: number;
  /** What the count was priced at, and what the same call costs without the cache parts. */
  costMicros: string; withoutCacheMicros: string }>;

/** Calls whose client said practically the whole prompt was read from the cache, newest first. */
export async function listUnusualCache(tx: Tx, tenantId: string, after?: string): Promise<{ calls: UnusualCacheCall[]; next: string | null }> {
  const where = { tenantId, action: REPORT_ACTION.unusualCache };
  if (after && !await tx.activityLog.findFirst({ where: { ...where, id: after }, select: { id: true } })) return { calls: [], next: null };
  const rows = await tx.activityLog.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: UNKNOWN_PAGE + 1,
    ...(after ? { cursor: { id: after }, skip: 1 } : {}) });
  const page = rows.slice(0, UNKNOWN_PAGE);
  // A part the client did not name is absent in the row.
  type Details = Omit<UnusualCacheCall, "id" | "markedAt" | "reportedBy" | "source" | "cacheWriteTokens"> & { cacheWriteTokens?: number };
  return {
    calls: page.map(r => ({ cacheWriteTokens: 0, ...(r.details as unknown as Details), id: r.id, markedAt: r.createdAt.toISOString(),
      reportedBy: r.actor, source: r.resource === HOLD_RESOURCE ? "hold" as const : "report" as const })),
    next: rows.length > UNKNOWN_PAGE ? page[page.length - 1].id : null,
  };
}

const READ_PAGE = 100;
const CALL_ID = /^[A-Za-z0-9_:.-]{1,200}$/;

// PostgreSQL refuses NUL in text; without this it would be a 500.
const text = id.refine(v => !v.includes("\0"));
/** Reports of one company, by exactly one of: the run they name, the random source their call ids start with, or one call. */
export const UsageReportQuerySchema = z.object({
  companyId: text,
  runId: text.optional(),
  // No "_": it is a wildcard in the prefix match.
  source: z.string().regex(/^[A-Za-z0-9:.-]{16,160}$/).optional(),
  callId: z.string().regex(CALL_ID).optional(),
  after: z.string().regex(CALL_ID).optional(),
}).strict().refine(q => [q.runId, q.source, q.callId].filter(v => v !== undefined).length === 1);

export type StoredReport = Readonly<{ callId: string; runId: string | null; route: string; provider: string; model: string;
  inputTokens: string | null; outputTokens: string | null;
  /** What the ledger counts for this call; null = unknown, never zero. */
  costMicros: string | null;
  /** `priced` by the server at receipt, `settled` or `corrected` by an administrator, null while unknown. */
  costSource: "priced" | "settled" | "corrected" | null; receivedAt: string }>;
export type ReadResult =
  | { status: "ok"; reports: StoredReport[]; next: string | null }
  | { status: "invalid" | "unknown-scope" };

/**
 * One page (and one more) of the call ids under `source` that this person reported for the company, in byte order.
 * One read of the audit rows alone: a join to usage_reports could not use its key under row-level security. The byte range is what activity_log_usage_report_prefix_idx
 * serves under row-level security, and only a literal action proves its predicate (it is REPORT_ACTION.record; a
 * test compares them). `source` holds [A-Za-z0-9:.-] only, and "/" is the character after ".". For tenantTx only.
 */
export const ownCallIdsSql = (tenantId: string, companyId: string, userId: string, source: string, after?: string) => Prisma.sql`
  SELECT substr(l.resource_id, ${REPORT_RESOURCE.length + 2}::int) AS "callId" FROM activity_log l
  WHERE l.tenant_id = ${tenantId} AND l.actor = ${userId} AND l.action = 'usage.report.record' AND l.resource = ${REPORT_RESOURCE}
    AND l.resource_id ~>=~ ${resourceIdOf(`${source}.`)} AND l.resource_id ~<~ ${resourceIdOf(`${source}/`)}
    AND l.resource_id ~>~ ${resourceIdOf(after ?? "")}
    AND l.details->>'companyId' = ${companyId}
  ORDER BY l.resource_id USING ~<~ LIMIT ${READ_PAGE + 1}`;

/**
 * EK2-08: the stored reports with the cost the ledger counts, so a client can
 * check its own record of a run. `own` reader (MEMBER): a current member of the
 * company, for a run they own or for reports they sent themselves; reports of
 * somebody else are left out, so they cannot be told from none.
 */
export async function readUsageReports(tx: Tx, tenantId: string, reader: Reporter, raw: unknown): Promise<ReadResult> {
  const parsed = UsageReportQuerySchema.safeParse(raw);
  if (!parsed.success || !tenantId) return { status: "invalid" };
  const { companyId, runId, source, callId, after } = parsed.data;
  if (!await tx.company.findFirst({ where: { id: companyId, tenantId }, select: { id: true } })) return { status: "unknown-scope" };
  const own = reader.reach !== "tenant";
  if (own) {
    if (!reader.userId || !await tx.companyMember.findFirst({ where: { tenantId, companyId, userId: reader.userId,
      company: { tenantId }, user: { tenantId } }, select: { id: true } })) return { status: "unknown-scope" };
    if (runId && !await tx.run.findFirst({ where: { id: runId, ownerUserId: reader.userId, pipeline: { companyId, company: { tenantId } } },
      select: { id: true } })) return { status: "unknown-scope" };
  }
  let rows;
  if (own && source) {
    // Somebody else's reports are left out without a word, so they look exactly like none.
    const mine = (await tx.$queryRaw<{ callId: string }[]>(ownCallIdsSql(tenantId, companyId, reader.userId, source, after))).map(r => r.callId);
    const found = new Map((await tx.usageReport.findMany({ where: { tenantId, companyId, callId: { in: mine } } })).map(r => [r.callId, r]));
    rows = mine.flatMap(c => found.get(c) ?? []);
  } else {
    if (own && callId && !await tx.activityLog.findFirst({ where: { tenantId, actor: reader.userId, action: REPORT_ACTION.record,
      resource: REPORT_RESOURCE, resourceId: resourceIdOf(callId) }, select: { id: true } })) return { status: "ok", reports: [], next: null };
    rows = await tx.usageReport.findMany({
      where: { tenantId, companyId, ...(runId ? { runId } : {}),
        AND: [callId ? { callId } : source ? { callId: { startsWith: `${source}.` } } : {}, after ? { callId: { gt: after } } : {}] },
      orderBy: { callId: "asc" }, take: READ_PAGE + 1,
    });
  }
  const page = rows.slice(0, READ_PAGE);
  const open = page.filter(r => r.route === "tenant-key" && r.costMicros === null);
  const logs = open.length === 0 ? [] : await tx.activityLog.findMany({
    where: { ...settlementsOf(tenantId), resourceId: { in: open.map(r => resourceIdOf(r.callId)) } },
    select: { resourceId: true, details: true } });
  const settled = new Map(logs.map(l => { const v = readSettlement(l); return [v.callId, v] as const; }));
  const corrected = page.some(r => r.route === "tenant-key")
    ? await corrections(tx, tenantId, { details: { path: ["companyId"], equals: companyId } }) : new Map<string, Correction>();
  return {
    status: "ok",
    reports: page.map(r => {
      const statement = settled.get(r.callId);
      if (statement && statement.binding !== r.binding) throw new Error("Invalid usage settlement");
      const correction = corrected.get(r.callId);
      if (correction && correction.binding !== r.binding) throw new Error("Invalid usage correction");
      const cost = correction?.cost ?? r.costMicros ?? statement?.cost ?? null;
      return { callId: r.callId, runId: r.runId, route: r.route, provider: r.provider, model: r.model,
        inputTokens: r.inputTokens?.toString() ?? null, outputTokens: r.outputTokens?.toString() ?? null,
        costMicros: cost === null ? null : cost.toString(),
        costSource: correction ? "corrected" as const : r.costMicros !== null ? "priced" as const : statement ? "settled" as const : null,
        receivedAt: r.receivedAt.toISOString() };
    }),
    next: rows.length > READ_PAGE ? page[page.length - 1].callId : null,
  };
}

const SETTLEMENT_READ = 1_000;

/** Unknown-cost reports with a statement or a reservation that count for this call: received since `start`, or on this run. */
async function settledReports(tx: Tx, tenantId: string, ids: { companyId: string; runId: string }, start: Date) {
  const found: { cost: bigint; inPeriod: boolean; onRun: boolean; companyId: string; projectId: string | null; agentId: string | null }[] = [];
  for (let cursor: string | undefined; ;) {
    // A settlement is written after its report, with the same database clock, so one of this period's reports is itself in the period.
    const logs = await tx.activityLog.findMany({
      where: { ...countedOf(tenantId), OR: [{ createdAt: { gte: start } }, { details: { path: ["runId"], equals: ids.runId } }] },
      select: { id: true, action: true, resourceId: true, details: true }, orderBy: { id: "asc" }, take: SETTLEMENT_READ,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    // A statement replaces the reservation, on whichever page it stands: it is found by itself, so the bound row is dropped.
    const bounds = logs.filter(l => l.action === REPORT_ACTION.bound).map(l => l.resourceId!);
    const stated = new Set(bounds.length === 0 ? [] : (await tx.activityLog.findMany({
      where: { ...settlementsOf(tenantId), resourceId: { in: bounds } }, select: { resourceId: true } })).map(l => l.resourceId));
    const byCall = new Map(logs.filter(l => l.action === REPORT_ACTION.settle || !stated.has(l.resourceId))
      .map(l => { const v = readSettlement(l); return [v.callId, v] as const; }));
    const rows = byCall.size === 0 ? [] : await tx.usageReport.findMany({
      where: { tenantId, route: "tenant-key", costMicros: null, callId: { in: [...byCall.keys()] } },
      select: { callId: true, binding: true, companyId: true, projectId: true, agentId: true, runId: true, receivedAt: true },
    });
    for (const r of rows) {
      const v = byCall.get(r.callId)!;
      if (v.binding !== r.binding) throw new Error("Invalid usage settlement");
      const inPeriod = r.receivedAt >= start;
      const onRun = r.companyId === ids.companyId && r.runId === ids.runId;
      if (inPeriod || onRun) found.push({ cost: v.cost, inPeriod, onRun, companyId: r.companyId, projectId: r.projectId, agentId: r.agentId });
    }
    if (logs.length < SETTLEMENT_READ) return found;
    cursor = logs[logs.length - 1].id;
  }
}

export type ClientUsage = Readonly<{
  /**
   * Known cost (priced here, or settled or corrected by an administrator) of tenant-key reports received since the period start, per scope.
   * `tenant` and `company` also hold the calls of client sessions that reserved (session-hold-ledger.ts): open ones at their worst case.
   */
  tenant: bigint; company: bigint; project: bigint; agent: bigint; run: bigint;
  /** Tenant-key reports of unknown, unsettled cost (never counted as zero): anywhere in the tenant this period, or on this run. */
  unknownCostCalls: number;
}>;

/**
 * Client-reported tenant-key spend for the scopes of one call. Period by
 * received_at (server clock), the same month the spend store measures. The run
 * scope is lifetime, like the other run sums.
 */
export async function clientUsage(tx: Tx, tenantId: string,
    ids: { companyId: string; projectId: string; agentId: string; runId: string }, start: Date): Promise<ClientUsage> {
  const base = { tenantId, route: "tenant-key", costMicros: { not: null } } as const;
  const period = { receivedAt: { gte: start } };
  const sum = async (where: Prisma.UsageReportWhereInput) =>
    (await tx.usageReport.aggregate({ where: { ...base, ...where }, _sum: { costMicros: true } }))._sum.costMicros ?? 0n;
  // Tenant-wide: a tenant budget covers every company. Plus this run's lifetime (a task budget is lifetime).
  const unknown = await tx.usageReport.count({
    where: { tenantId, route: "tenant-key", costMicros: null, OR: [period, { companyId: ids.companyId, runId: ids.runId }] },
  });
  const settled = unknown === 0 ? [] : await settledReports(tx, tenantId, ids, start);
  // A correction adds the difference to what the report counts as already, in the report's own month and scopes.
  const corrected = [...(await corrections(tx, tenantId, { OR: [{ createdAt: { gte: start } },
    ...(ids.runId ? [{ details: { path: ["runId"], equals: ids.runId } }] : [])] })).values()].map(c => ({ ...c, cost: c.cost - c.base,
    inPeriod: c.receivedAt >= start, onRun: ids.runId !== "" && c.companyId === ids.companyId && c.runId === ids.runId }));
  const counted = [...settled, ...corrected];
  const add = (counts: (r: (typeof counted)[number]) => boolean) => counted.reduce((total, r) => counts(r) ? total + r.cost : total, 0n);
  const sessions = await sessionExposure(tx, tenantId, ids.companyId, start);
  const inCompany = (r: (typeof counted)[number]) => r.inPeriod && r.companyId === ids.companyId;
  return {
    tenant: await sum(period) + add(r => r.inPeriod) + sessions.tenant,
    company: await sum({ ...period, companyId: ids.companyId }) + add(inCompany) + sessions.company,
    project: await sum({ ...period, companyId: ids.companyId, projectId: ids.projectId }) + add(r => inCompany(r) && r.projectId === ids.projectId),
    agent: await sum({ ...period, companyId: ids.companyId, agentId: ids.agentId }) + add(r => inCompany(r) && r.agentId === ids.agentId),
    run: await sum({ companyId: ids.companyId, runId: ids.runId }) + add(r => r.onRun),
    unknownCostCalls: unknown - settled.length,
  };
}
