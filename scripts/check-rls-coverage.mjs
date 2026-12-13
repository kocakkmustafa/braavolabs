#!/usr/bin/env node
// YENI-14a: every table in packages/db/prisma/schema.prisma must end up, after replaying
// packages/db/prisma/migrations/*/migration.sql in order, with ROW LEVEL SECURITY enabled AND at
// least one policy, unless packages/db/rls-exemptions.json lists it with a reason.
//
// rls-exemptions.json has two lists:
//   exempt         global tables that are deliberately without RLS (accepted, final).
//   pendingPolicy  tenant tables still waiting for their policy migration (YENI-14b). They are
//                  reported under their own heading but do not fail the check: they are a known,
//                  ticketed debt, and the list may only shrink (an entry that becomes covered fails).
// Red: an uncovered table that is in neither list; a listed table that is not in the schema (stale);
// a listed table that is in fact covered (unnecessary); an empty reason; a table listed twice.
//
// Read-only and static: no database, no network, no file writes. Zero dependencies (node built-ins).
// Statements tracked (after comments are stripped; identifiers may be quoted and/or public.-qualified):
//   ALTER TABLE [IF EXISTS] [ONLY] t ENABLE|DISABLE ROW LEVEL SECURITY
//   ALTER TABLE [IF EXISTS] [ONLY] t RENAME TO u
//   CREATE POLICY p ON t · DROP POLICY [IF EXISTS] p ON t · ALTER POLICY p ON t RENAME TO q
//   DROP TABLE [IF EXISTS] t[, u ...]
// Known limits: SQL built at run time (EXECUTE format(...)) is invisible; statements inside a
// DO $$ ... $$ block count as if they always ran; an ENABLE that is not the first action of a
// multi-action ALTER TABLE is not seen; FORCE ROW LEVEL SECURITY is neither required nor counted.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const SCHEMA_PATH = join("packages", "db", "prisma", "schema.prisma");
export const MIGRATIONS_DIR = join("packages", "db", "prisma", "migrations");
export const EXEMPTIONS_PATH = join("packages", "db", "rls-exemptions.json");

/** Prisma schema text → [{ model, table }] (table is the @@map name, else the model name). */
export function parseSchemaTables(schemaText) {
  const out = [];
  const block = /^model\s+(\w+)\s*\{([\s\S]*?)^\}/gm;
  for (const m of schemaText.matchAll(block)) {
    const map = /^\s*@@map\(\s*(?:name\s*:\s*)?"([^"]+)"\s*\)/m.exec(m[2]);
    out.push({ model: m[1], table: map ? map[1] : m[1] });
  }
  return out;
}

/**
 * Removes `--` and `/* *\/` comments and blanks single-quoted string literals, so RLS keywords
 * inside a comment or a string are not read as statements. Dollar-quoted bodies are kept.
 */
export function stripSql(sql) {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    const two = sql.slice(i, i + 2);
    if (two === "--") {
      const nl = sql.indexOf("\n", i);
      i = nl === -1 ? sql.length : nl;
    } else if (two === "/*") {
      const end = sql.indexOf("*/", i + 2);
      i = end === -1 ? sql.length : end + 2;
      out += " ";
    } else if (c === "'") {
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === "'" && sql[j + 1] === "'") j += 2;
        else if (sql[j] === "'") break;
        else j += 1;
      }
      out += "''";
      i = j + 1;
    } else if (c === '"') {
      const end = sql.indexOf('"', i + 1);
      const stop = end === -1 ? sql.length : end + 1;
      out += sql.slice(i, stop);
      i = stop;
    } else {
      out += c;
      i += 1;
    }
  }
  return out;
}

