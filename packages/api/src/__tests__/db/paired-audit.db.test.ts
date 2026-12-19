import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { hasTestDb, makeClient } from "./db-harness";

it.skipIf(!hasTestDb)("isolates identical audit subjects and denies general app access", async () => {
  const db = makeClient();
  try {
    const alias = async (tenant: string, kind: string) => (await db.$queryRaw<{ ref: string }[]>`
      SELECT paired_audit.alias_for(${tenant}, ${kind}, 'shared') AS ref`)[0]!.ref;
    const tenant = randomUUID();
    const ref = await alias(tenant, "actor");
    expect(await alias(tenant, "actor")).toBe(ref);
    expect(await alias(tenant, "session")).not.toBe(ref);
    expect(await alias(randomUUID(), "actor")).not.toBe(ref);
    await expect(db.$executeRaw`UPDATE paired_audit.subjects SET kind='other' WHERE tenant_id=${tenant}`)
      .rejects.toThrow("Immutable paired decision");
    if (process.env.TEST_RUNTIME_DATABASE_URL) {
      expect(await db.$queryRaw`SELECT has_function_privilege('aicos_app',
        'public.read_paired_receipt(text,text,text)', 'EXECUTE') AS reader,
        has_schema_privilege('aicos_app','paired_audit','USAGE') AS raw`)
        .toEqual([{ reader: false, raw: false }]);
    }
  } finally {
    await db.$disconnect();
  }
});
