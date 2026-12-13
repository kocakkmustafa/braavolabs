import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkRawQueries, scanSource } from "./check-raw-queries.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, "check-raw-queries.mjs");
const REPO = join(HERE, "..");

function repo(files, allowlist) {
  const root = mkdtempSync(join(tmpdir(), "rawq-"));
  const put = (rel, text) => {
    const p = join(root, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, text);
  };
  for (const [rel, text] of Object.entries(files)) put(rel, text);
  if (allowlist !== undefined) {
    put("scripts/raw-query-allowlist.json", typeof allowlist === "string" ? allowlist : JSON.stringify(allowlist));
  }
  return root;
}
const entry = (file, kind, count, reason = "tenant-bound tx; fixed SQL") => ({ file, kind, count, reason });
const F = "packages/api/src/a.ts";

test("clean tree with empty allowlist passes", () => {
  const r = checkRawQueries(repo({ [F]: "export const a = 1;\n" }, []));
  assert.deepEqual(r.errors, []);
});

test("allowlisted call with matching count passes", () => {
  const r = checkRawQueries(repo({ [F]: "await tx.$queryRaw`SELECT 1`;\n" }, [entry(F, "queryRaw", 1)]));
  assert.deepEqual(r.errors, []);
  assert.equal(r.total, 1);
});

test("unlisted file fails", () => {
  const r = checkRawQueries(repo({ [F]: "await tx.$queryRaw`SELECT 1`;\n" }, []));
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0], /not in allowlist/);
});

test("unlisted kind in a listed file fails", () => {
  const r = checkRawQueries(repo({ [F]: "await tx.$queryRaw`SELECT 1`;\nawait tx.$executeRaw`SELECT 2`;\n" }, [entry(F, "queryRaw", 1)]));
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0], /executeRaw/);
});

test("count increase fails", () => {
  const r = checkRawQueries(repo({ [F]: "tx.$queryRaw`a`;\ntx.$queryRaw`b`;\n" }, [entry(F, "queryRaw", 1)]));
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0], /found 2, allowlist permits 1/);
});

test("count decrease fails as stale entry", () => {
  const r = checkRawQueries(repo({ [F]: "tx.$queryRaw`a`;\n" }, [entry(F, "queryRaw", 3)]));
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0], /update the allowlist/);
});

test("entry for a file that no longer has the call fails as stale", () => {
  const r = checkRawQueries(repo({ [F]: "export {};\n" }, [entry(F, "transaction", 1)]));
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0], /update the allowlist/);
});

test("empty or blank reason fails", () => {
  for (const reason of ["", "   ", undefined]) {
    const r = checkRawQueries(repo({ [F]: "tx.$queryRaw`a`;\n" }, [{ file: F, kind: "queryRaw", count: 1, reason }]));
    assert.ok(r.errors.some((e) => /reason/.test(e)), `reason=${JSON.stringify(reason)}`);
  }
});

test("duplicate entry fails", () => {
  const r = checkRawQueries(repo({ [F]: "tx.$queryRaw`a`;\n" }, [entry(F, "queryRaw", 1), entry(F, "queryRaw", 1)]));
  assert.ok(r.errors.some((e) => /duplicate/.test(e)));
});

test("malformed JSON, non-array, bad kind and bad count fail", () => {
  assert.ok(checkRawQueries(repo({ [F]: "" }, "{not json")).errors.length > 0);
  assert.ok(checkRawQueries(repo({ [F]: "" }, { a: 1 })).errors.length > 0);
  assert.ok(checkRawQueries(repo({ [F]: "tx.$queryRaw`a`;" }, [entry(F, "bogus", 1)])).errors.length > 0);
  assert.ok(checkRawQueries(repo({ [F]: "tx.$queryRaw`a`;" }, [entry(F, "queryRaw", 0)])).errors.length > 0);
  assert.ok(checkRawQueries(repo({ [F]: "tx.$queryRaw`a`;" }, [entry(F, "queryRaw", 1.5)])).errors.length > 0);
});

test("missing allowlist file fails closed", () => {
  const r = checkRawQueries(repo({ [F]: "" }));
  assert.ok(r.errors.length > 0);
});

test("every raw kind and the bare transaction are detected", () => {
  const src = [
    "p.$queryRaw`a`;",
    "p.$queryRawUnsafe('a');",
    "p.$executeRaw`a`;",
    "p.$executeRawUnsafe('a');",
    "p.$transaction(async (tx) => {});",
    "p?.$transaction([a, b]);",
    "p.$queryRaw<X>`a`;",
    "p\n  .$executeRaw(Prisma.sql`a`);",
  ].join("\n");
  assert.deepEqual(scanSource(src), { queryRaw: 2, queryRawUnsafe: 1, executeRaw: 2, executeRawUnsafe: 1, transaction: 2 });
});

test("comments and strings are ignored; template expressions are not", () => {
  const src = [
    "// tx.$queryRaw`a`",
    "/* p.$transaction( */",
    "/**\n * p.$executeRaw`x`\n */",
    "const s = 'p.$queryRaw`a`';",
    'const t = "p.$transaction(x)";',
    "const u = `docs: p.$queryRaw but text only`;",
    "const v = `${p.$transaction(fn)}`;",
  ].join("\n");
  assert.deepEqual(scanSource(src), { transaction: 1 });
});

test("type declarations are not calls", () => {
  const src = "type T = { $queryRaw?: X; $transaction<T>(f: F): P };\nawait tenantTx((tx) => tx.$queryRaw`a`);\n";
  assert.deepEqual(scanSource(src), { queryRaw: 1 });
});

