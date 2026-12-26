// KOD-10 / KOD-11: a server-side reservation for one paid call that a client
// session (`braavo code`, a goal, task, routine or chat of the daemon) makes on
// the customer's own key. Table spend_session_holds, kind `code`. Rules and
// answers: modules/spend-cap/session-holds.md.
//
// The client sends sizes, never an amount or content; the price comes from the
// server's table. Every write takes the tenant's spend fence, the row lock all
// other admissions use, so two reservations never see the same free room. A
// call that cost more than its hold is recorded in full and never halts the
// tenant: the client's own limits, not a broken provider, cause that.
import { createHash } from "node:crypto";
import { Prisma, type SpendSessionHold } from "@prisma/client";
import { z } from "zod";
import { LOCAL_PROVIDERS, type AIProviderType } from "../services/ai-client";
import { cacheTokens, settledMicros, worstCaseMicros, type CacheTokens } from "../modules/spend-cap/route-policy";
import { validateBudgetInput } from "../modules/company/budget";
import { platformExposure } from "../modules/jobs/goal-budget-check";
import { clientUsage, markUnusualCache, MEMBER_MAX_TOKENS, takeFence, type Reporter } from "./usage-report-store";
import { HOLD_ACTION, HOLD_RESOURCE, holdResourceId } from "./session-hold-ledger";
import { tenantTx } from "./db";
import { runWithTenant } from "./tenant-context";

type Tx = Prisma.TransactionClient;

const PROVIDERS = ["ANTHROPIC", "OPENAI", "GOOGLE", "MISTRAL", "GROQ", "OPENROUTER", "DEEPSEEK", "KIMI", "QWEN",
  "CEREBRAS", "ZHIPU", "OLLAMA", "LMSTUDIO", "CUSTOM"] as const;
const tokens = z.number().int().min(0).max(1_000_000_000);

export const SessionHoldSchema = z.object({
  version: z.literal("session-hold.v1"),
  // The pattern of a usage report's call id: both name the same call.
  callId: z.string().regex(/^[A-Za-z0-9_:.-]{1,200}$/),
  sessionId: z.string().regex(/^[A-Za-z0-9_:.-]{1,200}$/),
  /** The platform company the work belongs to. Left out: the call counts against the tenant only. */
  companyId: z.string().min(1).max(200).optional(),
  provider: z.enum(PROVIDERS),
  model: z.string().regex(/^[A-Za-z0-9._:/@+-]{1,200}$/),
  /** UTF-8 bytes of everything sent. */
  inputBytes: z.number().int().min(1).max(100_000_000),
  messageCount: z.number().int().min(1).max(100_000),
  maxOutputTokens: z.number().int().min(1).max(10_000_000),
}).strict();
export type SessionHoldRequest = z.infer<typeof SessionHoldSchema>;
/** The hold is described again when it is closed: only the same call closes it. */
/** The written and read parts lie inside `inputTokens`; a client that does not send them is priced as before. */
export const SessionSettleSchema = z.object({ hold: SessionHoldSchema, inputTokens: tokens, outputTokens: tokens,
  cacheWriteTokens: tokens.optional(), cacheReadTokens: tokens.optional() }).strict()
  .refine(s => (s.cacheWriteTokens ?? 0) + (s.cacheReadTokens ?? 0) <= s.inputTokens);
export const SessionCancelSchema = z.object({ hold: SessionHoldSchema }).strict();

export type RefuseReason = "budget" | "unpriced" | "unknown-cost" | "company-needed" | "budget-unreadable" | "halted" | "open-limit" | "quota";
export type ReserveResult =
  | { status: "reserved"; maximumMicros: string }
  | { status: "not-required" }
  | { status: "refused"; reason: RefuseReason }
  | { status: "conflict" | "invalid" | "unknown-scope" };
export type CloseResult =
  | { status: "settled"; actualMicros: string }
  | { status: "cancelled" }
  | { status: "conflict" | "invalid" | "unknown-hold" };

/** Holds one person may have open: calls side by side, plus those a stopped client left behind. */
export const OPEN_HOLDS_PER_PERSON = 50;
/** New holds per tenant in 24 hours. Rows are kept, so growth is bounded here. */
export const DAILY_HOLD_QUOTA = 10_000;
/** Of those, new holds one MEMBER may add, so one member cannot use up the tenant's quota. */
export const MEMBER_DAILY_HOLD_QUOTA = 2_000;
/** Input of one MEMBER call in bytes: MEMBER_MAX_TOKENS at four bytes a token. */
export const MEMBER_MAX_BYTES = 8_000_000;
/** How many times its reservation a MEMBER's call may cost; above that the sweep closes it at the reservation. */
export const MEMBER_OVERRUN = 10n;
const COMPANY_READ_CAP = 1_000;

