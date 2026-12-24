// EK2-02 d: the platform's own check of the budget posture a goal review is
// bound to. Design and limits: modules/jobs/goal-verification.md.
//
// The daemon states its posture; nothing here takes that statement as proof.
// Budgets come from the server's company and tenant rows, spend from the
// server's ledgers (runs, steps, spend holds, usage reports), and the daemon's
// own reports must add up to exactly what the server stored for them. Anything
// different, unreadable or still of unknown cost refuses the review.
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { LOCAL_PROVIDERS, type AIProviderType } from "../../services/ai-client";
import { clientUsage, REPORT_RESOURCE } from "../../lib/usage-report-store";
import { validateBudgetInput } from "../company/budget";
import { tenantTx } from "../../lib/db";

type Tx = Prisma.TransactionClient;

const PROVIDERS = ["ANTHROPIC", "OPENAI", "GOOGLE", "MISTRAL", "GROQ", "OPENROUTER", "DEEPSEEK", "KIMI", "QWEN",
  "CEREBRAS", "ZHIPU", "OLLAMA", "LMSTUDIO"] as const;
const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const usd = z.number().finite().min(0);
const line = { budgetUsd: usd.nullable(), spentUsd: usd, unpricedCalls: z.number().int().safe().min(0) };

export const BudgetPostureSchema = z.object({
  version: z.literal("budget-posture-v2"),
  /** First instant of the UTC month the daemon measured. */
  monthStart: z.string().datetime(),
  /** The PLATFORM company the daemon's reports are filed under. */
  companyId: id,
  /** Random prefix of this daemon's call ids for that company: names its reports and no others. */
  source: z.string().regex(/^[a-f0-9]{32}$/),
  company: z.object(line).strict(),
  participants: z.array(z.object({ agentId: id, provider: z.enum(PROVIDERS),
    model: z.string().regex(/^[A-Za-z0-9._:/@+-]{1,200}$/), route: z.enum(["local", "tenant-key"]), ...line }).strict()).min(1).max(200),
  /** Everything the daemon ever reported under `source`, with the costs the server answered. */
  reported: z.object({ calls: z.number().int().safe().min(0), costMicros: z.string().regex(/^(0|[1-9][0-9]{0,17})$/),
    unknownCostCalls: z.number().int().safe().min(0) }).strict(),
}).strict();
export type BudgetPosture = z.infer<typeof BudgetPostureSchema>;

export type BudgetRefusal = "ledger-off" | "posture-invalid" | "period" | "participant" | "company" | "budget-unreadable"
  | "budget-mismatch" | "reports-mismatch" | "unknown-cost" | "budget-used";

/** Distinct runs with a settled hold this month; more is refused rather than summed in part. */
const RUN_READ_CAP = 50_000;
const CHUNK = 5_000;

const micros = (value: unknown): bigint | null => {
  if (value == null) return null;
  const amount = Math.round(Number(value) * 1e6);
  if (!Number.isSafeInteger(amount) || amount < 0) throw new Error("Invalid spend amount");
  return BigInt(amount);
};

/** A budget that is set must hold on the posture's own numbers too. */
const holds = (l: { budgetUsd: number | null; spentUsd: number; unpricedCalls: number }) =>
  l.budgetUsd === null || (l.spentUsd < l.budgetUsd && l.unpricedCalls === 0);

/**
 * Spend plus open holds of the month outside client reports, for the tenant or
 * one company. Same rule as the provider authority: run and step costs overlap
 * settled holds of the same runs (the larger counts), a hold settled this month
 * for an older run is added, open holds count at their worst case. With an
 * agent, only its own steps and holds (a run's cost names no agent).
 */
export async function platformExposure(tx: Tx, tenantId: string, companyId: string | null, start: Date, agentId?: string): Promise<bigint> {
  const scope = companyId === null ? {} : { companyId };
  const agent = agentId === undefined ? {} : { agentId };
  const run = { createdAt: { gte: start }, pipeline: { ...scope, company: { tenantId } } };
  const runs = agentId !== undefined ? 0n : micros((await tx.run.aggregate({ where: run, _sum: { costUsd: true } }))._sum.costUsd) ?? 0n;
  const steps = micros((await tx.runStep.aggregate({ where: { run, ...agent }, _sum: { costUsd: true } }))._sum.costUsd) ?? 0n;
  const open = (await tx.spendHold.aggregate({ where: { tenantId, ...scope, ...agent, state: "open" }, _sum: { maximum: true } }))._sum.maximum ?? 0n;
  const settled = await tx.spendHold.groupBy({ by: ["runId"], orderBy: { runId: "asc" }, take: RUN_READ_CAP + 1,
    where: { tenantId, ...scope, ...agent, state: "settled", closedAt: { gte: start } }, _sum: { actual: true } });
  if (settled.length > RUN_READ_CAP) throw new Error("Too many settled runs");
  let current = 0n;
  let older = 0n;
  for (let i = 0; i < settled.length; i += CHUNK) {
    const part = settled.slice(i, i + CHUNK);
    const found = await tx.run.findMany({ where: { ...run, id: { in: part.map(p => p.runId) } }, select: { id: true } });
    const thisMonth = new Set(found.map(r => r.id));
    for (const p of part) {
      if (thisMonth.has(p.runId)) current += p._sum.actual ?? 0n;
      else older += p._sum.actual ?? 0n;
    }
  }
  const legacy = runs > steps ? runs : steps;
  return (legacy > current ? legacy : current) + older + open;
}

