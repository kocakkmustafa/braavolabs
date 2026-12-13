#!/usr/bin/env node
// BRA-144: static safety gate for NEW Prisma migrations (packages/db/prisma/migrations/*/migration.sql).
//
// Migrations that existed when the gate was introduced are frozen in
// scripts/migration-safety-baseline.json and exempt. The baseline may only shrink or stay the same:
// BASELINE_MAX below is the frozen size, so adding a name to the baseline is red.
//
// Rules for a new migration (comments and string literals are ignored when matching):
//   timeouts            `SET [LOCAL|SESSION] lock_timeout` and `... statement_timeout` before any other statement.
//   index-concurrently  CREATE [UNIQUE] INDEX must use CONCURRENTLY, except on a table created in the same file
//                       (that table is empty and unreachable, so the index takes no contended lock).
//   concurrently-alone  Prisma sends a migration file as ONE multi-statement query, which Postgres runs in an
//                       implicit transaction, and CREATE INDEX CONCURRENTLY is refused inside one (25001). So a
//                       CONCURRENTLY index must be the only statement in its file; that file is exempt from the
//                       timeouts rule because it cannot carry a SET (a concurrent build takes no blocking lock).
//   contract-step       Schema-narrowing statements (DROP TABLE, DROP COLUMN, SET NOT NULL, FOREIGN KEY without
//                       NOT VALID, ALTER COLUMN TYPE) need `-- migration-safety: contract-step <reason>`: the
//                       marker documents that rollback images were proven against the new schema
//                       (expand, migrate, contract). SET NOT NULL and FOREIGN KEY on a table created in the same
//                       file are not narrowing (no rows yet).
//   data-loss           DELETE, TRUNCATE, DROP TABLE also need `-- migration-safety: data-loss-approved`
//                       (requires owner approval).
// Markers count only as real `--` comment lines (not inside strings or block comments); data-loss-approved
// also needs a reason. Frozen migrations carry a SHA-256 digest in the baseline; a changed file is red.
// Timeouts must be positive (0, DEFAULT, RESET mean unlimited). Dollar-quoted bodies (DO blocks, function
// bodies) are red outright. SQL built at run time is invisible.
// Static and read-only: no database, no network, no writes. Node built-ins only.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Number of migrations frozen in the baseline when the gate was introduced. The baseline may not exceed it. */
export const BASELINE_MAX = 68;
export const MIGRATIONS_DIR = join("packages", "db", "prisma", "migrations");
export const BASELINE_PATH = join("scripts", "migration-safety-baseline.json");

/**
 * One pass over the SQL. Returns the code with comments removed and string literals blanked (short numeric
 * literals such as '5s' are kept so timeout values stay readable), the real `--` comment lines, and whether a
 * dollar-quoted body (DO block, function body) was seen; such bodies are not scanned.
 */
export function scanSql(sql) {
  let code = "";
  const comments = [];
  let dollar = false;
  const DQ = /^\$(?:[A-Za-z_]\w*)?\$/;
  let i = 0;
  while (i < sql.length) {
    const two = sql.slice(i, i + 2);
    if (two === "--") {
      const nl = sql.indexOf("\n", i);
      const end = nl === -1 ? sql.length : nl;
      comments.push(sql.slice(i, end));
      i = end;
    } else if (two === "/*") {
      let depth = 1;
      let j = i + 2;
      while (j < sql.length && depth > 0) {
        if (sql.slice(j, j + 2) === "/*") {
          depth += 1;
          j += 2;
        } else if (sql.slice(j, j + 2) === "*/") {
          depth -= 1;
          j += 2;
        } else j += 1;
      }
      i = j;
      code += " ";
    } else if (sql[i] === "'") {
      const escaped = i > 0 && /[eE]/.test(sql[i - 1]) && !/[\w$]/.test(sql[i - 2] ?? " ");
      let j = i + 1;
      while (j < sql.length) {
        if (escaped && sql[j] === "\\") j += 2;
        else if (sql[j] === "'" && sql[j + 1] === "'") j += 2;
        else if (sql[j] === "'") break;
        else j += 1;
      }
      const body = sql.slice(i + 1, j);
      code += /^\d+(?:\.\d+)?\s*[a-z]*$/i.test(body) ? `'${body}'` : "''";
      i = j + 1;
    } else if (sql[i] === '"') {
      const end = sql.indexOf('"', i + 1);
      const stop = end === -1 ? sql.length : end + 1;
      code += sql.slice(i, stop);
      i = stop;
    } else if (sql[i] === "$" && !/[\w$]/.test(sql[i - 1] ?? " ") && DQ.test(sql.slice(i))) {
      const tag = DQ.exec(sql.slice(i))[0];
      const end = sql.indexOf(tag, i + tag.length);
      dollar = true;
      code += " ";
      i = end === -1 ? sql.length : end + tag.length;
    } else {
      code += sql[i];
      i += 1;
    }
  }
  return { code, comments, dollar };
}