export function holdBinding(tenantId: string, userId: string, r: SessionHoldRequest): string {
  return `sh1:${createHash("sha256").update(JSON.stringify([tenantId, userId, r.version, r.callId, r.sessionId, r.companyId ?? null,
    r.provider, r.model, r.inputBytes, r.messageCount, r.maxOutputTokens])).digest("hex")}`;
}

const toMicros = (value: unknown): bigint | null => {
  if (value == null) return null;
  const amount = Math.round(Number(value) * 1e6);
  if (!Number.isSafeInteger(amount) || amount < 0) throw new Error("Invalid budget");
  return BigInt(amount);
};
/** A company's monthly budget; null when it has none. Malformed data throws. */
const companyLimit = (config: unknown): bigint | null => {
  if (config !== null && config !== undefined && (typeof config !== "object" || Array.isArray(config))) throw new Error("Invalid company config");
  const raw = (config as Record<string, unknown> | null | undefined)?.monthlyBudgetUsd;
  if (raw == null) return null;
  const parsed = validateBudgetInput(raw);
  if (!parsed.ok) throw new Error("Invalid company budget");
  return toMicros(parsed.value);
};

export type Limits = { tenant: bigint | null; company: bigint | null };
/** The budgets this call counts against, or why it cannot be measured against them. */
export async function limitsOf(tx: Tx, tenantId: string, companyId: string | undefined): Promise<Limits | RefuseReason> {
  try {
    const tenant = await tx.tenant.findUnique({ where: { id: tenantId }, select: { monthlyBudgetUsd: true } });
    if (!tenant) return "budget-unreadable";
    if (companyId) {
      const company = await tx.company.findFirst({ where: { id: companyId, tenantId }, select: { config: true } });
      return company ? { tenant: toMicros(tenant.monthlyBudgetUsd), company: companyLimit(company.config) } : "budget-unreadable";
    }
    // Without a company the call could belong to any of them: with one company budget set it must say which.
    const companies = await tx.company.findMany({ where: { tenantId }, select: { config: true }, take: COMPANY_READ_CAP + 1 });
    if (companies.length > COMPANY_READ_CAP || companies.some(c => companyLimit(c.config) !== null)) return "company-needed";
    return { tenant: toMicros(tenant.monthlyBudgetUsd), company: null };
  } catch (err) {
    // A database failure must fail the request; only unreadable budget data is an answer.
    if (err instanceof Error && err.message.startsWith("Invalid ")) return "budget-unreadable";
    throw err;
  }
}

/** Neither budget is set: nothing to measure against. */
export const noBudget = (l: Limits | RefuseReason) => typeof l !== "string" && l.tenant === null && l.company === null;