/**
 * The byte range that holds exactly the texts starting with `prefix`: from it (included) up to `end`
 * (excluded). UTF-8 keeps the order of the code points, so `end` is the prefix with its last code
 * point raised by one; the last code point there is carries over to the one before it. LIKE would
 * read `%`, `_` and a backslash in the prefix as pattern signs; a range has none.
 */
export function prefixRange(prefix: string): { from: string; end: string } {
  // Lone surrogates have no UTF-8 form, and Postgres text holds no NUL.
  if (/[\p{Surrogate}\0]/u.test(prefix)) throw new Error("Prefix is not storable text");
  const points = Array.from(prefix, c => c.codePointAt(0) ?? 0);
  while (points.at(-1) === 0x10ffff) points.pop();
  const last = points.pop();
  if (last === undefined) throw new Error("Prefix has no upper bound");
  // The surrogates between U+D7FF and U+E000 are no characters.
  return { from: prefix, end: String.fromCodePoint(...points, last === 0xd7ff ? 0xe000 : last + 1) };
}

// The three reads by prefix. `~>=~` and `~<~` compare bytes in every collation and are leakproof, so
// row-level security lets them into the text_pattern_ops indexes; LIKE (Prisma's startsWith) is not, and
// read every row of the tenant. Prisma's gte/lt would compare in the database collation. For tenantTx only.
/** Reports under a call id prefix, per company and route. Served by usage_reports_tenant_call_prefix_idx. */
export const reportGroupsSql = (tenantId: string, prefix: string) => {
  const { from, end } = prefixRange(prefix);
  return Prisma.sql`SELECT company_id AS "companyId", route, count(*) AS calls, count(cost_micros) AS known,
      coalesce(sum(cost_micros), 0)::text AS "costMicros"
    FROM usage_reports WHERE tenant_id = ${tenantId} AND call_id ~>=~ ${from} AND call_id ~<~ ${end}
    GROUP BY company_id, route`;
};
/** Reports under a call id prefix that one company received since `since`. The zone is written out, so no session setting can move the start. */
export const reportsSinceSql = (tenantId: string, companyId: string, since: Date, prefix: string) => {
  const { from, end } = prefixRange(prefix);
  return Prisma.sql`SELECT count(*) AS n FROM usage_reports
    WHERE tenant_id = ${tenantId} AND company_id = ${companyId} AND received_at >= ${since.toISOString()}::timestamptz
      AND call_id ~>=~ ${from} AND call_id ~<~ ${end}`;
};
/**
 * Audit rows of one person's reports under a call id prefix. Served by activity_log_usage_report_prefix_idx,
 * whose predicate only a literal action proves in every plan (it is REPORT_ACTION.record; a test compares them).
 */
export const reportAuditSql = (tenantId: string, userId: string, prefix: string) => {
  const { from, end } = prefixRange(`${REPORT_RESOURCE}:${prefix}`);
  return Prisma.sql`SELECT count(*) AS n FROM activity_log
    WHERE tenant_id = ${tenantId} AND actor = ${userId} AND action = 'usage.report.record' AND resource = ${REPORT_RESOURCE}
      AND resource_id ~>=~ ${from} AND resource_id ~<~ ${end}`;
};
type ReportGroup = { companyId: string; route: string; calls: bigint; known: bigint; costMicros: string };

/**
 * Null when the server's own data supports the posture, else why not. Reads
 * only; call inside tenantTx. A read that fails is a refusal, never a pass.
 */
