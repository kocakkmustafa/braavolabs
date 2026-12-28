/**
 * GUV-05: deleting a pipeline deletes its runs and steps one by one, and every row looks for its children in each table that
 * points to it. A foreign key without an index of its own makes that one full read of the child table per row.
 * Real Postgres; skips without TEST_DATABASE_URL.
 */
import { afterAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("indexes behind deleted runs, steps and memory items", () => {
  const db = new PrismaClient({ datasources: { db: { url: url ?? "postgresql://unused" } } });
  afterAll(() => db.$disconnect());

  it("every foreign key to them is the first column of a valid index", async () => {
    const keys = await db.$queryRaw<{ key: string; indexed: boolean }[]>`
      SELECT c.conrelid::regclass::text || '.' || a.attname AS key,
        EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.conrelid AND i.indisvalid AND i.indpred IS NULL
          AND i.indkey[0] = ANY(c.conkey)
          AND (cardinality(c.conkey) = 1 OR i.indkey[1] = ANY(c.conkey))) AS indexed
      FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
      WHERE c.contype = 'f' AND c.confrelid IN ('runs'::regclass, 'run_steps'::regclass, 'memory_items'::regclass)`;
    expect(keys.length).toBeGreaterThan(10);
    expect(keys.filter((k) => !k.indexed).map((k) => k.key)).toEqual([]);
  });

  it("the three list indexes exist and are valid", async () => {
    const rows = await db.$queryRaw<{ name: string }[]>`
      SELECT c.relname::text AS name FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
      WHERE i.indisvalid AND c.relname IN ('runs_pipeline_id_created_at_idx', 'run_steps_agent_id_created_at_idx', 'tool_calls_tool_name_created_at_idx')
      ORDER BY 1`;
    expect(rows.map((r) => r.name)).toEqual([
      "run_steps_agent_id_created_at_idx",
      "runs_pipeline_id_created_at_idx",
      "tool_calls_tool_name_created_at_idx",
    ]);
  });

  it("a deleted person or company and a reported skill version find their rows by a valid index", async () => {
    const rows = await db.$queryRaw<{ name: string; definition: string }[]>`
      SELECT c.relname::text AS name, regexp_replace(pg_get_indexdef(i.indexrelid), '^.* ON public\\.', '') AS definition
      FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
      WHERE i.indisvalid AND c.relname IN ('approvals_decided_by_idx', 'media_assets_company_id_idx', 'skill_reports_version_id_idx')
      ORDER BY 1`;
    expect(rows).toEqual([
      { name: "approvals_decided_by_idx", definition: "approvals USING btree (decided_by)" },
      { name: "media_assets_company_id_idx", definition: "media_assets USING btree (company_id)" },
      { name: "skill_reports_version_id_idx", definition: "skill_reports USING btree (version_id)" },
    ]);
  });
});
