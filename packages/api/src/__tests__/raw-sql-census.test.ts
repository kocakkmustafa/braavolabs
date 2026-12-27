import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

/**
 * Raw-SQL / bare-$transaction census (BRA-204; sibling of route-marker-census).
 *
 * Why: the exported `prisma` client wraps every MODEL operation in a transaction
 * that binds `app.tenant_id` (lib/db.ts). Two things escape that wrapper:
 *   1. raw SQL on `prisma` (`prisma.$queryRaw` / `$executeRaw*`): the extension
 *      hooks `$allModels` only, so raw queries run UNBOUND (RLS sees no tenant);
 *   2. `<anything>.$transaction(...)` on that client (or an alias of it such as a
 *      `db`/`client` parameter): the `tx` handed to the callback is itself the
 *      extended client, so each op re-wraps instead of sharing one bound
 *      connection (see the note in billing/entitlement-ledger.service.ts), and with
 *      RLS_BIND_SYSTEM_SCOPE on each op is re-dispatched into its OWN transaction.
 * Multi-statement units and raw SQL belong in `tenantTx(tx => ...)` (bound tx).
 *
 * The gate: every such site in non-test source must be listed below WITH a reason,
 * and the list must be EXACT (a count that is lower or higher than listed fails:
 * fixing a site means lowering/removing its entry, so the list can never go stale
 * and a new bare call cannot hide behind a leftover allowance).
 *
 * The scan is syntactic (TypeScript AST, no type-checking): it sees through
 * parentheses/`as` casts/`!`/`?.`, `x["$queryRaw"]`, `ctx.prisma.$queryRaw`,
 * generics and multi-line calls, and ignores comments and strings by construction.
 * It cannot follow a client through a variable it was copied to; the receivers it
 * tracks are RAW_RECEIVERS below.
 *
 * Not scanned: `tx.` / `db.` receivers of RAW SQL (a caller-supplied transaction
 * client; `db.$transaction` itself IS scanned), tests, scripts/live, lib/db.ts (the
 * implementation) and packages/memory (it owns a separate plain PrismaClient with
 * no extension, so it is not scanned here). Memory tables are RLS tables: a memory
 * entry point that falls back to that plain client runs unbound. Only after BRA-198
 * (#327) do the entry points take the caller's `tenantTx` client; until that lands,
 * this gate does not protect packages/memory.
 */
const SRC = join(__dirname, "..");
const IMPL = "lib/db.ts";

const RAW_OPS = new Set(["$queryRaw", "$executeRaw", "$queryRawUnsafe", "$executeRawUnsafe"]);
const TX_OP = "$transaction";
/** Receivers that are the exported, extended client (or its un-extended base, or a duck-typed alias of it). */
const RAW_RECEIVERS = new Set(["prisma", "base", "basePrisma", "client"]);

interface Allowed { count: number; reason: string }

