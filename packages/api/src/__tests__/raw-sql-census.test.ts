import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * Raw-SQL / bare-$transaction census (BRA-204; sibling of route-marker-census).
 *
 * Why: the exported `prisma` client wraps every MODEL operation in a transaction
 * that binds `app.tenant_id` (lib/db.ts). Two things escape that wrapper:
 *   1. raw SQL on `prisma` (`prisma.$queryRaw` / `$executeRaw*`): the extension
 *      hooks `$allModels` only, so raw queries run UNBOUND (RLS sees no tenant);
 *   2. `prisma.$transaction(...)` (or the same client reached through an alias
 *      such as a `db` parameter): the `tx` handed to the callback is itself the
 *      extended client, so each op re-wraps instead of sharing one bound
 *      connection (see the note in billing/entitlement-ledger.service.ts).
 * Multi-statement units and raw SQL belong in `tenantTx(tx => ...)` (bound tx).
 *
 * The gate: every such site in non-test source must be listed below WITH a reason.
 * A new bare site fails this test; moving a site into `tenantTx` and lowering its
 * `max` (or deleting the entry) is the fix. `max` is an upper bound, so removing a
 * site never breaks the build. Not scanned: `tx.` / `db.` receivers of raw SQL
 * (those are a caller-supplied transaction client), tests, scripts/live, lib/db.ts
 * (the implementation itself) and comments.
 */
const SRC = join(__dirname, "..");
const IMPL = "lib/db.ts";

/** Receivers that are the exported, extended client (or its un-extended base). */
const RAW_RECEIVERS = new Set(["prisma", "base", "basePrisma"]);

interface Allowed { max: number; reason: string }

/** key: `<path relative to src>:<receiver>.<operation>` */
const ALLOWED: Record<string, Allowed> = {
  "index.ts:prisma.$queryRaw": {
    max: 1,
    reason: "/health liveness probe `SELECT 1`: touches no tenant row; must answer even when tenant context is unhappy (same exclusion as route-marker-census).",
  },
  "modules/company/models-overview.ts:prisma.$queryRaw": {
    max: 1,
    reason: "KNOWN, tenant-filtered by an explicit WHERE but unbound (RLS not applied to it). Moved into the tenant transaction by PR #319 (BRA-121); delete this entry when #319 is on main.",
  },
  "modules/skills-registry/skills.router.ts:prisma.$transaction": {
    max: 3,
    reason: "Skill registry tables (skill_packages/versions/reports) are tenantless global registry rows with no RLS policy; no tenant variable to bind.",
  },
  "modules/outreach/router.ts:prisma.$transaction": {
    max: 1,
    reason: "KNOWN GAP (BRA-204 finding F1): outreach_enrollments + activity_log are RLS tables; the flip + log writes should run in tenantTx so they share one bound connection. Follow-up ticket; behaviour unchanged here.",
  },
  "modules/run/chat.ts:db.$transaction": {
    max: 1,
    reason: "KNOWN GAP (BRA-204 finding F2): postChat receives the extended `prisma` as `db` (run/router.ts); job_messages is an RLS table. Should take a tenantTx client. Follow-up ticket; behaviour unchanged here.",
  },
  "modules/run/chat-reply.ts:db.$transaction": {
    max: 1,
    reason: "KNOWN GAP (BRA-204 finding F3): recordAssistantReply receives the extended `prisma` as `db` (agent/claude.ts); same as F2. Follow-up ticket; behaviour unchanged here.",
  },
};

const RAW_RE = /\b([A-Za-z_$][\w$]*)\s*\.\s*(\$(?:queryRaw|executeRaw|queryRawUnsafe|executeRawUnsafe))\b/g;
const TX_RE = /\b([A-Za-z_$][\w$]*)\s*\.\s*(\$transaction)\s*\(/g;

/** Drops comments and string/template CONTENT is kept (SQL lives in templates; a call inside one is not code). */
export function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " ")).replace(/(^|[^:"'`\\])\/\/[^\n]*/g, (_m, p1) => p1);
}

/** Returns `receiver.operation` -> occurrences for the given source text. */
export function scanSource(src: string): Map<string, number> {
  const text = stripComments(src);
  const found = new Map<string, number>();
  const add = (k: string) => found.set(k, (found.get(k) ?? 0) + 1);
  for (const m of text.matchAll(RAW_RE)) if (RAW_RECEIVERS.has(m[1])) add(`${m[1]}.${m[2]}`);
  // Any receiver: `db.$transaction` / `client.$transaction` are the same bare client under an alias.
  for (const m of text.matchAll(TX_RE)) add(`${m[1]}.${m[2]}`);
  return found;
}

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) {
      if (e === "__tests__" || e === "node_modules" || e === "dist") continue;
      walk(p, out);
    } else if (e.endsWith(".ts") && !/\.(test|fixture|d)\.ts$/.test(e) && !/ \d+\.ts$/.test(e)) {
      out.push(p);
    }
  }
  return out;
}

describe("raw SQL / bare $transaction census (BRA-204)", () => {
  it("scanner: flags bare prisma raw SQL and any-receiver $transaction, ignores tx raw SQL and comments", () => {
    const planted = [
      "await prisma.$queryRaw`SELECT 1`;",
      "await prisma.$executeRawUnsafe('x');",
      "await db.$transaction(async (tx) => {});",
      "await tx.$queryRaw`SELECT 2`;", // caller-supplied tx client: fine
      "// prisma.$queryRaw`commented`",
      "/* prisma.$transaction([ ]) */",
      "await tenantTx((tx) => tx.$executeRaw`SELECT 3`);",
    ].join("\n");
    const found = scanSource(planted);
    expect([...found.keys()].sort()).toEqual(
      ["db.$transaction", "prisma.$executeRawUnsafe", "prisma.$queryRaw"].sort(),
    );
  });

  it("every bare site in non-test source is allow-listed with a reason, within its max", () => {
    const counts = new Map<string, number>();
    for (const file of walk(SRC)) {
      const rel = relative(SRC, file).split("\\").join("/");
      if (rel === IMPL) continue;
      for (const [k, n] of scanSource(readFileSync(file, "utf8"))) counts.set(`${rel}:${k}`, n);
    }
    const violations: string[] = [];
    for (const [key, n] of counts) {
      const allowed = ALLOWED[key];
      if (!allowed) violations.push(`${key} x${n}: not allow-listed (use tenantTx, or add an entry with a reason)`);
      else if (n > allowed.max) violations.push(`${key} x${n}: exceeds allowed max ${allowed.max}`);
    }
    expect(violations).toEqual([]);
  });

  it("every allow-list entry carries a real reason", () => {
    for (const [key, a] of Object.entries(ALLOWED)) {
      expect(a.reason.length, key).toBeGreaterThan(40);
      expect(a.max, key).toBeGreaterThan(0);
    }
  });
});