/** Code with comments removed and strings blanked. */
export const stripSql = (sql) => scanSql(sql).code;

const IDENT = String.raw`(?:"[^"]+"|[A-Za-z_][\w$]*)`;
const QNAME = String.raw`(?:${IDENT}\s*\.\s*)?${IDENT}`;
const norm = (raw) => {
  const last = [...raw.matchAll(new RegExp(IDENT, "g"))].pop()[0];
  return last.startsWith('"') ? last.slice(1, -1) : last.toLowerCase();
};
const SET_TIMEOUT = /^SET\s+(?:LOCAL\s+|SESSION\s+)?(lock_timeout|statement_timeout)\b([\s\S]*)$/i;
const RESET_TIMEOUT = /^RESET\s+(?:lock_timeout|statement_timeout|ALL)\b/i;
const POSITIVE_VALUE = /^(?:=|TO)\s*'?(\d+(?:\.\d+)?)\s*[a-z]*'?$/i;
const CREATE_TABLE = new RegExp(String.raw`^CREATE\s+(?:UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(${QNAME})`, "i");
const CREATE_INDEX = new RegExp(
  String.raw`^CREATE\s+(?:UNIQUE\s+)?INDEX\s+(CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(?:(?!ON\b)${QNAME}\s+)?ON\s+(?:ONLY\s+)?(${QNAME})`,
  "i",
);
const ALTER_TABLE = new RegExp(String.raw`^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(${QNAME})`, "i");
const CONTRACT_MARKER = /^--[ \t]*migration-safety:[ \t]*contract-step[ \t]+\S/;
const APPROVED_MARKER = /^--[ \t]*migration-safety:[ \t]*data-loss-approved[ \t]+\S/;

const snippet = (s) => s.replace(/\s+/g, " ").slice(0, 80);

/** One migration's SQL text → [{ rule, message }]. */
export function checkSql(sql) {
  const problems = [];
  const scan = scanSql(sql);
  const statements = scan.code
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
  const contractOk = scan.comments.some((c) => CONTRACT_MARKER.test(c.trim()));
  const approved = scan.comments.some((c) => APPROVED_MARKER.test(c.trim()));
  if (scan.dollar) {
    problems.push({ rule: "dollar-quoted", message: "dollar-quoted bodies (DO blocks, function bodies) are not scanned and no marker can approve them: express the change as plain statements" });
  }
  const lone = statements.length === 1 && /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\b/i.test(statements[0]);

  if (!lone) {
    const seen = new Set();
    for (const s of statements) {
      const m = SET_TIMEOUT.exec(s);
      if (!m) break;
      seen.add(m[1].toLowerCase());
    }
    for (const want of ["lock_timeout", "statement_timeout"]) {
      if (!seen.has(want)) problems.push({ rule: "timeouts", message: `SET ${want} must come before any other statement` });
    }
  }

  for (const s of statements) {
    const m = SET_TIMEOUT.exec(s);
    if (m) {
      const v = POSITIVE_VALUE.exec(m[2].trim());
      if (!v || !(Number(v[1]) > 0)) {
        problems.push({ rule: "timeouts", message: `${m[1]} must be a positive finite value (0, DEFAULT and empty mean unlimited): ${snippet(s)}` });
      }
    }
    if (RESET_TIMEOUT.test(s)) problems.push({ rule: "timeouts", message: `RESET removes the timeout: ${snippet(s)}` });
  }

  const created = new Set();
  for (const s of statements) {
    const ct = CREATE_TABLE.exec(s);
    if (ct) created.add(norm(ct[1]));

    const ix = CREATE_INDEX.exec(s);
    if (ix) {
      if (ix[1] && statements.length > 1) {
        problems.push({ rule: "concurrently-alone", message: `CREATE INDEX CONCURRENTLY must be the only statement in its migration (it cannot run in Prisma's implicit transaction): ${snippet(s)}` });
      }
      if (!ix[1] && !created.has(norm(ix[2]))) {
        problems.push({ rule: "index-concurrently", message: `CREATE INDEX must use CONCURRENTLY (alone in its own migration): ${snippet(s)}` });
      }
    }

    const at = ALTER_TABLE.exec(s);
    const onNewTable = at && created.has(norm(at[1]));
    const narrowing =
      /^DROP\s+(?:TABLE|SCHEMA|TYPE)\b/i.test(s) ||
      (at && s.slice(at[0].length).split(",").some((a) => /^\s*DROP\s+(?!CONSTRAINT\b)/i.test(a))) ||
      (at && !onNewTable && /\bALTER\s+(?:COLUMN\s+)?\S+\s+SET\s+NOT\s+NULL\b/i.test(s)) ||
      (at && !onNewTable && /\bADD\s+(?:CONSTRAINT\s+\S+\s+)?FOREIGN\s+KEY\b/i.test(s) && !/\bNOT\s+VALID\b/i.test(s)) ||
      (at && /\bALTER\s+(?:COLUMN\s+)?\S+\s+(?:SET\s+DATA\s+)?TYPE\b/i.test(s));
    if (narrowing && !contractOk) {
      problems.push({ rule: "contract-step", message: `schema-narrowing statement needs "-- migration-safety: contract-step <reason>" (rollback images must be proven against the new schema first): ${snippet(s)}` });
    }

    if ((/\bDELETE\s+FROM\b/i.test(s) || /^TRUNCATE\b/i.test(s) || /^DROP\s+(?:TABLE|SCHEMA|TYPE)\b/i.test(s)) && !approved) {
      problems.push({ rule: "data-loss", message: `data-destroying statement requires owner approval ("-- migration-safety: data-loss-approved"): ${snippet(s)}` });
    }
  }
  return problems;
}

