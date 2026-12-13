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
// Known limits: dollar-quoted bodies are scanned like plain SQL; SQL built at run time is invisible.
// Static and read-only: no database, no network, no writes. Node built-ins only.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Number of migrations frozen in the baseline when the gate was introduced. The baseline may not exceed it. */
export const BASELINE_MAX = 68;
export const MIGRATIONS_DIR = join("packages", "db", "prisma", "migrations");
export const BASELINE_PATH = join("scripts", "migration-safety-baseline.json");

/** Removes `--` and block comments and blanks single-quoted strings (dollar-quoted bodies are kept). */
export function stripSql(sql) {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const two = sql.slice(i, i + 2);
    if (two === "--") {
      const nl = sql.indexOf("\n", i);
      i = nl === -1 ? sql.length : nl;
    } else if (two === "/*") {
      const end = sql.indexOf("*/", i + 2);
      i = end === -1 ? sql.length : end + 2;
      out += " ";
    } else if (sql[i] === "'") {
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === "'" && sql[j + 1] === "'") j += 2;
        else if (sql[j] === "'") break;
        else j += 1;
      }
      out += "''";
      i = j + 1;
    } else if (sql[i] === '"') {
      const end = sql.indexOf('"', i + 1);
      const stop = end === -1 ? sql.length : end + 1;
      out += sql.slice(i, stop);
      i = stop;
    } else {
      out += sql[i];
      i += 1;
    }
  }
  return out;
}

const IDENT = String.raw`(?:"[^"]+"|[A-Za-z_][\w$]*)`;
const QNAME = String.raw`(?:${IDENT}\s*\.\s*)?${IDENT}`;
const norm = (raw) => {
  const last = [...raw.matchAll(new RegExp(IDENT, "g"))].pop()[0];
  return last.startsWith('"') ? last.slice(1, -1) : last.toLowerCase();
};
const SET_TIMEOUT = /^SET\s+(?:LOCAL\s+|SESSION\s+)?(lock_timeout|statement_timeout)\b/i;
const CREATE_TABLE = new RegExp(String.raw`^CREATE\s+(?:UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(${QNAME})`, "i");
const CREATE_INDEX = new RegExp(
  String.raw`^CREATE\s+(?:UNIQUE\s+)?INDEX\s+(CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(?:(?!ON\b)${QNAME}\s+)?ON\s+(?:ONLY\s+)?(${QNAME})`,
  "i",
);
const ALTER_TABLE = new RegExp(String.raw`^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(${QNAME})`, "i");
const CONTRACT_MARKER = /--[ \t]*migration-safety:[ \t]*contract-step[ \t]+\S/;
const APPROVED_MARKER = /--[ \t]*migration-safety:[ \t]*data-loss-approved\b/;

const snippet = (s) => s.replace(/\s+/g, " ").slice(0, 80);

/** One migration's SQL text → [{ rule, message }]. */
export function checkSql(sql) {
  const problems = [];
  const statements = stripSql(sql)
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
  const contractOk = CONTRACT_MARKER.test(sql);
  const approved = APPROVED_MARKER.test(sql);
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
      /^DROP\s+TABLE\b/i.test(s) ||
      (at && /\bDROP\s+COLUMN\b/i.test(s)) ||
      (at && !onNewTable && /\bALTER\s+(?:COLUMN\s+)?\S+\s+SET\s+NOT\s+NULL\b/i.test(s)) ||
      (at && !onNewTable && /\bADD\s+(?:CONSTRAINT\s+\S+\s+)?FOREIGN\s+KEY\b/i.test(s) && !/\bNOT\s+VALID\b/i.test(s)) ||
      (at && /\bALTER\s+(?:COLUMN\s+)?\S+\s+(?:SET\s+DATA\s+)?TYPE\b/i.test(s));
    if (narrowing && !contractOk) {
      problems.push({ rule: "contract-step", message: `schema-narrowing statement needs "-- migration-safety: contract-step <reason>" (rollback images must be proven against the new schema first): ${snippet(s)}` });
    }

    if ((/^DELETE\s+FROM\b/i.test(s) || /^TRUNCATE\b/i.test(s) || /^DROP\s+TABLE\b/i.test(s)) && !approved) {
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
  const baseline = existsSync(baselineFile) ? (JSON.parse(readFileSync(baselineFile, "utf8")).migrations ?? []) : [];
  if (!existsSync(baselineFile)) problems.push({ rule: "baseline", message: `${BASELINE_PATH} is missing` });

  if (baseline.length > BASELINE_MAX) {
    problems.push({ rule: "baseline-grew", message: `baseline has ${baseline.length} entries, frozen size is ${BASELINE_MAX}: it may only shrink` });
  }
  const frozen = new Set();
  for (const n of baseline) {
    if (frozen.has(n)) problems.push({ rule: "baseline", message: `baseline lists ${n} twice` });
    frozen.add(n);
    if (!names.includes(n)) problems.push({ rule: "baseline", message: `baseline lists ${n} but no such migration exists (remove the stale entry)` });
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