/** key: `<path relative to src>:<receiver>.<operation>`; `count` is exact. */
const ALLOWED: Record<string, Allowed> = {
  "scripts/mcp-issuer.ts:db.$transaction": {
    count: 1,
    reason: "Separate issuer login only. Each repeatable-read transaction verifies the non-bypass session and binds app.tenant_id before any row access. The runtime tenantTx cannot issue bindings.",
  },
  "scripts/ent-07-intake-inventory.ts:client.$transaction": {
    count: 1,
    reason: "Operator script, not the API: `client` is its own plain PrismaClient on a session with default_transaction_read_only=on (readOnlyUrl), so nothing re-wraps or writes. The transaction binds app.tenant_id with set_config(..., true) before its one read of webhook_credentials; tenantTx belongs to the runtime connection, not to this one.",
  },
  "lib/pairing-bootstrap.ts:db.$transaction": {
    count: 1,
    reason: "Isolated pairing role binds the authenticated tenant locally before authority operations. Rejects missing context and owner connections.",
  },
  "lib/rls-switches.ts:prisma.$queryRaw": {
    count: 1,
    reason: "/health liveness probe and the workers' check: reads one database setting, touches no tenant row; must answer even when tenant context is unhappy.",
  },
  "modules/skills-registry/skills.router.ts:prisma.$transaction": {
    count: 3,
    reason: "Skill registry tables (skill_packages/versions/reports) are tenantless global registry rows with no RLS policy; no tenant variable to bind.",
  },
  "modules/run/chat.ts:db.$transaction": {
    count: 1,
    reason: "`db` is injected (test seam): the caller passes tenantTxDb (run/router.ts), so this IS tenantTx (BRA-204 F2, fixed). The caller-side rule is pinned by the 'injected db' test below.",
  },
  "modules/run/chat-reply.ts:db.$transaction": {
    count: 1,
    reason: "`db` is injected (test seam): the caller passes tenantTxDb (agent/claude.ts), so this IS tenantTx (BRA-204 F3, fixed). The caller-side rule is pinned by the 'injected db' test below.",
  },
  "modules/user/erasure-tombstones.ts:client.$transaction": {
    count: 1,
    reason: "Restore-time erasure re-application (YENI-43): a maintenance path that must delete tenant rows across tenants. `client` is the schema-owner connection the restore script opens from MIGRATE_DATABASE_URL (exempt from the tenants DELETE policy, BRA-359); tenantTx on the app role would match 0 rows. Only that script passes it; without a client the same code runs through tenantTx.",
  },
  "modules/run/receipt.ts:client.$queryRaw": {
    count: 2,
    reason: "`client` is injected (test seam): callers jobs/router.ts, webhook/router.ts, pending-sweeper.ts pass the tenantTx tx, so the run_steps (RLS) read IS bound (BRA-204 F4 / BRA-219, fixed). The caller-side rule is pinned by the 'injected db' test below.",
  },
  "modules/run/receipt.ts:client.$executeRawUnsafe": {
    count: 1,
    reason: "Duck-typed savepoint helper for the receipt read above: only used when the client is an interactive tx (no $transaction), which is what the tenantTx callers pass (BRA-219); the bare prisma would skip it.",
  },
};

export interface Site { key: string; line: number }

function unwrap(e: ts.Expression): ts.Expression {
  for (;;) {
    if (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e) || ts.isTypeAssertionExpression(e) || ts.isSatisfiesExpression(e)) e = e.expression;
    else return e;
  }
}
/** `prisma` -> "prisma"; `ctx.prisma` -> "prisma"; `(prisma as any)` -> "prisma"; anything else -> "<expr>". */
function receiverName(e: ts.Expression): string {
  const u = unwrap(e);
  if (ts.isIdentifier(u)) return u.text;
  if (ts.isPropertyAccessExpression(u)) return u.name.text;
  return "<expr>";
}

