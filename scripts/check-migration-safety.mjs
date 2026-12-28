#!/usr/bin/env node
// BRA-144: static safety gate for NEW Prisma migrations (packages/db/prisma/migrations/*/migration.sql).
//
// Migrations that existed when the gate was introduced are frozen in
// scripts/migration-safety-baseline.json (name + SHA-256 of the file) and exempt. The baseline may only
// shrink or stay the same. Check names and digests against the original pins as well as the files on disk,
// so editing a migration and its baseline digest together cannot grant a new exemption.
//
// Rules for a new migration (comments and string literals are ignored when matching):
//   timeouts            `SET [LOCAL|SESSION] lock_timeout` and `... statement_timeout` with a positive limit
//                       (0 or DEFAULT means unbounded and is red) before any other statement.
//   index-concurrently  CREATE [UNIQUE] INDEX must use CONCURRENTLY, except on a table created in the same file
//                       (that table is empty and unreachable, so the index takes no contended lock).
//   concurrently-alone  Prisma sends a migration file as ONE multi-statement query, which Postgres runs in an
//                       implicit transaction, and CREATE INDEX CONCURRENTLY is refused inside one (25001). So a
//                       CONCURRENTLY index must be the only statement in its file; that file is exempt from the
//                       timeouts rule because it cannot carry a SET (a concurrent build takes no blocking lock).
//   contract-step       Schema-narrowing statements (DROP TABLE/SCHEMA/TYPE, ALTER TABLE ... DROP [COLUMN] c,
//                       SET NOT NULL, FOREIGN KEY without NOT VALID, ALTER COLUMN TYPE, table or column rename) need
//                       `-- migration-safety: contract-step <reason>`: the marker documents that rollback images
//                       were proven against the new schema (expand, migrate, contract). SET NOT NULL and
//                       FOREIGN KEY on a table created in the same file are not narrowing (no rows yet).
//   data-loss           DELETE FROM (also inside WITH), TRUNCATE, DROP TABLE, DROP SCHEMA also need
//                       `-- migration-safety: data-loss-approved <reason>` (requires owner approval).
//   do-block            A DO block is red whatever it contains (its body is not reviewable statically).
// Markers count only in a real `--` comment (not in strings, block comments or dollar-quoted bodies).
// Dollar-quoted bodies (function bodies) are scanned for narrowing and data-destroying statements.
// Known limit: SQL built at run time is invisible.
// Static and read-only: no database, no network, no writes. Node built-ins only.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BASELINE_PINS } from "./migration-safety-pins.mjs";

/** Number of migrations frozen in the baseline when the gate was introduced. The baseline may not exceed it. */
export const BASELINE_MAX = 68;
export const MIGRATIONS_DIR = join("packages", "db", "prisma", "migrations");
export const BASELINE_PATH = join("scripts", "migration-safety-baseline.json");

/**
 * Splits SQL into code (comments removed, strings replaced by a numbered placeholder, dollar-quoted bodies
 * replaced by `$$`), the string contents, the `--` comment texts and the dollar-quoted bodies.
 */
