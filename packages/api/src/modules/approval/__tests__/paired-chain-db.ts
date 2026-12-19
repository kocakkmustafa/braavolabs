import { PrismaClient } from "@prisma/client";
import { expect } from "vitest";
import { makeClient } from "../../../__tests__/db/db-harness";
import { pairedLink, verifyPairedChain } from "../paired-chain";

// Called only by the restricted executor integration test, after the
// signed races and rollback probes, while membership is still active.
export async function checkChain(target: string, peer: string) {
  const owner = makeClient();
  const reader = new PrismaClient({ datasources: { db: { url: process.env.TEST_PAIRING_DATABASE_URL! } } });
  try {
    const events = await owner.$queryRaw<{ tenant_id: string; actor_id: string; approval_id: string }[]>`
      SELECT d.tenant_id,d.actor_id,d.approval_id FROM paired_audit.decisions d
      JOIN paired_audit.links l USING(receipt_id)
      WHERE l.stream=(SELECT stream FROM paired_audit.links JOIN paired_audit.decisions USING(receipt_id)
        WHERE approval_id=${target}) ORDER BY l.position`;
    expect(events).toHaveLength(3);
    const { tenant_id: tenant, actor_id: actor } = events[0]!;
    const read = (id: string, user = actor, context = tenant) => reader.$transaction(async tx => {
      await tx.$queryRaw`SELECT set_config('app.tenant_id',${context},true)`;
      return (await tx.$queryRaw<{ value: unknown }[]>`
        SELECT public.read_paired_link(${tenant},${id},${user}) AS value`)[0]!.value;
    });
    const rows = await Promise.all(events.map(async e => pairedLink.parse(await read(e.approval_id))));
    expect(verifyPairedChain(rows, pairedLink.parse(await read(target)).head)).toBe(true);
    expect(await read(target, peer)).toBeNull();
    expect(await read(target, actor, peer)).toBeNull();
    await expect(reader.$queryRaw`SELECT * FROM paired_audit.links`).rejects.toThrow();
    await expect(owner.$executeRaw`UPDATE paired_audit.links SET position=1 WHERE false`)
      .rejects.toThrow("Immutable paired decision");
    await expect(owner.$executeRaw`DELETE FROM paired_audit.links WHERE false`)
      .rejects.toThrow("Immutable paired decision");
  } finally {
    await Promise.all([reader.$disconnect(), owner.$disconnect()]);
  }
}
