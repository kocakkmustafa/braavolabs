/** The database is shared by every test file: a change of its schema in one file must not hold up the others. */
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { changeSchema, hasTestDb, makeClient } from "./db-harness";

describe.skipIf(!hasTestDb)("schema changes of the database tests", () => {
  const table = `harness_${randomUUID().replaceAll("-", "")}`;
  let db: PrismaClient;
  beforeAll(async () => { db = makeClient(); await db.$executeRawUnsafe(`CREATE TABLE ${table} (x int)`); });
  afterAll(async () => { await db.$executeRawUnsafe(`DROP TABLE ${table}`); await db.$disconnect(); });

  it("while one waits for an open transaction, others still read and write the table; afterwards it is done", async () => {
    const write = () => db.$executeRawUnsafe(`INSERT INTO ${table} VALUES (1)`);
    let done = false;
    let changed!: Promise<void>;
    await db.$transaction(async tx => {
      await tx.$executeRawUnsafe(`INSERT INTO ${table} VALUES (1)`);
      changed = changeSchema(db, `ALTER TABLE ${table} ADD COLUMN y int`).then(() => { done = true; });
      for (let i = 0; i < 10; i++) {
        await write();
        await new Promise(next => setTimeout(next, 50));
      }
      expect(done).toBe(false);
    }, { timeout: 5_000 });
    await changed;
    expect(await db.$queryRawUnsafe(`SELECT count(*)::int AS rows, count(y)::int AS y FROM ${table}`)).toEqual([{ rows: 11, y: 0 }]);
  });

  it("a statement that fails for its own reason is not tried again", async () => {
    const start = Date.now();
    await expect(changeSchema(db, `ALTER TABLE ${table} DROP COLUMN none`)).rejects.toThrow(/42703/);
    expect(Date.now() - start).toBeLessThan(10_000);
  });

  it("every trigger a test puts on a shared table goes through changeSchema", () => {
    const src = join(__dirname, "../..");
    const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter(f => f.endsWith(".db.test.ts") && !f.endsWith("db-harness.db.test.ts"));
    // `tx` is a test's own transaction, on temporary tables
    const direct = /(?<!\btx)\.\$executeRaw(?:Unsafe)?\(?\s*[`"'](?:(?:CREATE|DROP) TRIGGER|DROP FUNCTION [^`"']*CASCADE)/;
    expect(files.length).toBeGreaterThan(100);
    expect(files.filter(f => direct.test(readFileSync(join(src, f), "utf8")))).toEqual([]);
  });
});
