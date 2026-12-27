/**
 * VOICE_AGENT_ENABLED before it goes on: an outgoing call costs the customer money, so on a real Postgres and Redis with a
 * made-up provider: the hourly limit holds for calls placed at one moment and for the number 0, the provider's own message
 * may come before our row without a second call following, a lost answer says that nobody should call again, and the
 * global Stop holds. Owner and, with TEST_RUNTIME_DATABASE_URL, `aicos_app`. Skips unless TEST_DATABASE_URL is set.
 */
import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import type { Router } from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
const d = hasTestDb ? describe : describe.skip;
const place = vi.fn();

const TO = "+14155550101";

d("an outgoing call is placed and counted once", () => {
  let db: PrismaClient;
  let a: Seed;
  let b: Seed;
  let voice: typeof import("../../modules/voice/voice.service");
  let runWithTenant: typeof import("../../lib/tenant-context").runWithTenant;

  beforeAll(async () => {
    vi.stubEnv("VOICE_AGENT_ENABLED", "true");
    vi.stubEnv("PROVIDER_SPEND_CAP", "false");
    vi.stubEnv("GOVERNANCE_SCOPE_STOP", "true");
    vi.stubEnv("VOICE_AI_DISCLOSURE_TEXT", "This is an automated AI assistant calling.");
    vi.stubEnv("VOICE_CALL_WINDOW", "00:00-24:00");
    db = makeClient();
    await db.$connect();
    a = await seedTenant(db, "voice-a");
    b = await seedTenant(db, "voice-b");
    voice = await import("../../modules/voice/voice.service");
    // On the real object, not a mocked module: many first imports at one moment would partly get the real one.
    vi.spyOn((await import("../../modules/voice/providers/vapi")).vapiAdapter, "placeOutboundCall").mockImplementation(place);
    ({ runWithTenant } = await import("../../lib/tenant-context"));
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await dropTenants(db, [a.tenantId, b.tenantId]);
    await db.$disconnect();
  });
  beforeEach(() => { place.mockReset().mockImplementation(async () => ({ providerCallId: `call-${randomUUID()}` })); });

  const agent = (outboundPerHour: number | null, seed = a) => db.voiceAgent.create({ data: { companyId: seed.companyId, name: "Front desk", outboundPerHour } });
  const dial = (voiceAgentId: string, seed = a) => runWithTenant(seed.tenantId, () =>
    voice.placeOutboundCall({ tenantId: seed.tenantId, voiceAgentId, calleeNumber: TO, prompt: "Confirm the appointment." }));

  it("V1 ten calls at one moment with a limit of three: three are placed", async () => {
    const { id } = await agent(3);
    const all = await Promise.allSettled(Array.from({ length: 10 }, () => dial(id)));
    expect(place).toHaveBeenCalledTimes(3);
    expect(all.filter(r => r.status === "fulfilled")).toHaveLength(3);
    for (const r of all) if (r.status === "rejected") expect(r.reason).toMatchObject({ statusCode: 429 });
  });

  it("V2 a limit of 0 places no call; no limit places it", async () => {
    await expect(dial((await agent(0)).id)).rejects.toMatchObject({ statusCode: 429 });
    expect(place).not.toHaveBeenCalled();
    await expect(dial((await agent(null)).id)).resolves.toMatchObject({ status: "ringing" });
  });

  it("V3 the provider's message comes before our own row: one outgoing call, told as placed", async () => {
    const { id } = await agent(null);
    const providerCallId = `call-${randomUUID()}`;
    place.mockImplementation(async () => {
      await runWithTenant(a.tenantId, () => voice.recordInboundCall({ voiceAgentId: id, callerNumber: TO, providerCallId }));
      return { providerCallId };
    });
    const placed = await dial(id);
    const rows = await db.voiceCall.findMany({ where: { voiceAgentId: id } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: placed.callId, direction: "OUTBOUND", calleeNumber: TO, callerNumber: "", tenantId: a.tenantId });
  });

  it("V4 a call id that belongs to another workspace is not taken over, and the answer says not to call again", async () => {
    const other = await agent(null, b);
    const providerCallId = `call-${randomUUID()}`;
    await runWithTenant(b.tenantId, () => voice.recordInboundCall({ voiceAgentId: other.id, callerNumber: TO, providerCallId }));
    place.mockResolvedValue({ providerCallId });
    await expect(dial((await agent(null)).id)).rejects.toMatchObject({ statusCode: 502, code: "CALL_NOT_RECORDED", message: expect.stringMatching(/do not call again/i) });
    expect(await db.voiceCall.findUnique({ where: { providerCallId } })).toMatchObject({ tenantId: b.tenantId, direction: "INBOUND" });
  });

  it("V5 no answer from the provider: the person and the model learn that the call may have been placed", async () => {
    place.mockRejectedValue(new TypeError("fetch failed"));
    await expect(dial((await agent(null)).id)).rejects.toMatchObject({ statusCode: 502, code: "CALL_UNCONFIRMED", message: expect.stringMatching(/may have been placed/i) });
  });

  it("V5b the provider could not be reached: no call was placed, and it does not use up the hour", async () => {
    const { id } = await agent(1);
    place.mockRejectedValueOnce(new TypeError("fetch failed", { cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }) }));
    await expect(dial(id)).rejects.toMatchObject({ statusCode: 503, message: expect.stringMatching(/no call was placed/i) });
    await expect(dial(id)).resolves.toMatchObject({ status: "ringing" });
  });

  it("V6 the global Stop refuses a call that a person starts by hand", async () => {
    const { engageScopeStop, releaseScopeStop } = await import("../../modules/governance/scope-stop");
    const { id } = await agent(null);
    const user = await db.user.create({ data: { tenantId: a.tenantId, email: `${randomUUID()}@example.com`, role: "OWNER" } });
    const actor = { tenantId: a.tenantId, userId: user.id, role: "OWNER" } as never;
    await runWithTenant(a.tenantId, () => engageScopeStop(actor, { kind: "tenant" } as never, null, null));
    await expect(dial(id)).rejects.toThrow(/Global stop/);
    expect(place).not.toHaveBeenCalled();
    await runWithTenant(a.tenantId, () => releaseScopeStop(actor, { kind: "tenant" } as never));
    await expect(dial(id)).resolves.toMatchObject({ status: "ringing" });
  });

  it("V8 a message that comes late does not open an ended call again", async () => {
    const { id } = await agent(null);
    const providerCallId = `call-${randomUUID()}`;
    const started = () => runWithTenant(a.tenantId, () => voice.recordInboundCall({ voiceAgentId: id, callerNumber: TO, providerCallId }));
    await started();
    for (const status of ["COMPLETED", "FAILED"] as const) {
      await runWithTenant(a.tenantId, () => voice.finalizeCall({ providerCallId, status, durationSeconds: 42 }));
      expect(await started()).toMatchObject({ status });
      expect(await db.voiceCall.findUnique({ where: { providerCallId } })).toMatchObject({ status, durationSeconds: 42 });
    }
  });

  it("V7 a voice agent is not tied to an agent of another company", async () => {
    const { voiceRouter } = await import("../../modules/voice/voice.router");
    const layer = (voiceRouter as Router as unknown as { stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: (...x: unknown[]) => Promise<void> }> } }> })
      .stack.find(l => l.route?.path === "/agents/:id" && l.route.methods.patch)!;
    const user = await db.user.create({ data: { tenantId: a.tenantId, email: `${randomUUID()}@example.com`, role: "OWNER" } });
    await db.companyMember.create({ data: { tenantId: a.tenantId, companyId: a.companyId, userId: user.id } }).catch(() => undefined);
    const mine = await agent(null);
    const [own, foreign] = await Promise.all([a, b].map(s => db.agent.create({ data: { companyId: s.companyId, name: "Seller", role: `seller-${randomUUID()}`, systemPrompt: "Sell." } })));
    const patch = async (agentId: string) => {
      let error: unknown;
      await runWithTenant(a.tenantId, () => layer.route!.stack.at(-1)!.handle({ params: { id: mine.id }, body: { agentId }, auth: { tenantId: a.tenantId, userId: user.id, role: "OWNER" } },
        { json: () => undefined }, (e: unknown) => { error = e; }));
      return error;
    };
    expect(await patch(foreign!.id)).toMatchObject({ statusCode: 400 });
    expect((await db.voiceAgent.findUnique({ where: { id: mine.id } }))!.agentId).toBeNull();
    expect(await patch(own!.id)).toBeUndefined();
    expect((await db.voiceAgent.findUnique({ where: { id: mine.id } }))!.agentId).toBe(own!.id);
  });
});
