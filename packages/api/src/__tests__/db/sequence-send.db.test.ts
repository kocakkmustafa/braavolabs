/**
 * An outreach sequence from the enrollment to the mail: real Postgres, the real queue and worker on Redis. Only the mail
 * provider is a fake, nothing leaves. Runs as the schema owner and as aicos_app. Rules: modules/outreach/sequences.md.
 */
import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import type { Router } from "express";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { acquireRealQueueLock, bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, decider } from "./db-harness";

bindEnvToTestDb();
const REDIS = process.env.TEST_REDIS_URL;
if (REDIS) process.env.REDIS_URL = REDIS;
process.env.API_PUBLIC_URL = "https://api.example.test";
const sendEmail = vi.hoisted(() => vi.fn());
vi.mock("../../integrations/email", () => ({ sendEmail }));
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn(async () => undefined) }));

const mail = (order: number, template: string) => ({ order, channel: "EMAIL", template, delayHours: 0, subject: "Hello" });

describe.skipIf(!hasTestDb || !REDIS)("outreach sequence from enrollment to mail", () => {
  let db: PrismaClient;
  let unlock: () => Promise<void>;
  let runWithTenant: typeof import("../../lib/tenant-context").runWithTenant;
  let runner: typeof import("../../modules/outreach/sequence-runner");
  let router: Router;
  let executeTool: typeof import("../../modules/agent/tool-executor").executeTool;
  const tenants: string[] = [];
  const enrollments: string[] = [];

  beforeAll(async () => {
    unlock = await acquireRealQueueLock(REDIS!);
    db = makeClient();
    ({ runWithTenant } = await import("../../lib/tenant-context"));
    runner = await import("../../modules/outreach/sequence-runner");
    router = (await import("../../modules/outreach/router")).outreachRouter;
    ({ executeTool } = await import("../../modules/agent/tool-executor"));
    runner.initOutreachWorker();
  }, 300_000);
  afterAll(async () => {
    const { closeWorkers } = await import("../../lib/queue");
    await closeWorkers();
    for (const job of await runner.outreachQueue.getJobs()) {
      if (job && enrollments.includes(job.data.enrollmentId)) await job.remove();
    }
    await runner.outreachQueue.close();
    await dropTenants(db, tenants);
    await db.$disconnect();
    await unlock();
  }, 60_000);
  beforeEach(() => {
    for (const name of ["OUTREACH_SEQUENCES_ENABLED", "OUTBOUND_EMAIL_ENABLED", "EXACT_ACTION_APPROVAL", "GOVERNANCE_SCOPE_STOP"]) vi.stubEnv(name, "true");
    vi.stubEnv("OUTBOUND_LEGAL_SENDER_ADDRESS", "Synthetic address");
    vi.stubEnv("OUTBOUND_LEGAL_UNSUBSCRIBE_TEXT", "Stop: {url}");
    sendEmail.mockReset().mockResolvedValue({ messageId: "synthetic-1" });
  });
  afterEach(() => vi.unstubAllEnvs());

  async function setup(steps: object[] = [mail(0, "One {{contactName}}")]) {
    const seed = await seedTenant(db, "sequence");
    const { tenantId, companyId } = seed;
    tenants.push(tenantId);
    const userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId, role: "ADMIN", email: `${userId}@example.invalid` } });
    await db.companyMember.create({ data: { tenantId, companyId, userId, role: "OWNER" } });
    const contact = await db.contact.create({ data: { companyId, name: "Lead", email: `Lead-${userId}@example.invalid` } });
    const newSequence = () => db.outreachSequence.create({ data: { companyId, name: "s", channel: "EMAIL", steps: steps as never } });
    const sequence = await newSequence();
    const post = async (path: string, id: string, body: object = {}) => {
      const layer = (router as Router & { stack: any[] }).stack.find((l) => l.route?.path === path && l.route.methods.post);
      let answer: any;
      let error: any;
      const res = { status: () => res, json: (value: unknown) => { answer = value; } };
      await runWithTenant(tenantId, () =>
        layer.route.stack.at(-1).handle({ params: { id }, body, auth: { tenantId, userId } }, res, (e: unknown) => { error = e; }));
      if (answer?.id) enrollments.push(answer.id);
      return { answer, error };
    };
    const enroll = (sequenceId = sequence.id, contactId = contact.id) =>
      post("/sequences/:id/enroll", sequenceId, { contactId, consentBasis: "asked for news at the fair" });
    const row = (id: string) => db.outreachEnrollment.findUniqueOrThrow({ where: { id } });
    const logs = (action: string) => db.activityLog.findMany({ where: { tenantId, action } });
    return { ...seed, userId, contact, sequence, newSequence, post, enroll, row, logs };
  }
  const ends = (t: Awaited<ReturnType<typeof setup>>, id: string, status: string) =>
    vi.waitFor(async () => expect((await t.row(id)).status).toBe(status), { timeout: 15_000, interval: 50 });
  const waiting = async (id: string) => (await runner.outreachQueue.getDelayed()).filter((j) => j.data.enrollmentId === id);

  it("a person enrolls: every step is mailed once, in order, and the enrollment ends", async () => {
    const t = await setup([mail(1, "Two"), mail(0, "One {{contactName}}")]);
    const { answer, error } = await t.enroll();
    expect(error).toBeUndefined();
    await ends(t, answer.id, "COMPLETED");
    expect(sendEmail.mock.calls.map(([m]) => [m.to, m.body.split("<hr>")[0]])).toEqual([[t.contact.email, "One Lead"], [t.contact.email, "Two"]]);
    expect(await t.logs("outreach.enroll")).toMatchObject([{ actor: t.userId, resourceId: answer.id, details: { consentBasis: "asked for news at the fair" } }]);
    expect(await t.logs("outreach.email_sent")).toHaveLength(2);
    const meter = await db.usageMeter.findFirstOrThrow({ where: { tenantId: t.tenantId, metric: "emails_sent_today" } });
    expect(Number(meter.value)).toBe(2);
    // the same contact again
    expect((await t.enroll()).error).toMatchObject({ statusCode: 409, code: "ALREADY_ENROLLED" });
  }, 60_000);

  it("the same step in two hands at once is mailed once", async () => {
    const t = await setup();
    const row = await db.outreachEnrollment.create({ data: { sequenceId: t.sequence.id, contactId: t.contact.id } });
    await db.activityLog.create({ data: { tenantId: t.tenantId, actor: t.userId, action: runner.ENROLL_ACTION, resource: "outreach_enrollment", resourceId: row.id, details: { consentBasis: "asked", contactEmail: t.contact.email!.toLowerCase() } } });
    const job = { data: { tenantId: t.tenantId, enrollmentId: row.id, step: 0 } } as never;
    await Promise.allSettled([1, 2, 3].map(() => runWithTenant(t.tenantId, () => runner.processSequenceStep(job))));
    expect(sendEmail).toHaveBeenCalledOnce();
    expect((await t.row(row.id)).status).toBe("COMPLETED");
  }, 60_000);

  it("an enrollment without a consent record is never mailed", async () => {
    const t = await setup();
    const row = await db.outreachEnrollment.create({ data: { sequenceId: t.sequence.id, contactId: t.contact.id } });
    await runner.scheduleStep({ tenantId: t.tenantId, enrollmentId: row.id, step: 0 }, 0);
    enrollments.push(row.id);
    await ends(t, row.id, "PAUSED");
    expect(sendEmail).not.toHaveBeenCalled();
  }, 60_000);

  it("a job that names another workspace finds nothing", async () => {
    const [t, other] = [await setup(), await setup()];
    const row = await db.outreachEnrollment.create({ data: { sequenceId: t.sequence.id, contactId: t.contact.id } });
    await runWithTenant(other.tenantId, () =>
      runner.processSequenceStep({ data: { tenantId: other.tenantId, enrollmentId: row.id, step: 0 } } as never));
    expect(await t.row(row.id)).toMatchObject({ status: "ACTIVE", currentStep: 0 });
    expect((await other.enroll(t.sequence.id)).error).toMatchObject({ statusCode: 404 });
    expect((await other.enroll(other.sequence.id, t.contact.id)).error).toMatchObject({ statusCode: 404 });
    expect(sendEmail).not.toHaveBeenCalled();
  }, 60_000);

  it("the daily number is used up: nothing is sent, the step waits for the next day", async () => {
    const t = await setup();
    const now = new Date();
    const periodStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    await db.usageMeter.create({ data: { tenantId: t.tenantId, metric: "emails_sent_today", value: 100_000, periodStart, periodEnd: new Date(periodStart.getTime() + 86_400_000) } });
    const { answer } = await t.enroll();
    const [job] = await vi.waitFor(async () => { const jobs = await waiting(answer.id); expect(jobs).toHaveLength(1); return jobs; }, { timeout: 15_000 });
    expect(job!.timestamp + job!.delay).toBeGreaterThan(periodStart.getTime() + 86_400_000);
    expect(await t.row(answer.id)).toMatchObject({ status: "ACTIVE", currentStep: 0 });
    expect(sendEmail).not.toHaveBeenCalled();
  }, 60_000);

  it("unsubscribed from one sequence: the other one stops too, and nobody enrolls the address again", async () => {
    const t = await setup([{ ...mail(0, "Later"), delayHours: 1 }]);
    const [first, second] = [(await t.enroll()).answer, (await t.enroll((await t.newSequence()).id)).answer];
    expect((await t.post("/enrollments/:id/unsubscribe", first.id)).error).toBeUndefined();
    expect((await t.row(second.id)).status).toBe("UNSUBSCRIBED");
    // marking the reply afterwards does not take the opt-out back
    expect((await t.post("/enrollments/:id/reply", first.id)).error).toBeUndefined();
    expect(await t.row(first.id)).toMatchObject({ status: "UNSUBSCRIBED", repliedAt: expect.any(Date) });
    expect(await t.logs("outreach.reply_received")).toHaveLength(1);
    // an opt-out from before the route wrote the list: the runner still finds it
    await db.emailSuppression.deleteMany({ where: { tenantId: t.tenantId } });
    await db.outreachEnrollment.update({ where: { id: second.id }, data: { status: "ACTIVE" } });
    await runWithTenant(t.tenantId, () =>
      runner.processSequenceStep({ data: { tenantId: t.tenantId, enrollmentId: second.id, step: 0 } } as never));
    expect((await t.row(second.id)).status).toBe("UNSUBSCRIBED");
    expect((await t.enroll((await t.newSequence()).id)).error).toMatchObject({ statusCode: 409, code: "RECIPIENT_SUPPRESSED" });
    expect(sendEmail).not.toHaveBeenCalled();
  }, 60_000);

  it("another address or name on the contact: not mailed there, and not under the new name", async () => {
    const t = await setup([{ ...mail(0, "Hi {{contactName}}"), delayHours: 1 }]);
    const step = (id: string) => runWithTenant(t.tenantId, () =>
      runner.processSequenceStep({ data: { tenantId: t.tenantId, enrollmentId: id, step: 0 } } as never));
    const [first, second] = [(await t.enroll()).answer, (await t.enroll((await t.newSequence()).id)).answer];
    await db.contact.update({ where: { id: t.contact.id }, data: { name: "Visit evil.example" } });
    await step(first.id);
    expect(sendEmail.mock.calls.map(([m]) => m.body.split("<hr>")[0])).toEqual(["Hi Lead"]);
    await db.contact.update({ where: { id: t.contact.id }, data: { email: "other@example.invalid" } });
    await step(second.id);
    expect((await t.row(second.id)).status).toBe("PAUSED");
    expect(sendEmail).toHaveBeenCalledOnce();
  }, 60_000);

  it("a global Stop holds the step; after the release it goes out", async () => {
    const t = await setup([{ ...mail(0, "Later"), delayHours: 1 }]);
    const { answer } = await t.enroll();
    const { engageScopeStop, releaseScopeStop } = await import("../../modules/governance/scope-stop");
    const actor = { tenantId: t.tenantId, userId: t.userId };
    const step = () => runWithTenant(t.tenantId, () =>
      runner.processSequenceStep({ data: { tenantId: t.tenantId, enrollmentId: answer.id, step: 0 } } as never));
    await runWithTenant(t.tenantId, () => engageScopeStop(actor as never, { kind: "tenant" }, null, "test"));
    await step();
    expect(sendEmail).not.toHaveBeenCalled();
    expect(await t.row(answer.id)).toMatchObject({ status: "ACTIVE", currentStep: 0 });
    await runWithTenant(t.tenantId, () => releaseScopeStop(actor as never, { kind: "tenant" }));
    await step();
    expect(sendEmail).toHaveBeenCalledOnce();
  }, 60_000);

  /** An enrollment as an agent leaves it; `agentId` undefined: the record does not name the agent. */
  async function byAgent(t: Awaited<ReturnType<typeof setup>>, agentId?: string) {
    const row = await db.outreachEnrollment.create({ data: { sequenceId: (await t.newSequence()).id, contactId: t.contact.id } });
    enrollments.push(row.id);
    await db.activityLog.create({ data: { tenantId: t.tenantId, actor: "agent", action: runner.ENROLL_ACTION, resource: "outreach_enrollment", resourceId: row.id,
      details: { consentBasis: "asked", contactId: t.contact.id, contactEmail: t.contact.email!.toLowerCase(), contactName: "Lead", ...(agentId ? { agentId } : {}) } } });
    return row.id;
  }
  const stepOf = (t: Awaited<ReturnType<typeof setup>>, enrollmentId: string, step = 0) => runWithTenant(t.tenantId, () =>
    runner.processSequenceStep({ data: { tenantId: t.tenantId, enrollmentId, step } } as never));

  it("the lock of an agent holds what that agent enrolled, and nothing else; after the release it goes out", async () => {
    const t = await setup([{ ...mail(0, "Later"), delayHours: 1 }]);
    const agent = (name: string) => db.agent.create({ data: { companyId: t.companyId, name, role: name, systemPrompt: "t", tools: [] } });
    const [one, two] = [await agent("one"), await agent("two")];
    const { engageScopeStop, releaseScopeStop } = await import("../../modules/governance/scope-stop");
    const actor = { tenantId: t.tenantId, userId: t.userId };
    const lock = { kind: "agent", agentId: one.id } as const;
    const person = (await t.enroll()).answer.id;
    const [its, unnamed, others] = [await byAgent(t, one.id), await byAgent(t), await byAgent(t, two.id)];
    await runWithTenant(t.tenantId, () => engageScopeStop(actor as never, lock, t.companyId, "test"));
    for (const id of [its, unnamed]) {
      await stepOf(t, id);
      expect(await t.row(id)).toMatchObject({ status: "ACTIVE", currentStep: 0 });
      expect(await waiting(id)).toHaveLength(1); // asked again later
    }
    expect(sendEmail).not.toHaveBeenCalled();
    for (const id of [person, others]) await stepOf(t, id);
    expect(sendEmail).toHaveBeenCalledTimes(2);
    await runWithTenant(t.tenantId, () => releaseScopeStop(actor as never, lock));
    await stepOf(t, its);
    expect(sendEmail).toHaveBeenCalledTimes(3);
  }, 60_000);

  it("an opt-out covers every address the contact was enrolled with", async () => {
    const t = await setup([{ ...mail(0, "Later"), delayHours: 1 }]);
    const other = await setup([{ ...mail(0, "Later"), delayHours: 1 }]);
    const first = t.contact.email!;
    const [now, third] = [`now-${t.userId}@example.invalid`, `third-${t.userId}@example.invalid`];
    const move = (email: string) => db.contact.update({ where: { id: t.contact.id }, data: { email } });
    const contactWith = (companyId: string, email: string) => db.contact.create({ data: { companyId, name: "Again", email } });
    expect((await t.enroll()).error).toBeUndefined();
    await move(now);
    const { answer } = await t.enroll((await t.newSequence()).id);
    await move(third);
    expect((await t.post("/enrollments/:id/unsubscribe", answer.id)).error).toBeUndefined();
    const listed = async () => (await db.emailSuppression.findMany({ where: { tenantId: t.tenantId } })).map((r) => r.email).sort();
    expect(await listed()).toEqual([first.toLowerCase(), now, third].sort());
    expect(await db.outreachEnrollment.count({ where: { contactId: t.contact.id, status: "UNSUBSCRIBED" } })).toBe(2);
    // Another row of the company with the first address; also without the list, as an opt-out from before it.
    const again = await contactWith(t.companyId, first);
    for (const list of [true, false]) {
      if (!list) await db.emailSuppression.deleteMany({ where: { tenantId: t.tenantId } });
      expect((await t.enroll(t.sequence.id, again.id)).error, `list: ${list}`).toMatchObject({ statusCode: 409, code: "RECIPIENT_SUPPRESSED" });
    }
    // Another customer's list is their own.
    expect((await other.enroll(other.sequence.id, (await contactWith(other.companyId, first)).id)).error).toBeUndefined();
  }, 60_000);

  /** The recipient presses the button behind the link of a mail to this address. */
  async function followLink(tenantId: string, email: string) {
    const { unsubscribeRouter } = await import("../../modules/outreach/unsubscribe.router");
    const { createUnsubscribeToken } = await import("../../lib/unsubscribe-token");
    const { stack } = (unsubscribeRouter as Router & { stack: any[] }).stack.find((l) => l.route?.methods.post).route;
    const [scope, handle] = [stack[0].handle, stack.at(-1).handle];
    await new Promise<void>((done, failed) => {
      const res = { status: (code: number) => { expect(code).toBe(200); return res; }, json: () => done() };
      const req = { query: { token: createUnsubscribeToken(tenantId, email) } };
      scope(req, res, (e: unknown) => (e ? failed(e) : void handle(req, res, failed)));
    });
  }
  const refused = { statusCode: 409, code: "RECIPIENT_SUPPRESSED" };

  it("the link pressed several times at the same moment: every press gets the page, the address stands on the list once", async () => {
    const t = await setup([{ ...mail(0, "Later"), delayHours: 1 }]);
    const { answer } = await t.enroll();
    const { suppressEmail } = await import("../../lib/email-suppression");
    // Addresses of their own as well, so that there are enough first presses for two to meet.
    const addresses = [t.contact.email!, ...Array.from({ length: 9 }, (_, i) => `press-${i}-${t.userId}@example.invalid`)];
    for (const address of addresses) await Promise.all(Array.from({ length: 4 }, () => followLink(t.tenantId, address)));
    const rows = await db.emailSuppression.findMany({ where: { tenantId: t.tenantId } });
    expect(rows.map((r) => r.email).sort()).toEqual(addresses.map((a) => a.toLowerCase()).sort());
    expect((await t.row(answer.id)).status).toBe("UNSUBSCRIBED");
    // A later reason does not replace the first one.
    await runWithTenant(t.tenantId, () => suppressEmail(t.tenantId, addresses[0]!, "BOUNCE"));
    expect(await db.emailSuppression.findMany({ where: { tenantId: t.tenantId, email: rows[0]!.email } })).toMatchObject([{ reason: "UNSUBSCRIBE" }]);
  }, 60_000);

  it("the link in a mail: what was enrolled for that address ends, also when the contact has another one by now", async () => {
    const t = await setup([{ ...mail(0, "Later"), delayHours: 1 }]);
    const first = t.contact.email!;
    const { answer } = await t.enroll();
    await db.contact.update({ where: { id: t.contact.id }, data: { email: `now-${t.userId}@example.invalid` } });
    await followLink(t.tenantId, first);
    expect((await t.row(answer.id)).status).toBe("UNSUBSCRIBED");
    expect(await t.logs("outreach.unsubscribe_public")).toMatchObject([{ details: { enrollmentsUnsubscribed: 1 } }]);
    expect((await t.enroll((await t.newSequence()).id)).error).toMatchObject(refused);
    expect(sendEmail).not.toHaveBeenCalled();
  }, 60_000);

  it.each(["the earlier", "the present", "the only"])("the link in a mail to %s address, when every sequence has ended: all addresses are covered", async (which) => {
    const wait = [{ ...mail(0, "Later"), delayHours: 1 }];
    const [t, other] = [await setup(), await setup(wait)];
    const first = t.contact.email!;
    const [now, later] = [`now-${t.userId}@example.invalid`, `later-${t.userId}@example.invalid`];
    const move = (email: string) => db.contact.update({ where: { id: t.contact.id }, data: { email } });
    const { answer } = await t.enroll();
    await ends(t, answer.id, "COMPLETED");
    if (which !== "the only") await move(now);
    if (which === "the present") await ends(t, (await t.enroll((await t.newSequence()).id)).answer.id, "COMPLETED");
    const mails = sendEmail.mock.calls.length;
    await followLink(t.tenantId, which === "the present" ? now : first);
    const { id: next } = await db.outreachSequence.create({ data: { companyId: t.companyId, name: "next", channel: "EMAIL", steps: wait as never } });
    const enrollAt = async (email: string) =>
      (await t.enroll(next, (await db.contact.create({ data: { companyId: t.companyId, name: "Again", email } })).id)).error;
    expect(await enrollAt(first)).toMatchObject(refused);
    if (which !== "the only") expect(await enrollAt(now)).toMatchObject(refused);
    expect((await t.enroll(next)).error).toMatchObject(refused);
    await move(later);
    expect((await t.enroll(next)).error).toMatchObject(refused);
    // What ended by itself still reads so, and nobody else is touched.
    expect((await t.row(answer.id)).status).toBe("COMPLETED");
    expect(await enrollAt(`somebody-${t.userId}@example.invalid`)).toBeUndefined();
    const theirs = await db.contact.create({ data: { companyId: other.companyId, name: "Theirs", email: first } });
    expect((await other.enroll(other.sequence.id, theirs.id)).error).toBeUndefined();
    expect(sendEmail).toHaveBeenCalledTimes(mails);
  }, 60_000);

  it("a mail that may have gone out counts toward the three unanswered ones, once, and a reply takes one off", async () => {
    const t = await setup([{ ...mail(0, "Later"), delayHours: 1 }]);
    const ids: string[] = [];
    for (let n = 0; n < 5; n++) ids.push(await byAgent(t));
    const unanswered = async () => {
      const { countUnansweredSends } = await import("../../lib/spam-guard");
      return runWithTenant(t.tenantId, () => countUnansweredSends(t.tenantId, t.contact.email!));
    };
    sendEmail.mockRejectedValueOnce(new Error("no answer")).mockResolvedValueOnce({}).mockResolvedValue({ messageId: "synthetic-1" });
    await stepOf(t, ids[0]!);
    await stepOf(t, ids[1]!);
    expect(await Promise.all(ids.slice(0, 2).map(async (id) => (await t.row(id)).status))).toEqual(["PAUSED", "PAUSED"]);
    expect(await unanswered()).toBe(2);
    // The same pause written by a second job, and a pause for another reason, are no further mail.
    const [pause] = await t.logs("outreach.paused");
    const { tenantId, actor, action, resource, resourceId, details } = pause!;
    await db.activityLog.create({ data: { tenantId, actor, action, resource, resourceId, details: details as never } });
    await db.activityLog.create({ data: { tenantId, actor, action, resource, resourceId: ids[4]!, details: { step: 0, reason: "job_lost" } } });
    expect(await unanswered()).toBe(2);
    await stepOf(t, ids[2]!);
    expect(await unanswered()).toBe(3);
    await stepOf(t, ids[3]!);
    expect(sendEmail).toHaveBeenCalledTimes(3);
    expect((await t.row(ids[3]!)).status).toBe("COMPLETED");
    expect(await t.logs("outreach.spam_stop")).toMatchObject([{ resourceId: ids[3] }]);
    expect((await t.post("/enrollments/:id/reply", ids[0]!)).error).toBeUndefined();
    await stepOf(t, ids[4]!);
    expect(sendEmail).toHaveBeenCalledTimes(4);
  }, 60_000);

  /** An enrollment of `ageMs` ago whose job is gone. */
  async function lost(t: Awaited<ReturnType<typeof setup>>, ageMs: number, over: object = {}) {
    const then = new Date(Date.now() - ageMs);
    const row = await db.outreachEnrollment.create({ data: { sequenceId: t.sequence.id, contactId: t.contact.id, createdAt: then, updatedAt: then, ...over } });
    enrollments.push(row.id);
    await db.activityLog.create({ data: { tenantId: t.tenantId, actor: t.userId, action: runner.ENROLL_ACTION, resource: "outreach_enrollment", resourceId: row.id,
      createdAt: then, details: { consentBasis: "asked", contactEmail: t.contact.email!.toLowerCase(), contactName: "Lead" } } });
    return row.id;
  }
  const sweep = async (tenantId: string) => {
    const { runWithoutTenant } = await import("../../lib/tenant-context");
    const { sweepLostSteps } = await import("../../modules/outreach/lost-steps");
    return runWithoutTenant("cron:outreach-lost-steps", () => sweepLostSteps({ tenantId }));
  };
  const HOUR = 3_600_000;

  it("a step whose job is gone is queued again and mailed once, also by two sweeps at the same time", async () => {
    const t = await setup([mail(0, "One")]);
    const other = await setup();
    const id = await lost(t, 2 * HOUR);
    expect(await sweep(other.tenantId)).toEqual({ queued: 0, paused: 0 });
    const both = await Promise.all([sweep(t.tenantId), sweep(t.tenantId)]);
    expect(both.map((r) => r.queued).sort()).toEqual([0, 1]);
    await ends(t, id, "COMPLETED");
    expect(sendEmail).toHaveBeenCalledOnce();
    expect(await t.logs("outreach.requeued")).toMatchObject([{ resourceId: id, actor: "system", details: { step: 0, reason: "job_lost" } }]);
    expect(await sweep(t.tenantId)).toEqual({ queued: 0, paused: 0 });
  }, 60_000);

  it("the sweep leaves alone what has a job or just changed, and keeps the moment a step is due", async () => {
    const t = await setup([{ ...mail(0, "Later"), delayHours: 5 }]);
    const { answer } = await t.enroll();
    expect(await sweep(t.tenantId)).toEqual({ queued: 0, paused: 0 }); // just made
    const old = new Date(Date.now() - 2 * HOUR);
    await db.outreachEnrollment.update({ where: { id: answer.id }, data: { createdAt: old, updatedAt: old } });
    expect(await sweep(t.tenantId)).toEqual({ queued: 0, paused: 0 }); // has its job
    for (const job of await waiting(answer.id)) await job.remove();
    expect(await sweep(t.tenantId)).toEqual({ queued: 1, paused: 0 });
    const [job] = await waiting(answer.id);
    expect(Math.abs(job!.timestamp + job!.delay - (old.getTime() + 5 * HOUR))).toBeLessThan(60_000);
    expect(sendEmail).not.toHaveBeenCalled();
  }, 60_000);

  /** As if nothing had touched the enrollment for two hours. */
  const age = (id: string) => db.outreachEnrollment.update({ where: { id }, data: { updatedAt: new Date(Date.now() - 2 * HOUR) } });

  it("a step that was queued again and is not due yet has its job: the next sweep leaves it alone", async () => {
    const t = await setup([{ ...mail(0, "Later"), delayHours: 5 }]);
    const id = await lost(t, 2 * HOUR);
    expect(await sweep(t.tenantId)).toEqual({ queued: 1, paused: 0 });
    await age(id);
    expect(await sweep(t.tenantId)).toEqual({ queued: 0, paused: 0 });
    expect(await waiting(id)).toHaveLength(1);
    expect(await t.logs("outreach.requeued")).toHaveLength(1);
  }, 60_000);

  it("a step a person started again and that waits for its next try has its job", async () => {
    const t = await setup([mail(0, "One")]);
    const id = await lost(t, 26 * HOUR);
    expect(await sweep(t.tenantId)).toEqual({ queued: 0, paused: 1 });
    // Another job is at the mail right now: the runner throws, and the queue tries again after five minutes.
    await db.outreachEnrollment.update({ where: { id }, data: { currentStep: 1, lastSentAt: new Date() } });
    expect((await t.post("/enrollments/:id/resume", id)).error).toBeUndefined();
    await vi.waitFor(async () => expect((await waiting(id)).map((j) => j.attemptsMade)).toEqual([1]), { timeout: 15_000, interval: 50 });
    await age(id);
    expect(await sweep(t.tenantId)).toEqual({ queued: 0, paused: 0 });
    expect(await waiting(id)).toHaveLength(1);
    expect(await t.logs("outreach.requeued")).toHaveLength(0);
    expect(sendEmail).not.toHaveBeenCalled();
  }, 60_000);

  it("a job that was used up while the switch was off does not keep the step from being queued again in the same hour", async () => {
    const t = await setup([mail(0, "One")]);
    const used = async () => (await runner.outreachQueue.getCompleted()).filter((j) => ids.includes(j.data.enrollmentId)).length;
    const ids = [await lost(t, 2 * HOUR), await lost(t, 26 * HOUR, { sequenceId: (await t.newSequence()).id })];
    vi.stubEnv("OUTREACH_SEQUENCES_ENABLED", "false");
    for (const enrollmentId of ids) await runner.scheduleStep({ tenantId: t.tenantId, enrollmentId, step: 0 }, 0);
    await vi.waitFor(async () => expect(await used()).toBe(2), { timeout: 15_000, interval: 50 });
    vi.stubEnv("OUTREACH_SEQUENCES_ENABLED", "true");
    expect(await sweep(t.tenantId)).toEqual({ queued: 1, paused: 1 });
    await ends(t, ids[0]!, "COMPLETED");
    expect((await t.post("/enrollments/:id/resume", ids[1]!)).error).toBeUndefined();
    await ends(t, ids[1]!, "COMPLETED");
    expect(sendEmail).toHaveBeenCalledTimes(2);
  }, 60_000);

  it("with a switch off the sweep does nothing", async () => {
    const t = await setup();
    const id = await lost(t, 2 * HOUR);
    vi.stubEnv("OUTREACH_SEQUENCES_ENABLED", "false");
    expect(await sweep(t.tenantId)).toEqual({ queued: 0, paused: 0 });
    vi.stubEnv("OUTREACH_SEQUENCES_ENABLED", "true");
    vi.stubEnv("OUTBOUND_LEGAL_SENDER_ADDRESS", "");
    expect(await sweep(t.tenantId)).toEqual({ queued: 0, paused: 0 });
    expect(await t.row(id)).toMatchObject({ status: "ACTIVE", currentStep: 0 });
  }, 60_000);

  it("more than a day late: paused, and only a person of the company starts it again, once", async () => {
    const t = await setup([mail(0, "One")]);
    const other = await setup();
    const id = await lost(t, 26 * HOUR);
    expect(await sweep(t.tenantId)).toEqual({ queued: 0, paused: 1 });
    expect((await t.row(id)).status).toBe("PAUSED");
    expect(await t.logs("outreach.paused")).toMatchObject([{ resourceId: id, details: { step: 0, reason: "job_lost" } }]);
    expect(await sweep(t.tenantId)).toEqual({ queued: 0, paused: 0 });
    expect(sendEmail).not.toHaveBeenCalled();

    expect((await other.post("/enrollments/:id/resume", id)).error).toMatchObject({ statusCode: 404 });
    vi.stubEnv("OUTREACH_SEQUENCES_ENABLED", "false");
    expect((await t.post("/enrollments/:id/resume", id)).error).toBeDefined();
    vi.stubEnv("OUTREACH_SEQUENCES_ENABLED", "true");
    expect((await t.row(id)).status).toBe("PAUSED");
    const twice = await Promise.all([1, 2].map(() => t.post("/enrollments/:id/resume", id)));
    expect(twice.filter((r) => r.error === undefined)).toHaveLength(1);
    expect(twice.find((r) => r.error)!.error).toMatchObject({ statusCode: 409, code: "ENROLLMENT_NOT_RESUMABLE" });
    await ends(t, id, "COMPLETED");
    expect(sendEmail).toHaveBeenCalledOnce();
    expect(await t.logs("outreach.resumed")).toMatchObject([{ resourceId: id, actor: t.userId }]);
  }, 60_000);

  it("a mail that may have gone out is not repeated: the sweep lets it end in a pause nobody can resume", async () => {
    const t = await setup([mail(0, "One"), mail(1, "Two")]);
    const id = await lost(t, 2 * HOUR, { currentStep: 1, lastSentAt: new Date(Date.now() - 2 * HOUR) });
    expect(await sweep(t.tenantId)).toEqual({ queued: 1, paused: 0 });
    await ends(t, id, "PAUSED");
    await vi.waitFor(async () => expect(await t.logs("outreach.paused")).toMatchObject([{ details: { step: 0, reason: "delivery_uncertain" } }]), { timeout: 5_000 });
    expect((await t.post("/enrollments/:id/resume", id)).error).toMatchObject({ statusCode: 409, code: "ENROLLMENT_NOT_RESUMABLE" });
    expect(sendEmail).not.toHaveBeenCalled();
  }, 60_000);

  it("a later step counts from the mail before it", async () => {
    const t = await setup([mail(0, "One"), { ...mail(1, "Two"), delayHours: 72 }]);
    const id = await lost(t, 100 * HOUR, { currentStep: 1, lastSentAt: new Date(Date.now() - 70 * HOUR) });
    await db.activityLog.create({ data: { tenantId: t.tenantId, actor: "system", action: "outreach.email_sent", resource: "outreach_enrollment", resourceId: id,
      createdAt: new Date(Date.now() - 70 * HOUR), details: { step: 0, recipientEmail: t.contact.email!.toLowerCase() } } });
    expect(await sweep(t.tenantId)).toEqual({ queued: 1, paused: 0 });
    const [job] = await waiting(id);
    expect(job!.data.step).toBe(1);
    expect(Math.abs(job!.delay - 2 * HOUR)).toBeLessThan(60_000);
  }, 60_000);

  describe("which enrollments stand still, and why", () => {
    type Setup = Awaited<ReturnType<typeof setup>>;
    const read = async (t: Setup, query: object, auth: object = { tenantId: t.tenantId, userId: t.userId }) => {
      const layer = (router as Router & { stack: any[] }).stack.find((l) => l.route?.path === "/paused" && l.route.methods.get);
      let answer: any;
      let error: any;
      await runWithTenant(t.tenantId, () =>
        layer.route.stack.at(-1).handle({ query, auth }, { json: (v: unknown) => { answer = v; } }, (e: unknown) => { error = e; }));
      return { answer, error };
    };
    /** One more contact of the company with a paused enrollment and what the log says about it, oldest first. */
    const paused = async (t: Setup, name: string | null, pauses: object[], status = "PAUSED") => {
      const contact = await db.contact.create({ data: { companyId: t.companyId, name: name as string, email: `${randomUUID()}@example.invalid` } });
      const row = await db.outreachEnrollment.create({ data: { sequenceId: t.sequence.id, contactId: contact.id, status: status as never } });
      for (const [i, details] of pauses.entries()) {
        await db.activityLog.create({ data: { tenantId: t.tenantId, actor: "system", action: "outreach.paused", resource: "outreach_enrollment",
          resourceId: row.id, details, createdAt: new Date(Date.UTC(2026, 11, 1 + i)) } });
      }
      return { ...row, email: contact.email };
    };

    it("names the last reason of each and what may be started again; the started one is gone from the list", async () => {
      const t = await setup();
      const lost = await paused(t, "Lost", [{ step: 0, reason: "delivery_uncertain" }, { step: 1, reason: "job_lost" }]);
      const unsure = await paused(t, "Unsure", [{ step: 0, reason: "job_lost" }, { step: 2, reason: "delivery_uncertain" }]);
      const silent = await paused(t, "Silent", []);
      const strange = await paused(t, "Strange", [{ step: "x", reason: "text of somebody" }]);
      // Only a pause of an enrollment says why it stands still, not what else the log holds under the same id.
      for (const other of [{ action: "outreach.sent", resource: "outreach_enrollment" }, { action: "outreach.paused", resource: "other" }]) {
        await db.activityLog.create({ data: { tenantId: t.tenantId, actor: "system", ...other, resourceId: unsure.id, details: { step: 0, reason: "job_lost" } } });
      }
      await paused(t, "Active", [{ step: 0, reason: "job_lost" }], "ACTIVE");
      await paused(t, "Out", [{ step: 0, reason: "job_lost" }], "UNSUBSCRIBED");

      const { answer } = await read(t, { companyId: t.companyId });
      expect(answer).toMatchObject({ available: true, canResume: true, next: null });
      expect(new Map(answer.enrollments.map((e: any) => [e.id, e]))).toEqual(new Map([
        [lost.id, { id: lost.id, sequence: "s", contact: { name: "Lost", email: lost.email }, step: 2, reason: "job_lost", pausedAt: "2026-12-02T00:00:00.000Z", resumable: true }],
        [unsure.id, { id: unsure.id, sequence: "s", contact: { name: "Unsure", email: unsure.email }, step: 3, reason: "delivery_uncertain", pausedAt: "2026-12-02T00:00:00.000Z", resumable: false }],
        [silent.id, { id: silent.id, sequence: "s", contact: { name: "Silent", email: silent.email }, step: null, reason: null, pausedAt: null, resumable: false }],
        [strange.id, { id: strange.id, sequence: "s", contact: { name: "Strange", email: strange.email }, step: null, reason: null, pausedAt: "2026-12-01T00:00:00.000Z", resumable: false }],
      ]));
      // `resumable` is what the route takes.
      for (const e of [unsure, silent, strange]) {
        expect((await t.post("/enrollments/:id/resume", e.id)).error).toMatchObject({ statusCode: 409, code: "ENROLLMENT_NOT_RESUMABLE" });
      }
      enrollments.push(lost.id);
      expect(await t.post("/enrollments/:id/resume", lost.id)).toMatchObject({ answer: { success: true }, error: undefined });
      expect((await read(t, { companyId: t.companyId })).answer.enrollments.map((e: any) => e.id)).not.toContain(lost.id);
    }, 60_000);

    it("every reason the runner and the sweep write is one the list knows", async () => {
      const { readFileSync } = await import("node:fs");
      const { PAUSE_REASONS } = await import("../../modules/outreach/paused");
      const source = readFileSync(new URL("../../modules/outreach/sequence-runner.ts", import.meta.url), "utf8");
      const written = [...source.matchAll(/return pause\("(\w+)"\)/g)].map((m) => m[1]);
      expect(written.length).toBeGreaterThan(4);
      expect([...PAUSE_REASONS].sort()).toEqual([...new Set([...written, "delivery_uncertain", "job_lost"])].sort());
    });

    it("fifty at a time, newest first, each once", async () => {
      const t = await setup();
      const ids: string[] = [];
      for (let i = 0; i < 51; i++) ids.push((await paused(t, `N${i}`, [])).id);
      const first = (await read(t, { companyId: t.companyId })).answer;
      const rest = (await read(t, { companyId: t.companyId, after: first.next })).answer;
      expect([first.enrollments.length, rest.enrollments.length, rest.next]).toEqual([50, 1, null]);
      expect([...first.enrollments, ...rest.enrollments].map((e: any) => e.id)).toEqual(ids.sort().reverse());
    }, 60_000);

    it("only for a member of the company, and only its own", async () => {
      const [t, other] = [await setup(), await setup()];
      await paused(t, "Mine", []);
      await paused(other, "Theirs", []);
      expect((await read(t, { companyId: other.companyId })).error).toMatchObject({ statusCode: 404 });
      const beside = await db.company.create({ data: { tenantId: t.tenantId, name: "beside", slug: `beside-${randomUUID()}` } });
      expect((await read(t, { companyId: beside.id })).error).toMatchObject({ statusCode: 404 });
      await db.companyMember.create({ data: { tenantId: t.tenantId, companyId: beside.id, userId: t.userId, role: "OWNER" } });
      expect((await read(t, { companyId: beside.id })).answer.enrollments).toEqual([]);
      const stranger = await db.user.create({ data: { id: randomUUID(), tenantId: t.tenantId, role: "MEMBER", email: `${randomUUID()}@example.invalid` } });
      expect((await read(t, { companyId: t.companyId }, { tenantId: t.tenantId, userId: stranger.id })).error).toMatchObject({ statusCode: 404 });
      expect((await read(t, { companyId: t.companyId })).answer.enrollments).toMatchObject([{ contact: { name: "Mine" } }]);
      expect((await read(t, {})).error).toBeDefined();
      // A row in the log of another workspace says nothing here, whatever it points at.
      const silent = await paused(t, "Silent", []);
      await db.activityLog.create({ data: { tenantId: other.tenantId, actor: "system", action: "outreach.paused", resource: "outreach_enrollment", resourceId: silent.id, details: { step: 0, reason: "job_lost" } } });
      expect((await read(t, { companyId: t.companyId })).answer.enrollments).toMatchObject([{ id: silent.id, reason: null, resumable: false }, {}]);
    }, 60_000);

    it("switched off nothing is read; without mail or the legal texts nothing can be started", async () => {
      const t = await setup();
      await paused(t, "Lost", [{ step: 0, reason: "job_lost" }]);
      const now = async () => (await read(t, { companyId: t.companyId })).answer;
      vi.stubEnv("OUTBOUND_EMAIL_ENABLED", "false");
      expect(await now()).toMatchObject({ available: true, canResume: false, enrollments: [{ resumable: true }] });
      vi.stubEnv("OUTBOUND_EMAIL_ENABLED", "true");
      vi.stubEnv("OUTBOUND_LEGAL_SENDER_ADDRESS", "");
      expect(await now()).toMatchObject({ available: true, canResume: false });
      vi.stubEnv("OUTREACH_SEQUENCES_ENABLED", "false");
      expect(await now()).toEqual({ available: false, canResume: false, enrollments: [], next: null });
    }, 60_000);
  });

  it("a card shows the mails as they are sent, and only to the company that has them", async () => {
    const t = await setup([{ order: 0, channel: "EMAIL", template: "One", delayHours: 0 }]);
    const { enrollmentCards } = await import("../../modules/outreach/approval-card");
    const input = {
      sequenceId: t.sequence.id, sequenceName: "s", contactId: t.contact.id, contactName: "Lead", recipientEmail: t.contact.email,
      consentBasis: "asked for news”\n\n1 · +0 h · Another\nmail",
    };
    const { name } = await db.company.findUniqueOrThrow({ where: { id: t.companyId } });
    const sister = await db.company.create({ data: { id: randomUUID(), tenantId: t.tenantId, name: "Sister", slug: `sister-${t.companyId}`, status: "ACTIVE" } });
    const asks = [t.companyId, sister.id, undefined].map((companyId) => ({ companyId, input }));
    const [own, foreign, unknown] = await runWithTenant(t.tenantId, () => enrollmentCards(t.tenantId, asks));
    const basis = "“asked for news” 1 · +0 h · Another mail”";
    expect(own!.body).toBe(`${basis}\n\n1 · +0 h · Message from ${name}\nOne`);
    for (const card of [foreign, unknown]) expect(card).toMatchObject({ body: basis, cut: true, changed: true });
  });

  it.each([["the stored recipient", true], ["another recipient than the card says", false]])("an autonomous agent enrolls only after a person approved: %s", async (_name, right) => {
    const t = await setup();
    const runId = await seedRun(db, t, "RUNNING");
    const startedAt = new Date();
    const agent = await db.agent.create({ data: { companyId: t.companyId, name: "A", role: "sales", systemPrompt: "t", tools: ["email_send_sequence"] } });
    const step = await db.runStep.create({ data: { runId, agentId: agent.id, status: "RUNNING", name: "Mail", stepIndex: 0, reasoning: "synthetic", startedAt } });
    const context = {
      tenantId: t.tenantId, companyId: t.companyId, runId, runStepId: step.id, claimMs: startedAt.getTime(),
      autonomy: "AUTONOMOUS", sequential: true, allowedToolNames: ["email_send_sequence"],
    };
    const input = {
      sequenceId: t.sequence.id, sequenceName: "s", contactId: t.contact.id, contactName: "Lead",
      recipientEmail: right ? t.contact.email : "someone@example.invalid", consentBasis: "asked for news",
    };
    const call = (over: object = {}) => runWithTenant(t.tenantId, () => executeTool("email_send_sequence", input, { ...context, ...over } as never));

    expect(await call()).toMatchObject({ status: "PENDING_APPROVAL" });
    expect(await db.outreachEnrollment.count({ where: { sequenceId: t.sequence.id } })).toBe(0);
    const approval = await db.approval.findFirstOrThrow({ where: { runId } });
    // what the person sees: the true recipient and the mail, never some other draft of the company
    await db.draft.create({ data: { companyId: t.companyId, type: "EMAIL", title: "Unrelated", content: { body: "Unrelated" }, channel: "email", status: "PENDING" } });
    const { approvalRouter } = await import("../../modules/approval/router");
    const list = (approvalRouter as Router & { stack: any[] }).stack.find((l) => l.route?.path === "/" && l.route.methods.get);
    const read = () => new Promise<any[]>((resolve, reject) => {
      const res = { json: resolve, set: () => res, setHeader: () => res, status: () => res };
      void runWithTenant(t.tenantId, () =>
        list.route.stack.at(-1).handle({ query: {}, params: {}, auth: { tenantId: t.tenantId, userId: t.userId } }, res, reject));
    });
    const seen = await read();
    expect(seen).toHaveLength(1);
    const shows = ["sequenceName", "contactName", "recipientEmail", "consentBasis"];
    expect(seen[0].artifact ?? null).toEqual(right
      ? { kind: "email", source: "action", shows, title: `s → Lead <${t.contact.email}>`, body: "“asked for news”\n\n1 · +0 h · Hello\nOne Lead" }
      : { kind: "email", source: "action", shows, title: "s → Lead <someone@example.invalid>", body: "“asked for news”", cut: true, changed: true });
    if (right) {
      // Renamed after the question: the card keeps what was asked, shows no mail and says that something changed.
      await db.contact.update({ where: { id: t.contact.id }, data: { name: "Other" } });
      const [renamed] = await read();
      expect(renamed.artifact).toMatchObject({ body: "“asked for news”", cut: true, changed: true });
      await db.contact.update({ where: { id: t.contact.id }, data: { name: "Lead" } });
    }
    await db.approval.update({ where: { id: approval.id }, data: { status: "APPROVED", decidedBy: await decider(db, t), decidedAt: new Date() } });
    await db.run.update({ where: { id: runId }, data: { status: "RUNNING" } });

    const done = await call({ replayApproved: true, replayApprovalId: approval.id });
    if (!right) {
      expect(done.status).toBe("FAILED");
      expect(await db.outreachEnrollment.count({ where: { sequenceId: t.sequence.id } })).toBe(0);
      return;
    }
    expect(done).toMatchObject({ status: "COMPLETED", output: { status: "ACTIVE" } });
    const { id } = await db.outreachEnrollment.findFirstOrThrow({ where: { sequenceId: t.sequence.id } });
    enrollments.push(id);
    await ends(t, id, "COMPLETED");
    expect(sendEmail).toHaveBeenCalledOnce();
    expect(await t.logs("outreach.enroll")).toMatchObject([{ actor: "agent", details: { runId, agentId: agent.id, consentBasis: "asked for news" } }]);
    // the approval is spent
    expect((await call({ replayApproved: true, replayApprovalId: approval.id })).status).toBe("FAILED");
  }, 60_000);
});
