#!/usr/bin/env node
// BRA-204: static gate for raw SQL calls and bare transactions.
//
// Why: the tenant-aware Prisma wrapper (`tenantTx` / the extended client in packages/api/src/lib/db.ts)
// binds `app.tenant_id` (or the system scope) on the query connection so row-level security applies.
// `$queryRaw`, `$queryRawUnsafe`, `$executeRaw`, `$executeRawUnsafe` and a bare `.$transaction(` do
// not pass that hook on their own. Every such property access under packages/*/src must therefore be
// listed, with a reason, in scripts/raw-query-allowlist.json:
//   { "file": "<repo-relative, forward slashes>", "kind": "queryRaw|queryRawUnsafe|executeRaw|executeRawUnsafe|transaction",
//     "count": N, "reason": "<why raw SQL / bare transaction is needed and how tenant context is set>" }
// Entries are keyed by file + kind + count (never by line number, so line drift cannot break CI).
// The gate fails (exit 1) on: a file/kind not listed, a count above the allowlist, a count below it
// (stale entry: the list may only shrink, update it), a blank reason, a duplicate entry, a bad kind or
// count, a missing or malformed allowlist. Exit 0 prints a one-line summary.
//
// Scope: packages/*/src, extensions .ts .tsx .mts .js .mjs. Test files (`__tests__/`, `*.test.*`,
// `*.spec.*`) are excluded: they run against fakes or throwaway databases and never ship.
//
// What counts: a property access `.$name` (also `?.$name`, across newlines), i.e. calls, generic
// calls and presence checks such as `typeof tx.$queryRaw`. Bare member declarations in types
// (`{ $queryRaw?: X }`, `$transaction<T>(...)` as an interface member) are not property accesses
// and are not counted. Comments, string literals and the text parts of template literals are
// blanked before matching; code inside `${ ... }` is still scanned.
//
// Also counted: bracket access with a literal key (`db["$queryRaw"]`, `db?.['$transaction']`) and a
// destructuring assignment that names a raw method (`const { $queryRaw } = db`, `{ $queryRawUnsafe: q }`).
// Regular-expression literals are blanked like strings (a heuristic tells them from division, and a
// candidate that does not close on its own line is treated as division), so a quote inside one no
// longer hides a call later on the same line.
//
// Known limits:
// - Aliased or indirect access is still invisible: a computed key (`db[name]`), a template-literal key,
//   destructuring in function parameters or nested patterns, and wrappers that hide the call behind
//   another name. A type literal `{ $queryRaw: X }` followed by `=` reads as destructuring.
// - The regex-versus-division heuristic is not a parser; an unusual construct (for example a regex
//   after `)`) can be misread. `)`, `]`, `++` and `--` are treated as ending an operand (division
//   follows); a single `+` or `-` still allows a regex (`a + /re"/.test(s)`).
// - A property access in a type position (`typeof x.$queryRaw` in a type) counts as a use.
// - Only packages/*/src is scanned; apps, scripts and package test directories are not.
// - Counts are per file and kind; swapping one call for another of the same kind in a file is allowed.
// Zero dependencies (node built-ins only).
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const KINDS = ["queryRaw", "queryRawUnsafe", "executeRaw", "executeRawUnsafe", "transaction"];
const ALLOWLIST_REL = "scripts/raw-query-allowlist.json";
const SRC_EXT = /\.(?:ts|tsx|mts|js|mjs)$/;
const TEST_FILE = /\.(?:test|spec)\.[^/.]+$/;
const KEY_LITERAL = /^\$(?:queryRawUnsafe|queryRaw|executeRawUnsafe|executeRaw|transaction)$/;
const ACCESS = /\.\s*\$(queryRawUnsafe|queryRaw|executeRawUnsafe|executeRaw|transaction)\b/g;