const IDENT = String.raw`(?:"[^"]+"|[A-Za-z_][\w$]*)`;
const QNAME = String.raw`(?:${IDENT}\s*\.\s*)?${IDENT}`;
const ALTER_TABLE = String.raw`ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?`;
const STATEMENT = new RegExp(
  [
    String.raw`(?<rlsOn>${ALTER_TABLE}(?<rlsT>${QNAME})\s+(?<rlsMode>ENABLE|DISABLE)\s+ROW\s+LEVEL\s+SECURITY)`,
    String.raw`(?<tRen>${ALTER_TABLE}(?<tRenFrom>${QNAME})\s+RENAME\s+TO\s+(?<tRenTo>${IDENT}))`,
    String.raw`(?<pCreate>CREATE\s+POLICY\s+(?<pcName>${IDENT})\s+ON\s+(?<pcT>${QNAME}))`,
    String.raw`(?<pDrop>DROP\s+POLICY\s+(?:IF\s+EXISTS\s+)?(?<pdName>${IDENT})\s+ON\s+(?<pdT>${QNAME}))`,
    String.raw`(?<pRen>ALTER\s+POLICY\s+(?<prName>${IDENT})\s+ON\s+(?<prT>${QNAME})\s+RENAME\s+TO\s+(?<prTo>${IDENT}))`,
    String.raw`(?<tDrop>DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?<tdList>${QNAME}(?:\s*,\s*${QNAME})*))`,
  ].join("|"),
  "gi",
);

/** Postgres folding: "Quoted" stays as written, unquoted folds to lower case; a schema prefix is dropped (public only). */
export function normalizeIdent(raw) {
  const parts = [...raw.matchAll(new RegExp(IDENT, "g"))].map((p) => p[0]);
  const fold = (s) => (s.startsWith('"') ? s.slice(1, -1) : s.toLowerCase());
  if (parts.length === 2 && fold(parts[0]) !== "public") return null;
  return fold(parts[parts.length - 1]);
}

/**
 * Replays migration SQL texts in order. Returns Map<table, { rls: boolean, policies: Set<string> }>
 * for every table any tracked statement touched.
 */
export function replayMigrations(sqlTexts) {
  const state = new Map();
  const get = (t) => {
    if (!state.has(t)) state.set(t, { rls: false, policies: new Set() });
    return state.get(t);
  };
  for (const sql of sqlTexts) {
    for (const m of stripSql(sql).matchAll(STATEMENT)) {
      const g = m.groups;
      if (g.rlsOn) {
        const t = normalizeIdent(g.rlsT);
        if (t) get(t).rls = g.rlsMode.toUpperCase() === "ENABLE";
      } else if (g.tRen) {
        const from = normalizeIdent(g.tRenFrom);
        const to = normalizeIdent(g.tRenTo);
        if (from && to) {
          const s = state.get(from) ?? { rls: false, policies: new Set() };
          state.delete(from);
          state.set(to, s);
        }
      } else if (g.pCreate) {
        const t = normalizeIdent(g.pcT);
        if (t) get(t).policies.add(normalizeIdent(g.pcName));
      } else if (g.pDrop) {
        const t = normalizeIdent(g.pdT);
        if (t) get(t).policies.delete(normalizeIdent(g.pdName));
      } else if (g.pRen) {
        const t = normalizeIdent(g.prT);
        if (t && get(t).policies.delete(normalizeIdent(g.prName))) get(t).policies.add(normalizeIdent(g.prTo));
      } else if (g.tDrop) {
        for (const raw of g.tdList.split(",")) {
          const t = normalizeIdent(raw.trim());
          if (t) state.delete(t);
        }
      }
    }
  }
  return state;
}

/**
 * Pure verdict. tables: [{ model, table }]; state: replayMigrations() result; exemptions: parsed JSON.
 * Returns { covered, exempt, pending, problems } where problems non-empty means red.
 */