export function tokenize(sql) {
  let code = "";
  const strings = [];
  const comments = [];
  const bodies = [];
  const n = sql.length;
  let i = 0;
  while (i < n) {
    const c = sql[i];
    const two = sql.slice(i, i + 2);
    if (two === "--") {
      const nl = sql.indexOf("\n", i);
      const end = nl === -1 ? n : nl;
      comments.push(sql.slice(i, end));
      i = end;
    } else if (two === "/*") {
      let depth = 1;
      let j = i + 2;
      while (j < n && depth > 0) {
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
    } else if (c === "'") {
      const escapes = /(?:^|[^\w$])[eE]$/.test(code);
      let j = i + 1;
      while (j < n) {
        if (escapes && sql[j] === "\\") j += 2;
        else if (sql[j] === "'" && sql[j + 1] === "'") j += 2;
        else if (sql[j] === "'") break;
        else j += 1;
      }
      strings.push(sql.slice(i + 1, Math.min(j, n)));
      code += `'${strings.length - 1}'`;
      i = j + 1;
    } else if (c === '"') {
      const end = sql.indexOf('"', i + 1);
      const stop = end === -1 ? n : end + 1;
      code += sql.slice(i, stop).replaceAll(";", ",");
      i = stop;
    } else if (c === "$" && !/[\w$]/.test(sql[i - 1] ?? "")) {
      const m = /^\$(?:[A-Za-z_]\w*)?\$/.exec(sql.slice(i, i + 80));
      if (m) {
        const end = sql.indexOf(m[0], i + m[0].length);
        bodies.push(sql.slice(i + m[0].length, end === -1 ? n : end));
        code += "$$";
        i = end === -1 ? n : end + m[0].length;
      } else {
        code += c;
        i += 1;
      }
    } else {
      code += c;
      i += 1;
    }
  }
  return { code, strings, comments, bodies };
}

/** Code with comments removed and strings blanked (dollar-quoted bodies become `$$`). */
export function stripSql(sql) {
  return tokenize(sql).code.replace(/'\d+'/g, "''");
}

// PostgreSQL also accepts non-ASCII characters in unquoted identifiers.
const IDENT = String.raw`(?:"(?:[^"]|"")+"|[A-Za-z_\x80-\uFFFF][\w$\x80-\uFFFF]*)`;
const QNAME = String.raw`(?:${IDENT}\s*\.\s*)?${IDENT}`;
const norm = (raw) => {
  const last = [...raw.matchAll(new RegExp(IDENT, "g"))].pop()[0];
  return last.startsWith('"') ? last.slice(1, -1) : last.replace(/[A-Z]/g, (c) => c.toLowerCase());
};
const SET_TIMEOUT = /^SET\s+(?:LOCAL\s+|SESSION\s+)?(lock_timeout|statement_timeout)\s*(?:=|\bTO\b)\s*([\s\S]*)$/i;
const SET_TIMEOUT_NAME = /^SET\s+(?:LOCAL\s+|SESSION\s+)?(?:lock_timeout|statement_timeout)\b/i;
const CREATE_TABLE = new RegExp(String.raw`^CREATE\s+(?:UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(${QNAME})`, "i");
const CREATE_INDEX = new RegExp(
  String.raw`^CREATE\s+(?:UNIQUE\s+)?INDEX\s+(CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(?:(?!ON\b)${QNAME}\s+)?ON\s+(?:ONLY\s+)?(${QNAME})`,
  "i",
);
const ALTER_TARGET = String.raw`ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(${QNAME})`;
const ALTER_TABLE = new RegExp(`^${ALTER_TARGET}`, "i");
const RENAME = new RegExp(String.raw`\b${ALTER_TARGET}(?:\s*\*\s*|\s+|(?<="))RENAME(?!\s+CONSTRAINT\b)(?=\s|")`, "i");
const CONTRACT_MARKER = /^--[ \t]*migration-safety:[ \t]*contract-step[ \t]+\S/;
const APPROVED_MARKER = /^--[ \t]*migration-safety:[ \t]*data-loss-approved[ \t]+\S/;

const snippet = (s) => s.replace(/\s+/g, " ").slice(0, 80);
const statementsOf = (code) =>
  code
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);

/** A SET value is a positive limit: a number (optionally quoted) with an optional unit. */
function positiveLimit(raw, strings) {
  let v = raw.trim();
  const q = /^'(\d+)'$/.exec(v);
  if (q) v = strings[Number(q[1])].trim();
  const m = /^(\d+(?:\.\d+)?)\s*(us|ms|s|min|h|d)?$/i.exec(v);
  if (m === null) return false;
  // Bare numbers are milliseconds; anything under 1 ms may round to 0 (unbounded).
  const perMs = { us: 0.001, ms: 1, s: 1000, min: 60000, h: 3600000, d: 86400000 };
  return Number(m[1]) * perMs[(m[2] ?? "ms").toLowerCase()] >= 1;
}