// Blank comments, strings and template text (newlines kept); keep code inside `${ }`.
export function maskSource(src) {
  const out = [];
  const stack = []; // brace depth per open template expression
  let depth = 0;
  let i = 0;
  const blank = (c) => (c === "\n" ? "\n" : " ");
  // Last significant code character and trailing identifier word, to tell a regex literal from a division.
  let sig = "";
  let word = "";
  const REGEX_AFTER_WORD = /^(?:return|typeof|case|delete|void|throw|in|of|instanceof|new|do|else|yield|await)$/;
  const regexAllowed = () => sig === "" || /[(,=:[!&|?{};+\-*%>~^]/.test(sig) || (word !== "" && REGEX_AFTER_WORD.test(word));
  // Length of a regex literal starting at i (flags excluded), or 0 when none closes on the same line.
  const regexLength = (start) => {
    let j = start + 1;
    let inClass = false;
    while (j < src.length && src[j] !== "\n") {
      const ch = src[j];
      if (ch === "\\") j += 2;
      else if (ch === "[") (inClass = true), (j += 1);
      else if (ch === "]") (inClass = false), (j += 1);
      else if (ch === "/" && !inClass) return j + 1 - start;
      else j += 1;
    }
    return 0;
  };
  const template = () => {
    // inside template text; returns when closing backtick or `${` is reached
    out.push(" ");
    while (i < src.length) {
      const c = src[i];
      if (c === "\\") {
        out.push(" ", blank(src[i + 1] ?? ""));
        i += 2;
      } else if (c === "`") {
        out.push(" ");
        i += 1;
        sig = '"';
        word = "";
        return;
      } else if (c === "$" && src[i + 1] === "{") {
        out.push("  ");
        i += 2;
        stack.push(depth);
        depth = 0;
        sig = "{";
        word = "";
        return;
      } else {
        out.push(blank(c));
        i += 1;
      }
    }
  };
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (c === "/" && n === "/") {
      while (i < src.length && src[i] !== "\n") {
        out.push(" ");
        i += 1;
      }
    } else if (c === "/" && n === "*") {
      out.push("  ");
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) {
        out.push(blank(src[i]));
        i += 1;
      }
      if (i < src.length) {
        out.push("  ");
        i += 2;
      }
    } else if (c === "'" || c === '"') {
      const start = i;
      const bracketKey = sig === "[";
      out.push(" ");
      i += 1;
      while (i < src.length && src[i] !== c && src[i] !== "\n") {
        if (src[i] === "\\") {
          out.push(" ", blank(src[i + 1] ?? ""));
          i += 2;
        } else {
          out.push(" ");
          i += 1;
        }
      }
      const closed = i < src.length && src[i] === c;
      if (closed) {
        out.push(" ");
        i += 1;
      }
      // Keep a `["$queryRaw"]` style literal key readable so the bracket-access pattern can see it.
      if (bracketKey && closed && KEY_LITERAL.test(src.slice(start + 1, i - 1)) && /^\s*\]/.test(src.slice(i, i + 40))) {
        out.length -= i - start;
        out.push(c, src.slice(start + 1, i - 1), c);
      }
      sig = '"';
      word = "";
    } else if (c === "`") {
      i += 1;
      template();
    } else if (c === "/" && regexAllowed() && regexLength(i) > 0) {
      const len = regexLength(i);
      for (let k = 0; k < len; k += 1) out.push(" ");
      i += len;
      sig = '"';
      word = "";
    } else if (c === "{") {
      depth += 1;
      out.push(c);
      i += 1;
      sig = c;
      word = "";
    } else if (c === "}") {
      if (depth === 0 && stack.length > 0) {
        depth = stack.pop();
        out.push(" ");
        i += 1;
        template();
      } else {
        depth = Math.max(0, depth - 1);
        out.push(c);
        i += 1;
        sig = c;
        word = "";
      }
    } else {
      out.push(c);
      i += 1;
      if (/[\w$]/.test(c)) {
        sig = c;
        word = /[\w$]/.test(src[i - 2] ?? "") ? word + c : c;
      } else if (!/\s/.test(c)) {
        // `x++ / 2`, `x-- / 2`: a doubled sign ends an operand, so a following `/` is division.
        sig = (c === "+" || c === "-") && src[i - 2] === c ? '"' : c;
        word = "";
      }
    }
  }
  return out.join("");
}