export function evaluateCoverage(tables, state, exemptions) {
  const problems = [];
  const lists = { exempt: exemptions?.exempt, pendingPolicy: exemptions?.pendingPolicy };
  const listed = new Map();
  for (const [kind, list] of Object.entries(lists)) {
    if (!Array.isArray(list)) {
      problems.push(`rls-exemptions.json: "${kind}" must be an array`);
      continue;
    }
    for (const entry of list) {
      const table = typeof entry?.table === "string" ? entry.table : "";
      if (!table) {
        problems.push(`rls-exemptions.json ${kind}: entry without a "table" name`);
        continue;
      }
      if (typeof entry.reason !== "string" || entry.reason.trim() === "") {
        problems.push(`rls-exemptions.json ${kind}: ${table} has an empty reason`);
      }
      if (listed.has(table)) {
        problems.push(`rls-exemptions.json: ${table} is listed more than once (${listed.get(table).kind}, ${kind})`);
        continue;
      }
      listed.set(table, { kind, reason: entry.reason });
    }
  }

  const schemaTables = new Map(tables.map((t) => [t.table, t.model]));
  for (const [table, { kind }] of listed) {
    if (!schemaTables.has(table)) problems.push(`stale ${kind} entry: ${table} is not a table in schema.prisma; remove it`);
  }

  const covered = [];
  const exempt = [];
  const pending = [];
  for (const { model, table } of [...tables].sort((a, b) => a.table.localeCompare(b.table))) {
    const s = state.get(table);
    const rls = Boolean(s?.rls);
    const policies = s ? s.policies.size : 0;
    const entry = listed.get(table);
    if (rls && policies > 0) {
      covered.push(table);
      if (entry) {
        problems.push(
          `unnecessary ${entry.kind} entry: ${table} (model ${model}) has RLS enabled and ${policies} polic${policies === 1 ? "y" : "ies"}; remove it from rls-exemptions.json`,
        );
      }
      continue;
    }
    const why = rls ? "RLS enabled but no policy" : "RLS not enabled";
    if (entry?.kind === "exempt") exempt.push({ table, reason: entry.reason });
    else if (entry?.kind === "pendingPolicy") pending.push({ table, reason: entry.reason, why });
    else {
      problems.push(
        `uncovered table: ${table} (model ${model}): ${why}. Add ENABLE ROW LEVEL SECURITY + CREATE POLICY in a migration, or list it with a reason in ${EXEMPTIONS_PATH}`,
      );
    }
  }
  return { covered, exempt, pending, problems };
}

/** Reads the repo inputs (read-only) and evaluates them. Fails closed on missing or empty inputs. */
export function checkRlsCoverage(root) {
  const schemaFile = join(root, SCHEMA_PATH);
  const migDir = join(root, MIGRATIONS_DIR);
  const exFile = join(root, EXEMPTIONS_PATH);
  const fatal = [];
  if (!existsSync(schemaFile)) fatal.push(`${SCHEMA_PATH} not found`);
  if (!existsSync(exFile)) fatal.push(`${EXEMPTIONS_PATH} not found`);
  const migrations = existsSync(migDir)
    ? readdirSync(migDir)
        .sort()
        .map((d) => join(migDir, d, "migration.sql"))
        .filter((p) => existsSync(p) && statSync(p).isFile())
    : [];
  if (migrations.length === 0) fatal.push(`no migration.sql under ${MIGRATIONS_DIR}`);
  if (fatal.length > 0) return { fatal };

  const tables = parseSchemaTables(readFileSync(schemaFile, "utf8"));
  if (tables.length === 0) return { fatal: [`no model found in ${SCHEMA_PATH}`] };
  let exemptions;
  try {
    exemptions = JSON.parse(readFileSync(exFile, "utf8"));
  } catch (e) {
    return { fatal: [`${EXEMPTIONS_PATH} is not valid JSON: ${e.message}`] };
  }
  const state = replayMigrations(migrations.map((p) => readFileSync(p, "utf8")));
  return { tables: tables.length, migrations: migrations.length, ...evaluateCoverage(tables, state, exemptions) };
}

function main() {
  const root = resolve(process.argv[2] ?? process.cwd());
  const r = checkRlsCoverage(root);
  if (r.fatal) {
    for (const f of r.fatal) console.error(`check-rls-coverage: ${f} (fail closed)`);
    return 1;
  }
  if (r.pending.length > 0) {
    console.log(`check-rls-coverage: ${r.pending.length} tenant table(s) pending a policy migration (allowed, must only shrink):`);
    for (const p of r.pending) console.log(`  - ${p.table}: ${p.why} (${p.reason})`);
  }
  for (const p of r.problems) console.error(`check-rls-coverage: ${p}`);
  if (r.problems.length > 0) return 1;
  console.log(
    `check-rls-coverage: ok (${r.tables} tables, ${r.migrations} migrations: ${r.covered.length} covered, ${r.exempt.length} exempt, ${r.pending.length} pending policy)`,
  );
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