export async function budgetRefusal(tx: Tx, auth: { tenantId: string; userId: string }, raw: unknown, now = new Date()): Promise<BudgetRefusal | null> {
  // Without the spend ledger there is nothing to compare with: never confirm blind.
  if (process.env.PROVIDER_SPEND_CAP !== "true") return "ledger-off";
  const parsed = BudgetPostureSchema.safeParse(raw);
  if (!parsed.success) return "posture-invalid";
  const { companyId, source, company: claimed, participants, reported } = parsed.data;
  const { tenantId, userId } = auth;
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  if (Date.parse(parsed.data.monthStart) !== start.getTime()) return "period";
  if (new Set(participants.map(p => p.agentId)).size !== participants.length) return "participant";
  for (const p of participants) {
    const local = LOCAL_PROVIDERS.has(p.provider as AIProviderType);
    // Ollama "cloud" models are metered upstream and priced nowhere.
    if ((p.route === "local") !== local || (local && /cloud/i.test(p.model)) || !holds(p)) return "participant";
  }
  if (!holds(claimed)) return "budget-used";
  try {
    const company = await tx.company.findFirst({
      where: { id: companyId, tenantId, status: "ACTIVE", members: { some: { tenantId, userId } } },
      select: { config: true, tenant: { select: { monthlyBudgetUsd: true } } } });
    if (!company) return "company";
    const config = company.config;
    if (config !== null && (typeof config !== "object" || Array.isArray(config))) return "budget-unreadable";
    const stored = config?.monthlyBudgetUsd;
    const budget = stored == null ? null : validateBudgetInput(stored);
    if (budget && !budget.ok) return "budget-unreadable";
    const limit = budget ? micros(budget.value) : null;
    if (limit !== micros(claimed.budgetUsd)) return "budget-mismatch";
    const tenantLimit = micros(company.tenant.monthlyBudgetUsd);

    // Every report under this source: one company, one route, this person, the same count and the same cost.
    const prefix = `${source}.`;
    const groups = await tx.$queryRaw<ReportGroup[]>(reportGroupsSql(tenantId, prefix));
    if (groups.length > 1 || groups.some(g => g.companyId !== companyId || g.route !== "tenant-key")) return "reports-mismatch";
    const calls = Number(groups[0]?.calls ?? 0);
    const known = Number(groups[0]?.known ?? 0);
    if (calls !== reported.calls || calls - known !== reported.unknownCostCalls ||
        BigInt(groups[0]?.costMicros ?? 0) !== BigInt(reported.costMicros)) return "reports-mismatch";
    // The daemon metered customer-key work this month but reported nothing this month (an hour of room for its clock).
    const spent = claimed.spentUsd > 0 || participants.some(p => p.route === "tenant-key" && (p.spentUsd > 0 || p.unpricedCalls > 0));
    if (spent) {
      const [recent] = await tx.$queryRaw<{ n: bigint }[]>(reportsSinceSql(tenantId, companyId, new Date(start.getTime() - 3_600_000), prefix));
      if (recent.n === 0n) return "reports-mismatch";
    }
    const [mine] = await tx.$queryRaw<{ n: bigint }[]>(reportAuditSql(tenantId, userId, prefix));
    if (Number(mine.n) !== calls) return "reports-mismatch";

    // Budgets are judged on the server's total, which other people, devices and platform runs also feed.
    const client = await clientUsage(tx, tenantId, { companyId, projectId: "", agentId: "", runId: "" }, start);
    if (client.unknownCostCalls !== 0) return "unknown-cost";
    if (limit !== null && await platformExposure(tx, tenantId, companyId, start) + client.company >= limit) return "budget-used";
    if (tenantLimit !== null && await platformExposure(tx, tenantId, null, start) + client.tenant >= tenantLimit) return "budget-used";
    return null;
  } catch (err) {
    // A snapshot conflict is the caller's to retry; any other failure refuses.
    if (snapshotConflict(err)) throw err;
    return "budget-unreadable";
  }
}

/** Postgres refused the snapshot (serialization failure or deadlock), as Prisma reports it. */
function snapshotConflict(err: unknown): boolean {
  const e = err as { code?: string; meta?: { code?: string } } | null;
  return e?.code === "P2034" || (e?.code === "P2010" && (e.meta?.code === "40001" || e.meta?.code === "40P01"));
}

/**
 * EK2-02 e: every figure the check adds up (budgets, reports, runs, steps,
 * open and settled holds, client usage) is read in ONE repeatable-read
 * snapshot, so a hold that settles during the check counts once, as open or
 * as settled, never twice and never not at all. Plain reads take no row lock,
 * so running steps are not slowed. Postgres does not raise a serialization
 * failure for a transaction that only reads at this level; should it ever
 * refuse the snapshot, the check runs once more and then refuses. The tenant
 * comes from the request's tenant context, as for any tenantTx.
 */
export async function goalBudgetRefusal(auth: { tenantId: string; userId: string }, raw: unknown, now = new Date(),
    run: typeof tenantTx = tenantTx): Promise<BudgetRefusal | null> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run(tx => budgetRefusal(tx, auth, raw, now), { isolationLevel: "RepeatableRead" });
    } catch (err) {
      if (!snapshotConflict(err) || attempt >= 1) return "budget-unreadable";
    }
  }
}
