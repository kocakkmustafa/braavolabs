import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "../../../__tests__/db/db-harness";

bindEnvToTestDb();

// EK1-04 b: chat calls recorded once per provider attempt under a server-issued
// conversation; a total only when the conversation is closed and no call is open.
describe.skipIf(!hasTestDb)("conversation usage", () => {
  it("records each call once and totals only a closed conversation", async () => {
    const { openConversation, closeConversation, bindConversation, readConversationUsage, conversationRecorder } =
      await import("../conversation-usage");
    const { settledMicros } = await import("../../spend-cap/route-policy");
    const db = makeClient();
    const { tenantId } = await seedTenant(db, "ek104b");
    const other = await seedTenant(db, "ek104b-other");
    const userId = randomUUID();
    const stranger = randomUUID();
    const actor = { tenantId, userId };
    const MODEL = "claude-sonnet-5-5";
    const price = (i: number, o: number) => settledMicros(MODEL, i, o)!;
    try {
      await db.user.create({ data: { id: userId, tenantId, email: userId + "@example.test" } });
      await db.user.create({ data: { id: stranger, tenantId, email: stranger + "@example.test" } });
      expect(price(100, 20)).toBeGreaterThan(0n);

      const { id } = await openConversation(actor);
      const usage = () => readConversationUsage(actor, id);
      expect(await usage()).toMatchObject({ status: "unknown", reason: "open", openCalls: 0, totalMicroUsd: null });

      const rec = await bindConversation(actor, id);
      const a = await rec.open("ANTHROPIC", MODEL);
      const b = await rec.open("ANTHROPIC", MODEL);
      const c = await rec.open("ANTHROPIC", MODEL);
      expect(new Set([a, b, c]).size).toBe(3);
      await rec.settle(a, { model: MODEL, inputTokens: 100, outputTokens: 20 });
      // A repeated or late settlement of the same call changes nothing.
      await rec.settle(a, { model: MODEL, inputTokens: 999, outputTokens: 999 });
      const { SpendBlocked } = await import("../../../lib/provider-reservation");
      // A refused send of a settled call changes nothing; any other failure leaves
      // the call open (it may have reached the provider); a refused open call is cancelled.
      await rec.failed(a, new SpendBlocked("platform-off"));
      await rec.failed(c, new Error("socket hang up"));
      expect((await db.conversationCall.findFirst({ where: { tenantId, callId: c } }))?.state).toBe("open");
      // A global Stop: open when an earlier try had left, else proven no charge.
      const { ScopeStopError } = await import("../../pipeline/scope-stop-guard");
      await rec.failed(c, Object.assign(new ScopeStopError("stop"), { afterSend: true }));
      expect((await db.conversationCall.findFirst({ where: { tenantId, callId: c } }))?.state).toBe("open");
      await rec.failed(c, new ScopeStopError("stop"));
      expect((await db.conversationCall.findFirst({ where: { tenantId, callId: c } }))?.state).toBe("cancelled");
      // An unknown price leaves the call open rather than guessing.
      const d = await rec.open("OPENAI", "no-such-model-x");
      await rec.settle(d, { model: "no-such-model-x", inputTokens: 1, outputTokens: 1 });
      // Missing usage (0/0 from the client) is unknown, not free: stays open.
      const e = await rec.open("ANTHROPIC", MODEL);
      await rec.settle(e, { model: MODEL, inputTokens: 0, outputTokens: 0 });
      expect((await db.conversationCall.findFirst({ where: { tenantId, callId: e } }))?.state).toBe("open");
      await rec.settle(e, { model: MODEL, inputTokens: 40, outputTokens: 0 });
      expect((await db.conversationCall.findFirst({ where: { tenantId, callId: e } }))?.state).toBe("open");
      await rec.settle(e, { model: MODEL, inputTokens: 40, outputTokens: 4 });
      // Gemini: thinking tokens are not reported, so the call stays open.
      const g = await rec.open("GOOGLE", "gemini-2.5-pro");
      await rec.settle(g, { model: "gemini-2.5-pro", inputTokens: 40, outputTokens: 4 });
      expect((await db.conversationCall.findFirst({ where: { tenantId, callId: g } }))?.state).toBe("open");
      await rec.failed(g, new SpendBlocked("platform-off"));

      // Close (idempotent); no new call afterwards, no new binding.
      expect(await closeConversation(actor, id)).toEqual({ id, closed: true });
      expect(await closeConversation(actor, id)).toEqual({ id, closed: true });
      await expect(rec.open("ANTHROPIC", MODEL)).rejects.toMatchObject({ statusCode: 409 });
      await expect(bindConversation(actor, id)).rejects.toMatchObject({ statusCode: 409 });
      expect(await usage()).toMatchObject({ status: "unknown", reason: "call-open", openCalls: 2 });
      expect((await db.activityLog.findMany({ where: { tenantId, resource: "conversation", resourceId: id }, orderBy: { createdAt: "asc" } }))
        .map(l => [l.actor, l.action])).toEqual([[userId, "conversation.open"], [userId, "conversation.close"]]);

      // The late answer of b settles after the close and is counted once.
      await rec.settle(b, { model: MODEL, inputTokens: 50, outputTokens: 10 });
      expect(await usage()).toMatchObject({ status: "unknown", reason: "call-open", openCalls: 1 });
      // The unpriced call is closed out of band (as an operator would after readback).
      await db.conversationCall.updateMany({ where: { tenantId, callId: d, state: "open" },
        data: { state: "settled", actualMicros: 7n, closedAt: new Date() } });
      expect(await usage()).toEqual({
        version: "conversation-usage.v1", conversationId: id, closed: true, status: "matched", final: true, openCalls: 0,
        totalMicroUsd: (price(100, 20) + price(50, 10) + price(40, 4) + 7n).toString(), calls: 4, cancelled: 2, tokens: null,
      });
      const rows = await db.conversationCall.findMany({ where: { tenantId, conversationId: id }, orderBy: { createdAt: "asc" } });
      expect(rows.map(r => [r.callId, r.state, r.inputTokens])).toEqual([[a, "settled", 100n], [b, "settled", 50n], [c, "cancelled", null],
        [d, "settled", null], [e, "settled", 40n], [g, "cancelled", null]]);

      // Ollama and LM Studio cost nothing and leave no record.
      expect(await conversationRecorder(tenantId, id).open("OLLAMA", "llama3")).toBeNull();
      expect(await conversationRecorder(tenantId, id).open("LMSTUDIO", "llama3")).toBeNull();
      // The tenant's own CUSTOM endpoint may be a paid service: recorded, never
      // priced (even under a model name we have a list price for), so no total.
      const own = await openConversation(actor);
      const ownRec = await bindConversation(actor, own.id);
      const h = await ownRec.open("CUSTOM", MODEL);
      expect(h).toMatch(/^cv_/);
      await ownRec.settle(h!, { model: MODEL, inputTokens: 100, outputTokens: 20 });
      await ownRec.failed(h!, new Error("socket hang up"));
      expect(await db.conversationCall.findFirst({ where: { tenantId, callId: h! } }))
        .toMatchObject({ provider: "CUSTOM", state: "open", actualMicros: null });
      await closeConversation(actor, own.id);
      expect(await readConversationUsage(actor, own.id))
        .toMatchObject({ status: "unknown", reason: "call-open", openCalls: 1, totalMicroUsd: null });
      // Owner-only and tenant-only.
      const strangerActor = { tenantId, userId: stranger };
      expect(await readConversationUsage(strangerActor, id)).toBeNull();
      await expect(closeConversation(strangerActor, id)).rejects.toMatchObject({ statusCode: 404 });
      await expect(bindConversation(strangerActor, id)).rejects.toMatchObject({ statusCode: 404 });
      expect(await readConversationUsage({ tenantId: other.tenantId, userId }, id)).toBeNull();
      await expect(bindConversation(actor, "not-a-uuid")).rejects.toMatchObject({ statusCode: 404 });
      // A recorder bound to another tenant cannot write into this conversation.
      await expect(conversationRecorder(other.tenantId, id).open("ANTHROPIC", MODEL)).rejects.toThrow();
      // Open conversations per user are bounded.
      const { OPEN_CONVERSATION_CAP } = await import("../conversation-usage");
      for (let i = 0; i < OPEN_CONVERSATION_CAP; i++) await openConversation(strangerActor);
      await expect(openConversation(strangerActor)).rejects.toMatchObject({ statusCode: 409 });
      // A user of another tenant cannot own a conversation here.
      await expect(openConversation({ tenantId, userId: randomUUID() })).rejects.toThrow();
    } finally {
      await dropTenants(db, [tenantId, other.tenantId]);
      await db.$disconnect();
    }
  }, 90_000);
});