/** Reserve the worst case of one call before the client sends it. Call inside tenantTx. */
export async function reserveSessionHold(tx: Tx, tenantId: string, person: Reporter, raw: unknown): Promise<ReserveResult> {
  const parsed = SessionHoldSchema.safeParse(raw);
  if (!parsed.success || !tenantId || !person.userId) return { status: "invalid" };
  const r = parsed.data;
  const { companyId } = r;
  const member = person.reach !== "tenant";
  if (member && (r.inputBytes > MEMBER_MAX_BYTES || r.maxOutputTokens > MEMBER_MAX_TOKENS)) return { status: "invalid" };
  if (!await tx.user.findFirst({ where: { id: person.userId, tenantId }, select: { id: true } })) return { status: "unknown-scope" };
  if (companyId && !await tx.company.findFirst({ where: { id: companyId, tenantId, status: "ACTIVE",
    ...(person.reach === "tenant" ? {} : { members: { some: { tenantId, userId: person.userId } } }) }, select: { id: true } })) {
    return { status: "unknown-scope" };
  }
  // A model on the customer's own machine costs nothing. A "cloud" model behind the same endpoint, or a custom endpoint, may.
  if (LOCAL_PROVIDERS.has(r.provider as AIProviderType) && r.provider !== "CUSTOM" && !/cloud/i.test(r.model)) return { status: "not-required" };
  if (noBudget(await limitsOf(tx, tenantId, companyId))) return { status: "not-required" };

  const at = await takeFence(tx, tenantId);
  const binding = holdBinding(tenantId, person.userId, r);
  const key = { tenantId, callId: r.callId };
  const prior = await tx.spendSessionHold.findUnique({ where: { tenantId_callId: key } });
  if (prior) {
    return prior.state === "open" && prior.binding === binding ? { status: "reserved", maximumMicros: prior.maximum.toString() } : { status: "conflict" };
  }
  if (await tx.usageReport.findUnique({ where: { tenantId_callId: key }, select: { callId: true } })) return { status: "conflict" };
  const refused = (reason: RefuseReason): ReserveResult => ({ status: "refused", reason });
  // Read again under the fence: every budget change before this moment counts.
  const limits = await limitsOf(tx, tenantId, companyId);
  if (typeof limits === "string") return refused(limits);
  if (noBudget(limits)) return { status: "not-required" };
  const maximum = LOCAL_PROVIDERS.has(r.provider as AIProviderType) ? null : worstCaseMicros(r.model, r);
  if (maximum === null) return refused("unpriced");
  const fence = await tx.spendFence.findUnique({ where: { tenantId }, select: { halted: true } });
  if (!fence || fence.halted) return refused("halted");
  // The server's own calls (research, compare, chat) use the same table but not a client's allowance.
  const codeHolds = { tenantId, sessionKind: "code" };
  if (await tx.spendSessionHold.count({ where: { ...codeHolds, userId: person.userId, state: "open" } }) >= OPEN_HOLDS_PER_PERSON) return refused("open-limit");
  const createdAt = { gte: new Date(at.getTime() - 86_400_000) };
  if (await tx.spendSessionHold.count({ where: { ...codeHolds, createdAt } }) >= DAILY_HOLD_QUOTA ||
      (member && await tx.spendSessionHold.count({ where: { ...codeHolds, userId: person.userId, createdAt } }) >= MEMBER_DAILY_HOLD_QUOTA)) {
    return refused("quota");
  }
  const start = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1));
  // Client reports and session holds of the month; a call of unknown cost cannot be measured, so nothing more is allowed.
  const client = await clientUsage(tx, tenantId, { companyId: companyId ?? "", projectId: "", agentId: "", runId: "" }, start);
  if (client.unknownCostCalls > 0) return refused("unknown-cost");
  if (limits.tenant !== null && await platformExposure(tx, tenantId, null, start) + client.tenant + maximum > limits.tenant) return refused("budget");
  if (limits.company !== null && await platformExposure(tx, tenantId, companyId!, start) + client.company + maximum > limits.company) {
    return refused("budget");
  }
  await tx.spendSessionHold.create({ data: { ...key, userId: person.userId, binding, companyId: companyId ?? null, sessionKind: "code",
    sessionId: r.sessionId, model: r.model, keySource: "tenant", payer: "tenant", maximum, state: "open" } });
  await tx.activityLog.create({ data: { tenantId, actor: person.userId, action: HOLD_ACTION.reserve, resource: HOLD_RESOURCE,
    resourceId: holdResourceId(r.callId), createdAt: at, details: { companyId: companyId ?? null, sessionId: r.sessionId,
      provider: r.provider, model: r.model, maximumMicros: maximum.toString() } } });
  return { status: "reserved", maximumMicros: maximum.toString() };
}

/** The caller's own hold under the fence. Somebody else's answers like one that does not exist. */
async function ownHold(tx: Tx, tenantId: string, userId: string, callId: string) {
  const at = await takeFence(tx, tenantId);
  const row = await tx.spendSessionHold.findUnique({ where: { tenantId_callId: { tenantId, callId } } });
  return { at, row: row && row.sessionKind === "code" && row.userId === userId ? row : null };
}

/** The counts an amount was settled from. */
export type UsedTokens = Readonly<{ inputTokens: number; outputTokens: number; answeredModel?: string } & CacheTokens>;

/**
 * Close an open hold: `actual` null cancels it. Under the tenant's fence.
 * `used`: the counts the caller knows; its audit row keeps them with the cache
 * parts, so that the amount can be explained later. A part nobody named is absent, never zero.
 */
export async function closeHold(tx: Tx, row: SpendSessionHold, at: Date, actor: string, action: string, actual: bigint | null,
    used?: UsedTokens) {
  const { tenantId, callId, companyId, sessionId, model } = row;
  await tx.spendSessionHold.update({ where: { tenantId_callId: { tenantId, callId }, state: "open" },
    data: actual === null ? { state: "cancelled", closedAt: at } : { state: "settled", actual, closedAt: at } });
  const overrun = actual !== null && actual > row.maximum;
  const entry = { tenantId, actor, resource: HOLD_RESOURCE, resourceId: holdResourceId(callId), createdAt: at,
    details: { companyId, sessionId, model, maximumMicros: row.maximum.toString(), actualMicros: actual?.toString() ?? null, overrun,
      ...(used ? { inputTokens: used.inputTokens, outputTokens: used.outputTokens, ...cacheTokens(used),
        ...(used.answeredModel ? { answeredModel: used.answeredModel } : {}) } : {}) } };
  await tx.activityLog.create({ data: { ...entry, action } });
  if (overrun) await tx.activityLog.create({ data: { ...entry, actor: "system", action: HOLD_ACTION.overrun } });
}

