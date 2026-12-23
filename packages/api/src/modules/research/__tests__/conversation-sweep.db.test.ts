import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "../../../__tests__/db/db-harness";

bindEnvToTestDb();

const DAY = 24 * 60 * 60 * 1000;
const MODEL = "claude-sonnet-5-5";

// EK1-04: a conversation nobody uses any more is closed, so it stops counting
// against the open-conversation cap. Its calls are never touched: an open call
// keeps its unknown cost.
describe.skipIf(!hasTestDb)("idle conversation sweep", () => {
  it("closes only idle conversations, once, and never changes a call", async () => {
    const { openConversation, conversationRecorder, readConversationUsage, OPEN_CONVERSATION_CAP } =
      await import("../conversation-usage");
    const { closeIdleConversations, runConversationSweep, CONVERSATION_IDLE_MS } = await import("../conversation-sweep");
    const db = makeClient();
    const { tenantId } = await seedTenant(db, "ek104-sweep");
    const other = await seedTenant(db, "ek104-sweep-other");
    const userId = randomUUID();
    const otherUserId = randomUUID();
    const actor = { tenantId, userId };
    try {
      await db.user.create({ data: { id: userId, tenantId, email: userId + "@example.test" } });
      await db.user.create({ data: { id: otherUserId, tenantId: other.tenantId, email: otherUserId + "@example.test" } });
      expect(CONVERSATION_IDLE_MS).toBe(7 * DAY);

      const ids: string[] = [];
      for (let i = 0; i < OPEN_CONVERSATION_CAP; i++) ids.push((await openConversation(actor)).id);
      await expect(openConversation(actor)).rejects.toMatchObject({ statusCode: 409 });
      const elsewhere = (await openConversation({ tenantId: other.tenantId, userId: otherUserId })).id;
      const [withOpenCall] = ids;
      const callId = await conversationRecorder(tenantId, withOpenCall).open("ANTHROPIC", MODEL);

      // Nothing is idle yet, and another tenant's sweep sees nothing of this one.
      expect(await closeIdleConversations(tenantId)).toBe(0);
      expect(await closeIdleConversations(tenantId, { now: Date.now() + 7 * DAY - 60_000 })).toBe(0);

      expect(await closeIdleConversations(tenantId, { now: Date.now() + 8 * DAY })).toBe(OPEN_CONVERSATION_CAP);
      expect(await closeIdleConversations(tenantId, { now: Date.now() + 8 * DAY })).toBe(0);
      expect(await db.conversation.count({ where: { tenantId, closedAt: null } })).toBe(0);
      expect(await db.conversation.count({ where: { tenantId: other.tenantId, id: elsewhere, closedAt: null } })).toBe(1);
      // The open call keeps its state: the total stays unknown, never zero.
      expect((await db.conversationCall.findFirst({ where: { tenantId, callId: callId! } }))?.state).toBe("open");
      expect(await readConversationUsage(actor, withOpenCall)).toMatchObject({ status: "unknown", reason: "call-open", totalMicroUsd: null });
      expect(await readConversationUsage(actor, ids[1])).toMatchObject({ status: "matched", totalMicroUsd: "0" });
      const log = await db.activityLog.findMany({ where: { tenantId, action: "conversation.close" } });
      expect(log).toHaveLength(OPEN_CONVERSATION_CAP);
      expect(new Set(log.map(l => l.actor))).toEqual(new Set(["system"]));
      // Room for a new one again.
      await expect(openConversation(actor)).resolves.toMatchObject({ id: expect.any(String) });

      // The cron entry walks the tenants (narrowed here: other test files share this database).
      const result = await runConversationSweep({ now: Date.now() + 8 * DAY, tenantIds: [tenantId, other.tenantId] });
      expect(result).toMatchObject({ tenants: 2, errors: 0 });
      expect(await db.conversation.count({ where: { tenantId: { in: [tenantId, other.tenantId] }, closedAt: null } })).toBe(0);
    } finally {
      await dropTenants(db, [tenantId, other.tenantId]);
      await db.$disconnect();
    }
  }, 180_000);

  it("a call made lately keeps an old conversation open", async () => {
    const { openConversation, conversationRecorder } = await import("../conversation-usage");
    const { closeIdleConversations } = await import("../conversation-sweep");
    const db = makeClient();
    const { tenantId } = await seedTenant(db, "ek104-sweep-used");
    const userId = randomUUID();
    try {
      await db.user.create({ data: { id: userId, tenantId, email: userId + "@example.test" } });
      const { id } = await openConversation({ tenantId, userId });
      await new Promise(resolve => setTimeout(resolve, 1500));
      const afterOpen = Date.now();
      await new Promise(resolve => setTimeout(resolve, 1500));
      await conversationRecorder(tenantId, id).open("ANTHROPIC", MODEL);
      // The window starts after the conversation was opened but before its last call.
      expect(await closeIdleConversations(tenantId, { now: afterOpen + DAY, idleMs: DAY })).toBe(0);
      expect(await closeIdleConversations(tenantId, { now: Date.now() + DAY + 60_000, idleMs: DAY })).toBe(1);
    } finally {
      await dropTenants(db, [tenantId]);
      await db.$disconnect();
    }
  }, 90_000);
});