/** Returns every flagged site (`receiver.operation`, line) of the given source text. */
export function scanSource(src: string, fileName = "x.ts"): Site[] {
  // `export {}` makes snippets a module (top-level `await` is a keyword there, not an identifier); line numbers are unchanged.
  const sf = ts.createSourceFile(fileName, src + "\nexport {};", ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const sites: Site[] = [];
  const line = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const add = (recv: string, op: string, n: ts.Node) => sites.push({ key: `${recv}.${op}`, line: line(n) });

  const consider = (recv: string, op: string, n: ts.Node, isCallee: boolean) => {
    if (RAW_OPS.has(op) && RAW_RECEIVERS.has(recv)) add(recv, op, n);
    // `$transaction` is flagged on ANY receiver, but only when it is called (a `typeof x.$transaction` probe is not a unit).
    else if (op === TX_OP && isCallee) add(recv, op, n);
  };

  const visit = (n: ts.Node) => {
    if (ts.isPropertyAccessExpression(n)) {
      const callee = n.parent && ts.isCallExpression(n.parent) && n.parent.expression === n;
      const tagged = n.parent && ts.isTaggedTemplateExpression(n.parent) && n.parent.tag === n;
      consider(receiverName(n.expression), n.name.text, n, !!(callee || tagged));
    } else if (ts.isElementAccessExpression(n) && ts.isStringLiteralLike(n.argumentExpression)) {
      const callee = n.parent && ts.isCallExpression(n.parent) && n.parent.expression === n;
      consider(receiverName(n.expression), n.argumentExpression.text, n, !!callee);
    } else if (ts.isVariableDeclaration(n) && ts.isObjectBindingPattern(n.name) && n.initializer) {
      // const { $queryRaw, $transaction: tx } = prisma;
      const recv = receiverName(n.initializer);
      for (const el of n.name.elements) {
        const prop = el.propertyName && (ts.isIdentifier(el.propertyName) || ts.isStringLiteralLike(el.propertyName)) ? el.propertyName.text : ts.isIdentifier(el.name) ? el.name.text : "";
        consider(recv, prop, el, prop === TX_OP);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return sites;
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
  it("scanner: flags bare client raw SQL and any-receiver $transaction in every spelling, ignores tx raw SQL, comments and strings", () => {
    const flagged = [
      "await prisma.$queryRaw`SELECT 1`;",
      "await prisma.$executeRawUnsafe('x');",
      "await db.$transaction(async (tx) => {});",
      "await prisma.$transaction<number>(async () => 1);", // generic call
      "await (prisma as any).$queryRaw`x`;", // cast
      "await prisma?.$queryRaw`x`;", // optional chaining
      "await prisma['$queryRaw']`x`;", // element access
      "await prisma\n  .$queryRaw`multi-line`;",
      "await ctx.prisma.$executeRaw`nested receiver`;",
      "const { $queryRaw } = prisma;", // destructuring
      "await client.$queryRaw`duck-typed alias`;",
    ];
    for (const src of flagged) expect(scanSource(src).length, src).toBe(1);

    const clean = [
      "await tx.$queryRaw`SELECT 2`;", // caller-supplied tx client
      "await tenantTx((tx) => tx.$executeRaw`SELECT 3`);",
      "// prisma.$queryRaw`commented`",
      "/* prisma.$transaction([ ]) */",
      "const s = \"prisma.$queryRaw`in a string`\"; const t = 'x/*'; // prisma.$queryRaw",
      "if (typeof (client as any).$transaction !== 'function') {}", // a probe, not a unit
      "type T = { $transaction?: unknown; $queryRaw?: unknown };",
      "const q = `SELECT prisma.$queryRaw FROM x`;",
    ];
    for (const src of clean) expect(scanSource(src), src).toEqual([]);

    // a quote/comment opener inside a string must not swallow real code after it (stripComments-style regexes did)
    expect(scanSource("const a = \"x/*\"; prisma.$queryRaw`bad`; const b = \"*/\";")).toHaveLength(1);
    expect(scanSource("const a = \"a // b\"; prisma.$queryRaw`bad`;")).toHaveLength(1);
  });

  it("every bare site in non-test source is allow-listed with a reason, and the list is exact", () => {
    const counts = new Map<string, number>();
    for (const file of walk(SRC)) {
      const rel = relative(SRC, file).split("\\").join("/");
      if (rel === IMPL) continue;
      for (const s of scanSource(readFileSync(file, "utf8"), file)) counts.set(`${rel}:${s.key}`, (counts.get(`${rel}:${s.key}`) ?? 0) + 1);
    }
    const violations: string[] = [];
    for (const [key, n] of counts) {
      const a = ALLOWED[key];
      if (!a) violations.push(`${key} x${n}: not allow-listed (use tenantTx, or add an entry with a reason)`);
      else if (n !== a.count) violations.push(`${key}: found ${n}, allow-list says ${a.count} (update the entry: the list must be exact)`);
    }
    for (const key of Object.keys(ALLOWED)) if (!counts.has(key)) violations.push(`${key}: allow-listed but not found any more (delete the entry)`);
    expect(violations).toEqual([]);
  }, 20_000); // Parse the entire API tree even under concurrent CI builds.

  it("every allow-list entry carries a real reason", () => {
    for (const [key, a] of Object.entries(ALLOWED)) {
      expect(a.reason.length, key).toBeGreaterThan(40);
      expect(a.count, key).toBeGreaterThan(0);
    }
  });

  it("injected db: callers of the `db`-taking multi-statement helpers must not pass the bare prisma", () => {
    // postChat / recordAssistantReply run `db.$transaction`; the db they get decides whether that is tenantTx.
    // tryWriteReceipt / writeReceipt / loadStepModels read run_steps (RLS) with raw SQL on the client they get
    // (BRA-219, F4): the client must be a tenantTx tx, else app.tenant_id is unbound.
    const offenders: string[] = [];
    for (const file of walk(SRC)) {
      const rel = relative(SRC, file).split("\\").join("/");
      const text = readFileSync(file, "utf8");
      for (const fn of ["postChat", "recordAssistantReply", "tryWriteReceipt", "writeReceipt", "loadStepModels"]) {
        if (new RegExp(`\\b${fn}\\(\\s*prisma\\b`).test(text)) offenders.push(`${rel}: ${fn}(prisma, ...) - pass tenantTx / tenantTxDb`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