/** What the call used, priced here. The same statement again is answered the same; anything else on a closed hold is a conflict. */
export async function settleSessionHold(tx: Tx, tenantId: string, person: Reporter, callId: string, raw: unknown): Promise<CloseResult> {
  const { userId } = person;
  const parsed = SessionSettleSchema.safeParse(raw);
  if (!parsed.success || !tenantId || !userId || parsed.data.hold.callId !== callId) return { status: "invalid" };
  const { hold, inputTokens, outputTokens } = parsed.data;
  // The same bound as a MEMBER's usage report.
  if (person.reach !== "tenant" && Math.max(inputTokens, outputTokens) > MEMBER_MAX_TOKENS) return { status: "invalid" };
  const { at, row } = await ownHold(tx, tenantId, userId, callId);
  if (!row) return { status: "unknown-hold" };
  if (row.binding !== holdBinding(tenantId, userId, hold)) return { status: "conflict" };
  const actual = settledMicros(row.model, inputTokens, outputTokens, parsed.data);
  // The model lost its price since the reservation: leave it open, the sweep closes it at its worst case.
  if (actual === null) return { status: "conflict" };
  if (row.state !== "open") {
    return row.state === "settled" && row.actual === actual ? { status: "settled", actualMicros: actual.toString() } : { status: "conflict" };
  }
  // The held amount bounds a real call, so a MEMBER cannot reserve next to nothing and then state a fortune.
  if (person.reach !== "tenant" && actual > MEMBER_OVERRUN * row.maximum) return { status: "invalid" };
  await closeHold(tx, row, at, userId, HOLD_ACTION.settle, actual, parsed.data);
  await markUnusualCache(tx, tenantId, userId, at, "hold", { ...parsed.data, callId, companyId: row.companyId, provider: hold.provider,
    model: row.model }, actual);
  return { status: "settled", actualMicros: actual.toString() };
}

/** The client says the call was surely not charged: it never left, or the provider refused it before any work. */
export async function cancelSessionHold(tx: Tx, tenantId: string, userId: string, callId: string, raw: unknown): Promise<CloseResult> {
  const parsed = SessionCancelSchema.safeParse(raw);
  if (!parsed.success || !tenantId || !userId || parsed.data.hold.callId !== callId) return { status: "invalid" };
  const { at, row } = await ownHold(tx, tenantId, userId, callId);
  if (!row) return { status: "unknown-hold" };
  if (row.binding !== holdBinding(tenantId, userId, parsed.data.hold)) return { status: "conflict" };
  if (row.state === "cancelled") return { status: "cancelled" };
  if (row.state !== "open") return { status: "conflict" };
  await closeHold(tx, row, at, userId, HOLD_ACTION.cancel, null);
  return { status: "cancelled" };
}

const SWEEP_PAGE = 100;
const SWEEP_MAX = 5_000;

/**
 * Close holds nobody closed (the client or this server crashed, went offline or
 * could not read the usage) at their worst case, whatever their kind. Never cancelled: the call may have been
 * charged. Binds the tenant itself; `graceMs` must be longer than any call.
 */
export async function sweepSessionHolds(tenantId: string, opts: { now: number; graceMs: number }): Promise<number> {
  const cutoff = new Date(opts.now - opts.graceMs);
  return runWithTenant(tenantId, async () => {
    let settled = 0;
    while (settled < SWEEP_MAX) {
      const done = await tenantTx(async tx => {
        const where = { tenantId, state: "open", createdAt: { lte: cutoff } };
        // Most tenants have none: look before taking the lock.
        if (!await tx.spendSessionHold.findFirst({ where, select: { callId: true } })) return 0;
        const at = await takeFence(tx, tenantId);
        const rows = await tx.spendSessionHold.findMany({ where, orderBy: [{ createdAt: "asc" }, { callId: "asc" }], take: SWEEP_PAGE });
        for (const row of rows) await closeHold(tx, row, at, "system", HOLD_ACTION.worstCase, row.maximum);
        return rows.length;
      }, { timeout: 30_000 });
      settled += done;
      if (done < SWEEP_PAGE) break;
    }
    return settled;
  });
}