/** Narrowing and data-destroying findings of one statement. `table` is the ALTER TABLE target (top level only). */
function scanStatement(s, { top, created, freshTargets }) {
  const found = [];
  let at = null;
  let onNewTable = false;
  if (top) {
    at = ALTER_TABLE.exec(s);
    onNewTable = at !== null && created.has(norm(at[1]));
  } else {
    at = /\bALTER\s+TABLE\b/i.test(s) ? [] : null;
  }
  // Rollback images still use the old name. Only a definite CREATE of the same qualified
  // table earlier in this file is exempt. Function bodies can execute after the migration.
  const rename = at && RENAME.exec(s);
  const narrowing =
    (rename && (!top || !freshTargets.has(rename[1]))) ||
    /\bDROP\s+(?:TABLE|SCHEMA|TYPE)\b/i.test(s) ||
    (at && /\bDROP\s+(?!CONSTRAINT\b|DEFAULT\b|NOT\s+NULL\b|IDENTITY\b|EXPRESSION\b)\S/i.test(s)) ||
    (at && !onNewTable && /\bALTER\s+(?:COLUMN\s+)?\S+\s+SET\s+NOT\s+NULL\b/i.test(s)) ||
    (at && !onNewTable && /\bADD\s+(?:CONSTRAINT\s+\S+\s+)?FOREIGN\s+KEY\b/i.test(s) && !/\bNOT\s+VALID\b/i.test(s)) ||
    (at && /\bALTER\s+(?:COLUMN\s+)?\S+\s+(?:SET\s+DATA\s+)?TYPE\b/i.test(s));
  if (narrowing) found.push({ rule: "contract-step", s });
  // A BEFORE trigger listens for the event. Remove only that event keyword,
  // keeping any remaining destructive statement visible to the gate.
  const commands = s.replace(
    /^(CREATE\s+(?:OR\s+REPLACE\s+)?TRIGGER\s+\w+\s+BEFORE\s+(?:(?:UPDATE|INSERT|DELETE)\s+OR\s+)*)TRUNCATE(?=\s+ON\s+)/i,
    "$1",
  );
  if (/\bDELETE\s+FROM\b/i.test(s) || /\bTRUNCATE\b/i.test(commands) || /\bDROP\s+(?:TABLE|SCHEMA)\b/i.test(s)) {
    found.push({ rule: "data-loss", s });
  }
  return found;
}

/** One migration's SQL text → [{ rule, message }]. */
export function checkSql(sql) {
  const problems = [];
  const { code, strings, comments, bodies } = tokenize(sql);
  const statements = statementsOf(code);
  const contractOk = comments.some((c) => CONTRACT_MARKER.test(c));
  const approved = comments.some((c) => APPROVED_MARKER.test(c));
  const lone = statements.length === 1 && /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\b/i.test(statements[0]);

  if (!lone) {
    const seen = new Set();
    const unbounded = new Set();
    for (const s of statements) {
      const m = SET_TIMEOUT.exec(s);
      if (!m) {
        if (SET_TIMEOUT_NAME.test(s)) unbounded.add(s.match(/lock_timeout|statement_timeout/i)[0].toLowerCase());
        break;
      }
      if (positiveLimit(m[2], strings)) seen.add(m[1].toLowerCase());
      else unbounded.add(m[1].toLowerCase());
    }
    for (const want of ["lock_timeout", "statement_timeout"]) {
      if (unbounded.has(want)) problems.push({ rule: "timeouts", message: `SET ${want} must be a positive limit (0 and DEFAULT are unbounded)` });
      else if (!seen.has(want)) problems.push({ rule: "timeouts", message: `SET ${want} must come before any other statement` });
    }
  }

  // Anywhere in the file (also inside dollar-quoted bodies): no unbounded timeout, no RESET.
  // Each statement is evaluated with the string table of the tokenize() pass that produced it.
  const laterSql = statements.map((s) => ({ s, strings }));
  const nested = [...bodies];
  while (nested.length > 0) {
    const inner = tokenize(nested.pop());
    nested.push(...inner.bodies);
    for (const s of statementsOf(inner.code)) laterSql.push({ s, strings: inner.strings });
  }
  const reported = new Set();
  for (const { s, strings: tbl } of laterSql) {
    const body = s
      .replace(/^(?:BEGIN|DECLARE)\b\s*/i, "")
      .replace(/"(lock_timeout|statement_timeout)"/gi, "$1");
    const m = SET_TIMEOUT.exec(body);
    let bad = null;
    if (/\bset_config\b/i.test(body) || /\bpg_settings\b/i.test(body)) {
      bad = "set_config() and pg_settings are not allowed in a migration (they can unbound timeouts); use SET/SET LOCAL";
    } else if (m) bad = positiveLimit(m[2], tbl) ? null : `SET ${m[1].toLowerCase()} must be a positive limit anywhere in the file (0, DEFAULT and under 1 ms are unbounded)`;
    else if (SET_TIMEOUT_NAME.test(body)) bad = "SET lock_timeout/statement_timeout must use an explicit positive limit";
    else if (/^RESET\s+(?:lock_timeout|statement_timeout|ALL)\b/i.test(body)) bad = `RESET of timeouts is not allowed: ${snippet(body)}`;
    if (bad !== null && !reported.has(bad)) {
      reported.add(bad);
      if (!problems.some((p) => p.rule === "timeouts" && p.message === bad)) problems.push({ rule: "timeouts", message: bad });
    }
  }

  const findings = [];
  const created = new Set();
  const freshTargets = new Set();
  for (const s of statements) {
    if (/^DO\b/i.test(s)) {
      problems.push({ rule: "do-block", message: `DO blocks are not reviewable statically; use plain statements: ${snippet(s)}` });
    }
    const ct = CREATE_TABLE.exec(s);
    if (ct) {
      created.add(norm(ct[1]));
      if (!/\bIF\s+NOT\s+EXISTS\b/i.test(ct[0])) freshTargets.add(ct[1]);
    }

    const ix = CREATE_INDEX.exec(s);
    if (ix) {
      if (ix[1] && statements.length > 1) {
        problems.push({ rule: "concurrently-alone", message: `CREATE INDEX CONCURRENTLY must be the only statement in its migration (it cannot run in Prisma's implicit transaction): ${snippet(s)}` });
      }
      if (!ix[1] && !created.has(norm(ix[2]))) {
        problems.push({ rule: "index-concurrently", message: `CREATE INDEX must use CONCURRENTLY (alone in its own migration): ${snippet(s)}` });
      }
    }
    findings.push(...scanStatement(s, { top: true, created, freshTargets }));
  }
  const pending = [...bodies];
  while (pending.length > 0) {
    const inner = tokenize(pending.pop());
    pending.push(...inner.bodies);
    for (const s of statementsOf(inner.code)) findings.push(...scanStatement(s, { top: false, created, freshTargets }));
  }

  for (const f of findings) {
    if (f.rule === "contract-step" && !contractOk) {
      problems.push({ rule: "contract-step", message: `schema-narrowing statement needs "-- migration-safety: contract-step <reason>" (rollback images must be proven against the new schema first): ${snippet(f.s)}` });
    }
    if (f.rule === "data-loss" && !approved) {
      problems.push({ rule: "data-loss", message: `data-destroying statement requires owner approval ("-- migration-safety: data-loss-approved <reason>"): ${snippet(f.s)}` });
    }
  }
  return problems;
}