/** Checks a repository root. Returns { problems, baseline, checked }. */
export function checkMigrationSafety(root) {
  const problems = [];
  const dir = join(root, MIGRATIONS_DIR);
  const names = existsSync(dir)
    ? readdirSync(dir)
        .filter((n) => existsSync(join(dir, n, "migration.sql")))
        .sort()
    : [];
  const baselineFile = join(root, BASELINE_PATH);
  const baselineJson = existsSync(baselineFile) ? JSON.parse(readFileSync(baselineFile, "utf8")) : {};
  const baseline = baselineJson.migrations ?? [];
  const digests = baselineJson.digests ?? {};
  if (!existsSync(baselineFile)) problems.push({ rule: "baseline", message: `${BASELINE_PATH} is missing` });

  if (baseline.length > BASELINE_MAX) {
    problems.push({ rule: "baseline-grew", message: `baseline has ${baseline.length} entries, frozen size is ${BASELINE_MAX}: it may only shrink` });
  }
  const frozen = new Set();
  for (const n of baseline) {
    if (frozen.has(n)) problems.push({ rule: "baseline", message: `baseline lists ${n} twice` });
    frozen.add(n);
    if (!names.includes(n)) {
      problems.push({ rule: "baseline", message: `baseline lists ${n} but no such migration exists (remove the stale entry)` });
      continue;
    }
    const actual = createHash("sha256").update(readFileSync(join(dir, n, "migration.sql"))).digest("hex");
    if (!digests[n]) problems.push({ rule: "baseline-digest", message: `baseline has no SHA-256 digest for ${n}` });
    else if (digests[n] !== actual) problems.push({ rule: "baseline-digest", message: `${n}: content changed since it was frozen (digest mismatch); a frozen migration must not be edited` });
  }
  let checked = 0;
  for (const n of names) {
    if (frozen.has(n)) continue;
    checked += 1;
    for (const p of checkSql(readFileSync(join(dir, n, "migration.sql"), "utf8"))) {
      problems.push({ rule: p.rule, message: `${n}: ${p.message}` });
    }
  }
  return { problems, baseline: baseline.length, checked };
}

/** Migration files (relative to root) that are not frozen in the baseline: the ones the gate applies to. */
export function listNewMigrations(root) {
  const dir = join(root, MIGRATIONS_DIR);
  const baselineFile = join(root, BASELINE_PATH);
  const frozen = new Set(existsSync(baselineFile) ? (JSON.parse(readFileSync(baselineFile, "utf8")).migrations ?? []) : []);
  return readdirSync(dir)
    .filter((n) => !frozen.has(n) && existsSync(join(dir, n, "migration.sql")))
    .sort()
    .map((n) => join(MIGRATIONS_DIR, n, "migration.sql"));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const root = resolve(args.find((a) => !a.startsWith("--")) ?? join(fileURLToPath(import.meta.url), "..", ".."));
  if (args.includes("--list-new")) {
    for (const f of listNewMigrations(root)) console.log(f);
    process.exit(0);
  }
  const r = checkMigrationSafety(root);
  if (r.problems.length > 0) {
    for (const p of r.problems) console.error(`migration-safety [${p.rule}] ${p.message}`);
    console.error(`migration-safety: ${r.problems.length} problem(s)`);
    process.exit(1);
  }
  console.log(`migration-safety: ok (${r.baseline} frozen, ${r.checked} new checked)`);
}