test("bracket access with a literal key is detected", () => {
  const src = [
    'await prisma["$queryRaw"]`a`;',
    "await prisma['$executeRawUnsafe']('a');",
    'await tx["$transaction"](async () => {});',
    'await tx?.["$queryRaw"]`b`;',
    'await db\n  [ "$executeRaw" ](Prisma.sql`c`);',
  ].join("\n");
  assert.deepEqual(scanSource(src), { queryRaw: 2, executeRawUnsafe: 1, transaction: 1, executeRaw: 1 });
});

test("bracket text that is not an access is ignored", () => {
  const src = ['const kinds = ["$queryRaw", "$transaction"];', 'const x = obj["$queryRawX"];', 'const y = obj["a"];', 'const z = f(["$executeRaw"]);'].join("\n");
  assert.deepEqual(scanSource(src), {});
});

test("destructuring a raw method is detected, with or without renaming", () => {
  const src = [
    "const { $queryRaw } = prisma;",
    "const { $queryRawUnsafe: q } = prisma;",
    "const { a, $executeRaw } = tx;",
    "let {\n  b,\n  $transaction: run,\n  $executeRawUnsafe = fallback,\n} = db;",
  ].join("\n");
  assert.deepEqual(scanSource(src), { queryRaw: 1, queryRawUnsafe: 1, executeRaw: 1, transaction: 1, executeRawUnsafe: 1 });
});

test("type members, object literals and plain arguments are not destructuring", () => {
  const src = [
    "type T = { $queryRaw?: X; $transaction<T>(f: F): P };",
    "type U = { $queryRaw: X };",
    "const o = { $queryRaw: fn };",
    "call(a, $queryRaw, b);",
    "call({ $executeRaw: fn });",
  ].join("\n");
  assert.deepEqual(scanSource(src), {});
});

test("a call after a regex literal that holds a quote on the same line is detected", () => {
  assert.deepEqual(scanSource('const re = /x"/; await prisma.$queryRaw`a`;'), { queryRaw: 1 });
  assert.deepEqual(scanSource("const re = /'/g; await prisma.$executeRaw`a`;"), { executeRaw: 1 });
  assert.deepEqual(scanSource('const re = /["\']+/; await tx.$transaction(f);'), { transaction: 1 });
  assert.deepEqual(scanSource("const re = /[/`]/; await tx.$queryRaw`a`;"), { queryRaw: 1 });
  assert.deepEqual(scanSource('if (/"/.test(s)) await tx.$queryRawUnsafe(s);'), { queryRawUnsafe: 1 });
});

test("text inside a regex literal is ignored and division is not a regex", () => {
  assert.deepEqual(scanSource("const re = /p.$queryRaw/;"), {});
  assert.deepEqual(scanSource("const r = a / 2; const s = b / 3; p.$queryRaw`x`;"), { queryRaw: 1 });
  assert.deepEqual(scanSource("const r = (a + b) / 2; p.$executeRaw`x`; // 1 / 2"), { executeRaw: 1 });
});

test("division after ++ and -- is not a regex start; unary plus before a regex still is", () => {
  assert.deepEqual(scanSource("const r = x++ / 2; await p.$queryRaw`a`; const t = y / 3;"), { queryRaw: 1 });
  assert.deepEqual(scanSource("const r = x-- / 2; await p.$queryRaw`a`; const t = y / 3;"), { queryRaw: 1 });
  assert.deepEqual(scanSource('a = b + /re"/.test(s); p.$queryRaw`a`;'), { queryRaw: 1 });
  assert.deepEqual(scanSource("const r = (x) / 2; p.$queryRaw`a`; const t = y / 3;"), { queryRaw: 1 });
  assert.deepEqual(scanSource("const r = a[0] / 2; p.$queryRaw`a`; const t = y / 3;"), { queryRaw: 1 });
});

test("test files and non-package paths are not scanned", () => {
  const body = "p.$queryRaw`a`;\n";
  const r = checkRawQueries(
    repo(
      {
        "packages/api/src/__tests__/x.ts": body,
        "packages/api/src/x.test.ts": body,
        "packages/api/src/x.spec.mts": body,
        "packages/api/test/y.ts": body,
        "apps/web/src/z.ts": body,
        "packages/api/src/readme.md": body,
      },
      [],
    ),
  );
  assert.deepEqual(r.errors, []);
  assert.equal(r.total, 0);
});

test("all source extensions are scanned", () => {
  const files = {};
  for (const ext of ["ts", "tsx", "mts", "js", "mjs"]) files[`packages/p/src/f.${ext}`] = "p.$queryRaw`a`;\n";
  const r = checkRawQueries(repo(files, []));
  assert.equal(r.errors.length, 5);
});

test("line drift does not matter", () => {
  const al = [entry(F, "queryRaw", 1)];
  assert.deepEqual(checkRawQueries(repo({ [F]: "tx.$queryRaw`a`;\n" }, al)).errors, []);
  assert.deepEqual(checkRawQueries(repo({ [F]: "\n\n\n// moved\ntx.$queryRaw`a`;\n" }, al)).errors, []);
});

test("CLI exits 1 on violation and 0 with one-line summary when clean", () => {
  const bad = spawnSync(process.execPath, [SCRIPT, repo({ [F]: "tx.$queryRaw`a`;\n" }, [])], { encoding: "utf8" });
  assert.equal(bad.status, 1);
  const ok = spawnSync(process.execPath, [SCRIPT, repo({ [F]: "tx.$queryRaw`a`;\n" }, [entry(F, "queryRaw", 1)])], { encoding: "utf8" });
  assert.equal(ok.status, 0);
  assert.equal(ok.stdout.trim().split("\n").length, 1);
  assert.match(ok.stdout, /^check-raw-queries: ok/);
});

test("the real repository is green", () => {
  const r = checkRawQueries(REPO);
  assert.deepEqual(r.errors, []);
  assert.ok(r.total > 0);
});