const HEX64 = /^[0-9a-f]{64}$/;
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

function isPinned(entry) {
  return typeof entry?.name === "string" && Object.hasOwn(BASELINE_PINS, entry.name) && BASELINE_PINS[entry.name] === entry.sha256;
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
  for (const e of baseline) {
    if (e === null || typeof e !== "object" || typeof e.name !== "string" || !HEX64.test(e.sha256 ?? "")) {
      problems.push({ rule: "baseline", message: `baseline entry is malformed (need name and 64-hex sha256): ${snippet(JSON.stringify(e))}` });
      continue;
    }
    if (frozen.has(e.name)) problems.push({ rule: "baseline", message: `baseline lists ${e.name} twice` });
    frozen.add(e.name);
    if (!isPinned(e)) {
      problems.push({ rule: "baseline-pin", message: `${e.name}: baseline name and SHA-256 must match the original migration pin` });
    }
    if (!names.includes(e.name)) {
      problems.push({ rule: "baseline", message: `baseline lists ${e.name} but no such migration exists (remove the stale entry)` });
    } else if (sha256(readFileSync(join(dir, e.name, "migration.sql"))) !== e.sha256) {
      problems.push({ rule: "baseline-modified", message: `${e.name}: frozen migration content changed (applied migrations must not be edited)` });
    }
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
  const entries = existsSync(baselineFile) ? (JSON.parse(readFileSync(baselineFile, "utf8")).migrations ?? []) : [];
  // Squawk must still see a migration whose exemption is invalid, even when invoked separately.
  const frozen = new Set(entries.filter(isPinned).map((e) => e.name));
  return readdirSync(dir)
    .filter((n) => {
      const file = join(dir, n, "migration.sql");
      return existsSync(file) && (!frozen.has(n) || sha256(readFileSync(file)) !== BASELINE_PINS[n]);
    })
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
