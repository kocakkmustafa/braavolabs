/** SOH-03: two places write into the chat of one run. No message is lost, none is there twice (throwaway database). */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant } from "../../../__tests__/db/db-harness";

bindEnvToTestDb();

describe.skipIf(!hasTestDb)("two writers in the chat of a run", () => {
  let db: PrismaClient, chat: typeof import("../chat"), txDb: unknown, runWithTenant: typeof import("../../../lib/tenant-context").runWithTenant;
  let seed: Awaited<ReturnType<typeof seedTenant>>, tenantId: string;
  const person = randomUUID(), colleague = randomUUID();

  beforeAll(async () => {
    vi.stubEnv("JWT_SECRET", randomUUID());
    db = makeClient();
    chat = await import("../chat");
    txDb = (await import("../../../lib/tenant-tx-db")).tenantTxDb;
    ({ runWithTenant } = await import("../../../lib/tenant-context"));
    seed = await seedTenant(db, "two-writers");
    tenantId = seed.tenantId;
    for (const id of [person, colleague]) await db.user.create({ data: { id, tenantId, email: `${id}@example.invalid` } });
  });
  afterAll(async () => { await dropTenants(db, [tenantId]); await db.$disconnect(); vi.unstubAllEnvs(); });

  const write = (runId: string, body: unknown, userId = person) => runWithTenant(tenantId, async () => chat.postChat(txDb, { tenantId, userId, runId, body }));
  const stored = (runId: string) => db.jobMessage.findMany({ where: { tenantId, runId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  const forAgent = async (runId: string) => (await db.steeringMessage.findMany({ where: { runId } })).map(s => s.content);

  it("keeps one message when the same one arrives several times at once, and hands it to the agent once", async () => {
    const runId = await seedRun(db, seed, "RUNNING"), body = { content: "Use the short title", clientId: randomUUID() };
    const answers = await Promise.all([1, 2, 3, 4].map(() => write(runId, body)));
    expect(new Set(answers.map(a => a.message.id)).size).toBe(1);
    expect(answers.filter(a => a.duplicate)).toHaveLength(3);
    expect(answers.every(a => a.queued)).toBe(true);
    expect(await stored(runId)).toHaveLength(1);
    expect(await forAgent(runId)).toEqual(["Use the short title"]);
    expect(await db.activityLog.count({ where: { tenantId, resourceId: runId, action: "run.chat.send" } })).toBe(1);
  });

  it("keeps every message of both writers, each once, also when every request is sent twice", async () => {
    const runId = await seedRun(db, seed, "RUNNING");
    const all = [person, colleague].flatMap(userId => Array.from({ length: 8 }, (_, n) => ({ userId, body: { content: `${userId === person ? "web" : "phone"} ${n}`, clientId: randomUUID() } })));
    await Promise.all([...all, ...all].map(m => write(runId, m.body, m.userId)));
    const words = all.map(m => m.body.content).sort();
    expect((await stored(runId)).map(m => m.content).sort()).toEqual(words);
    expect((await forAgent(runId)).sort()).toEqual(words);
  });

  it("refuses other words under a used id and keeps the first", async () => {
    const runId = await seedRun(db, seed, "RUNNING"), clientId = randomUUID();
    await write(runId, { content: "first", clientId });
    await expect(write(runId, { content: "second", clientId })).rejects.toMatchObject({ statusCode: 409, code: "chat_client_id_used" });
    expect((await stored(runId)).map(m => m.content)).toEqual(["first"]);
  });

  it("binds an id to its writer and its run: nobody gets another message back", async () => {
    const one = await seedRun(db, seed, "RUNNING"), two = await seedRun(db, seed, "RUNNING"), clientId = randomUUID();
    const mine = await write(one, { content: "the same words", clientId });
    for (const other of [await write(one, { content: "the same words", clientId }, colleague), await write(two, { content: "the same words", clientId })]) {
      expect(other.duplicate).toBeUndefined();
      expect(other.message).toMatchObject({ mine: true });
      expect(other.message.id).not.toBe(mine.message.id);
    }
  });

  it("finds the message again after an edit, after the run ended and when the chat is full", async () => {
    const runId = await seedRun(db, seed, "RUNNING"), body = { content: "original", clientId: randomUUID() };
    const { message } = await write(runId, body);
    await db.jobMessage.update({ where: { id: message.id }, data: { editedContent: "edited", revision: 2 } });
    await db.run.update({ where: { id: runId }, data: { status: "COMPLETED" } });
    await db.jobMessage.createMany({ data: Array.from({ length: chat.CHAT_MAX_MESSAGES_PER_RUN - 1 }, () => ({ tenantId, runId, role: "USER" as const, content: "x", authorUserId: person })) });
    expect(await write(runId, body)).toEqual({ message: { ...message, content: "edited", revision: 2 }, queued: true, duplicate: true });
    await expect(write(runId, { content: "one more", clientId: randomUUID() })).rejects.toMatchObject({ statusCode: 409, code: "chat_limit" });
  });

  it("takes the same words typed twice as two messages, with two ids or with none", async () => {
    const runId = await seedRun(db, seed, "RUNNING");
    for (const body of [{ content: "yes", clientId: randomUUID() }, { content: "yes", clientId: randomUUID() }, { content: "yes" }, { content: "yes" }]) await write(runId, body);
    expect(await stored(runId)).toHaveLength(4);
  });

  it.each(["", "short", "a b c d e f", "x".repeat(65), 12345678, null])("refuses an odd id (%s)", async (clientId) => {
    await expect(write("any", { content: "x", clientId })).rejects.toMatchObject({ statusCode: 400 });
  });
});