// `obj["$queryRaw"]` / `obj?.['$transaction']`: a literal key after an expression (an array literal does not match).
const BRACKET = /[\w$)\]]\s*(?:\?\.\s*)?\[\s*(["'])\$(queryRawUnsafe|queryRaw|executeRawUnsafe|executeRaw|transaction)\1\s*\]/g;
// `{ $queryRaw }`, `{ a, $queryRawUnsafe: q }`: a key position; confirmed below to be an assignment pattern.
const PATTERN_KEY = /[{,]\s*\$(queryRawUnsafe|queryRaw|executeRawUnsafe|executeRaw|transaction)\b(?=\s*[,}=:])/g;

// True when the unmatched closer after `from` is a `}` that is followed by a plain `=` (destructuring assignment).
function closesAssignmentPattern(masked, from) {
  let depth = 0;
  for (let i = from; i < masked.length; i += 1) {
    const c = masked[i];
    if (c === "{" || c === "(" || c === "[") depth += 1;
    else if (c === "}" || c === ")" || c === "]") {
      if (depth > 0) depth -= 1;
      else return c === "}" && /^\s*=(?![=>])/.test(masked.slice(i + 1, i + 40));
    }
  }
  return false;
}

export function scanSource(src) {
  const counts = {};
  const masked = maskSource(src);
  const add = (kind) => {
    counts[kind] = (counts[kind] ?? 0) + 1;
  };
  for (const m of masked.matchAll(ACCESS)) add(m[1]);
  for (const m of masked.matchAll(BRACKET)) add(m[2]);
  for (const m of masked.matchAll(PATTERN_KEY)) {
    if (closesAssignmentPattern(masked, m.index + m[0].length)) add(m[1]);
  }
  return counts;
}

function walk(dir, out) {
  let names;
  try {
    names = readdirSync(dir).sort();
  } catch {
    return;
  }
  for (const name of names) {
    if (name === "node_modules" || name === "__tests__") continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (SRC_EXT.test(name) && !TEST_FILE.test(name)) out.push(p);
  }
}

export function scanRepo(root) {
  const found = new Map(); // "file\0kind" -> count
  let files = 0;
  let pkgs = [];
  try {
    pkgs = readdirSync(join(root, "packages")).sort();
  } catch {
    /* none */
  }
  for (const pkg of pkgs) {
    const list = [];
    walk(join(root, "packages", pkg, "src"), list);
    for (const f of list) {
      files += 1;
      const rel = relative(root, f).split(/[\\/]/).join("/");
      for (const [kind, n] of Object.entries(scanSource(readFileSync(f, "utf8")))) found.set(`${rel}\0${kind}`, n);
    }
  }
  return { found, files };
}

export function checkRawQueries(root) {
  const errors = [];
  const { found, files } = scanRepo(root);
  let total = 0;
  for (const n of found.values()) total += n;

  let entries;
  try {
    entries = JSON.parse(readFileSync(join(root, ALLOWLIST_REL), "utf8"));
  } catch (e) {
    errors.push(`${ALLOWLIST_REL}: cannot read or parse allowlist (${e.code ?? e.message})`);
    return { errors, total, files, entries: 0 };
  }
  if (!Array.isArray(entries)) {
    errors.push(`${ALLOWLIST_REL}: top level must be an array`);
    return { errors, total, files, entries: 0 };
  }

  const allowed = new Map();
  entries.forEach((e, i) => {
    const where = `${ALLOWLIST_REL}[${i}]`;
    if (!e || typeof e !== "object" || typeof e.file !== "string" || e.file === "") {
      errors.push(`${where}: "file" must be a non-empty string`);
      return;
    }
    if (!KINDS.includes(e.kind)) {
      errors.push(`${where}: "kind" must be one of ${KINDS.join(", ")} (file ${e.file})`);
      return;
    }
    if (!Number.isInteger(e.count) || e.count < 1) {
      errors.push(`${where}: "count" must be a positive integer (${e.file} ${e.kind})`);
      return;
    }
    if (typeof e.reason !== "string" || e.reason.trim() === "") {
      errors.push(`${where}: "reason" must be a non-empty string (${e.file} ${e.kind})`);
      return;
    }
    const key = `${e.file}\0${e.kind}`;
    if (allowed.has(key)) {
      errors.push(`${where}: duplicate entry for ${e.file} ${e.kind}`);
      return;
    }
    allowed.set(key, e.count);
  });

  for (const [key, n] of found) {
    const [file, kind] = key.split("\0");
    if (!allowed.has(key)) {
      errors.push(`${file}: ${n} x ${kind} not in allowlist; use tenantTx / the tenant-bound client, or add a reasoned entry to ${ALLOWLIST_REL}`);
    } else if (n > allowed.get(key)) {
      errors.push(`${file}: ${kind} found ${n}, allowlist permits ${allowed.get(key)}; the allowlist may not grow without review`);
    }
  }
  for (const [key, n] of allowed) {
    const [file, kind] = key.split("\0");
    const have = found.get(key) ?? 0;
    if (have < n) {
      errors.push(`${file}: ${kind} found ${have}, allowlist says ${n}; stale entry, update the allowlist (it may only shrink)`);
    }
  }
  return { errors, total, files, entries: allowed.size };
}

function main() {
  const root = resolve(process.argv[2] ?? process.cwd());
  const r = checkRawQueries(root);
  if (r.errors.length > 0) {
    for (const e of r.errors) console.error(`check-raw-queries: ${e}`);
    return 1;
  }
  console.log(`check-raw-queries: ok (${r.files} files scanned, ${r.total} calls, ${r.entries} allowlist entries)`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
