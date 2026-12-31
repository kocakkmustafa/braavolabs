/**
 * B-06 — outreach sequences stay OFF on the server until
 * OUTREACH_SEQUENCES_ENABLED=true (and the worker also needs
 * OUTBOUND_EMAIL_ENABLED=true before it may email a contact).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Router } from "express";

const companyFindFirst = vi.hoisted(() => vi.fn());
const sequenceCreate = vi.hoisted(() => vi.fn());
const sequenceFindUnique = vi.hoisted(() => vi.fn());
const contactFindFirst = vi.hoisted(() => vi.fn());
const enrollmentCount = vi.hoisted(() => vi.fn());
const enrollmentCreate = vi.hoisted(() => vi.fn());
const enrollmentFindUnique = vi.hoisted(() => vi.fn());
const enrollmentUpdate = vi.hoisted(() => vi.fn());
const activityLogCreate = vi.hoisted(() => vi.fn());
const activityLogCount = vi.hoisted(() => vi.fn());
const activityLogFindMany = vi.hoisted(() => vi.fn());
const sendEmail = vi.hoisted(() => vi.fn());
const queueAdd = vi.hoisted(() => vi.fn());
const suppressionFindFirst = vi.hoisted(() => vi.fn());
const enrollmentUpdateMany = vi.hoisted(() => vi.fn());
const enrollmentFindFirst = vi.hoisted(() => vi.fn());
const enrollmentDeleteMany = vi.hoisted(() => vi.fn());
const activityLogFindFirst = vi.hoisted(() => vi.fn());
const claimEmailQuota = vi.hoisted(() => vi.fn());

const txFlipLog = vi.hoisted(() => [] as unknown[]);
const txRolledBack = vi.hoisted(() => vi.fn());
const txClient = vi.hoisted(() => vi.fn());

vi.mock("../../../lib/db", () => ({
  prisma: {
    company: { findFirst: (...a: unknown[]) => companyFindFirst(...a) },
    outreachSequence: {
      create: (...a: unknown[]) => sequenceCreate(...a),
      findUnique: (...a: unknown[]) => sequenceFindUnique(...a),
    },
    contact: { findFirst: (...a: unknown[]) => contactFindFirst(...a) },
    outreachEnrollment: {
      count: (...a: unknown[]) => enrollmentCount(...a),
      create: (...a: unknown[]) => enrollmentCreate(...a),
      findUnique: (...a: unknown[]) => enrollmentFindUnique(...a),
      findFirst: (...a: unknown[]) => enrollmentFindFirst(...a),
      deleteMany: (...a: unknown[]) => enrollmentDeleteMany(...a),
      update: (...a: unknown[]) => enrollmentUpdate(...a),
      updateMany: (...a: unknown[]) => enrollmentUpdateMany(...a),
    },
    emailSuppression: {
      findFirst: (...a: unknown[]) => suppressionFindFirst(...a),
      createMany: vi.fn(),
    },
    activityLog: {
      create: (...a: unknown[]) => activityLogCreate(...a),
      count: (...a: unknown[]) => activityLogCount(...a),
      findMany: (...a: unknown[]) => activityLogFindMany(...a),
      findFirst: (...a: unknown[]) => activityLogFindFirst(...a),
    },
  },
  // BRA-204 F1: the reply flip + log run in tenantTx (prisma.$transaction is gone from the mock on purpose:
  // a regression to the bare client would fail here).
  tenantTx: async (fn: (tx: unknown) => Promise<unknown>) => {
    // Minimal rollback model: a throwing callback restores the flip.
    const snapshot = txFlipLog.length;
    try { return await fn(txClient()); } catch (e) { txFlipLog.length = snapshot; txRolledBack(); throw e; }
  },
}));
vi.mock("../../../middleware/auth", () => ({
  authMiddleware: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../../lib/logger", () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../../config/env", () => ({
  env: {
    REDIS_URL: "redis://127.0.0.1:1",
    JWT_SECRET: "test-jwt-secret-at-least-32-characters-long-xx",
    API_PUBLIC_URL: "https://api.example.test",
  },
}));
vi.mock("../../../integrations/email", () => ({ sendEmail: (...a: unknown[]) => sendEmail(...a) }));
// The real counter needs PostgreSQL: sequence-send.db.test.ts uses it.
vi.mock("../../draft/router", () => ({ claimEmailQuota: (...a: unknown[]) => claimEmailQuota(...a) }));
vi.mock("bullmq", () => ({
  Queue: class { add = (...a: unknown[]) => queueAdd(...a); },
  Worker: class { on() {} },
}));

import { env } from "../../../config/env";
import { outreachRouter } from "../router";
import { enrollmentOfJob, processSequenceStep, scheduleStep } from "../sequence-runner";
import { sequenceSteps } from "../steps";

it.each(["cmd1x2y3z0000abcd", "7c1f2f6e-0b7a-4b1e-9d53-2f3a4b5c6d7e"])("a job id names its enrollment %s, queued the first time or again", async (enrollmentId) => {
  queueAdd.mockReset().mockResolvedValue({});
  for (const again of [false, true]) await scheduleStep({ tenantId: "tenant-1", enrollmentId, step: 12 }, 3_600_000, again);
  const made = queueAdd.mock.calls.map(([, , options]) => (options as { jobId: string }).jobId);
  expect(new Set(made).size).toBe(2);
  expect(made.map(enrollmentOfJob)).toEqual([enrollmentId, enrollmentId]);
  // The last parts of a UUID can be digits only.
  expect(enrollmentOfJob(`${enrollmentId}-0-494000-12345678-1234-4123-8123-123456789012`)).toBe(enrollmentId);
});

function handler(path: string) {
  const layer = (outreachRouter as Router & { stack: any[] }).stack.find(
    (entry) => entry.route?.path === path && entry.route.methods.post,
  );
  if (!layer) throw new Error(`Outreach POST ${path} missing`);
  return layer.route.stack.at(-1).handle as (req: any, res: any, next: (error?: any) => void) => Promise<void>;
}

async function invoke(path: string, body: Record<string, unknown>, params: Record<string, string> = {}) {
  const json = vi.fn();
  const res = { status: vi.fn(() => ({ json })), json };
  let error: any;
  await handler(path)(
    { params, body, auth: { tenantId: "tenant-1", userId: "user-1" } },
    res,
    (nextError?: any) => { error = nextError; },
  );
  return { res, json, error };
}

const enrollBody = { contactId: "contact-1", consentBasis: "signed up at the fair" };
/** Every change of the runner names the tenant and holds only while the enrollment is active. */
const activeRow = (extra: object = {}) => ({ id: "enr-1", status: "ACTIVE", ...extra, sequence: { company: { tenantId: "tenant-1" } } });

function enableAll(withLegal = true) {
  vi.stubEnv("OUTREACH_SEQUENCES_ENABLED", "true");
  vi.stubEnv("OUTBOUND_EMAIL_ENABLED", "true");
  if (withLegal) {
    vi.stubEnv("OUTBOUND_LEGAL_SENDER_ADDRESS", "Test Street 1, Test City");
    vi.stubEnv("OUTBOUND_LEGAL_UNSUBSCRIBE_TEXT", "Opt out here: {url}");
  }
}

const sequenceBody = {
  companyId: "company-1",
  name: "Seq",
  channel: "EMAIL",
  steps: [{ order: 0, channel: "EMAIL", template: "Hi", delayHours: 0 }],
};

function activeEnrollment() {
  return {
    id: "enr-1",
    status: "ACTIVE",
    currentStep: 0,
    contact: { email: "lead@example.test", name: "Lead" },
    sequence: {
      steps: [{ type: "email", subject: "Hello", body: "Hi {{contactName}}", delayDays: 1 }],
      enabled: true,
      company: { id: "company-1", tenantId: "tenant-1", name: "Acme", status: "ACTIVE" },
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  txFlipLog.length = 0;
  txClient.mockImplementation(() => ({
    outreachEnrollment: {
      create: (...a: unknown[]) => enrollmentCreate(...a),
      updateMany: (...a: unknown[]) => enrollmentUpdateMany(...a),
    },
    activityLog: { create: (...a: unknown[]) => activityLogCreate(...a) },
  }));
  companyFindFirst.mockResolvedValue({ id: "company-1" });
  sequenceCreate.mockResolvedValue({ id: "seq-1" });
  sequenceFindUnique.mockResolvedValue({ id: "seq-1", enabled: true, steps: sequenceBody.steps, company: { tenantId: "tenant-1", status: "ACTIVE" } });
  contactFindFirst.mockResolvedValue({ id: "contact-1", companyId: "company-1", email: "lead@example.test" });
  enrollmentCount.mockResolvedValue(0);
  enrollmentCreate.mockResolvedValue({ id: "enr-1" });
  enrollmentFindUnique.mockResolvedValue(activeEnrollment());
  enrollmentUpdate.mockResolvedValue({});
  activityLogCreate.mockResolvedValue({});
  activityLogCount.mockResolvedValue(0);
  activityLogFindMany.mockResolvedValue([]);
  sendEmail.mockResolvedValue({ messageId: "sg-1" });
  vi.stubEnv("OUTREACH_SEQUENCES_ENABLED", "false");
  vi.stubEnv("OUTBOUND_EMAIL_ENABLED", "false");
  suppressionFindFirst.mockResolvedValue(null);
  enrollmentUpdateMany.mockResolvedValue({ count: 1 });
  enrollmentFindFirst.mockResolvedValue(null);
  enrollmentDeleteMany.mockResolvedValue({ count: 1 });
  activityLogFindFirst.mockResolvedValue({
    details: { consentBasis: "signed up at the fair", contactEmail: "lead@example.test", contactName: "Lead" },
  });
  claimEmailQuota.mockResolvedValue({ ok: true, sent: 1, limit: 200 });
  queueAdd.mockResolvedValue({});
});

afterEach(() => { vi.unstubAllEnvs(); });

describe("outreach API — B-06 gate", () => {
  it.each([undefined, "false"])("OUTREACH_SEQUENCES_ENABLED=%s refuses sequence create with 422", async (value) => {
    if (value === undefined) delete process.env.OUTREACH_SEQUENCES_ENABLED;
    const { error, json } = await invoke("/sequences", sequenceBody);
    expect(error).toMatchObject({ statusCode: 422, code: "OUTREACH_SEQUENCES_DISABLED" });
    expect(json).not.toHaveBeenCalled();
    expect(sequenceCreate).not.toHaveBeenCalled();
    expect(activityLogCreate).not.toHaveBeenCalled();
  });

  it("refuses enrollment with 422 before touching the contact", async () => {
    const { error } = await invoke("/sequences/:id/enroll", enrollBody, { id: "seq-1" });
    expect(error).toMatchObject({ statusCode: 422, code: "OUTREACH_SEQUENCES_DISABLED" });
    expect(sequenceFindUnique).not.toHaveBeenCalled();
    expect(enrollmentCreate).not.toHaveBeenCalled();
  });

  it("keeps unsubscribe available while disabled", async () => {
    enrollmentFindUnique.mockResolvedValue({ id: "enr-1", sequence: { company: { tenantId: "tenant-1" } }, contact: { id: "contact-1", email: "lead@example.test" } });
    const { error, json } = await invoke("/enrollments/:id/unsubscribe", {}, { id: "enr-1" });
    expect(error).toBeUndefined();
    expect(json).toHaveBeenCalledWith({ success: true });
    expect(enrollmentUpdateMany).toHaveBeenCalledWith({
      where: { id: "enr-1", sequence: { company: { tenantId: "tenant-1" } } },
      data: { status: "UNSUBSCRIBED", unsubscribedAt: expect.any(Date) },
    });
  });

  it("restores create and enroll when the flags are \"true\" and the legal config is there", async () => {
    enableAll();
    const created = await invoke("/sequences", sequenceBody);
    expect(created.error).toBeUndefined();
    expect(created.res.status).toHaveBeenCalledWith(201);
    expect(sequenceCreate).toHaveBeenCalledOnce();

    const enrolled = await invoke("/sequences/:id/enroll", enrollBody, { id: "seq-1" });
    expect(enrolled.error).toBeUndefined();
    expect(enrolled.res.status).toHaveBeenCalledWith(201);
    expect(enrollmentCreate).toHaveBeenCalledOnce();
  });
});

describe("outreach worker — B-06 gate", () => {
  const job = { data: { enrollmentId: "enr-1" } } as any;

  it.each([
    ["false", "false"],
    ["true", "false"],
    ["false", "true"],
  ])("outreach=%s email=%s consumes the step without sending or advancing", async (outreach, email) => {
    vi.stubEnv("OUTREACH_SEQUENCES_ENABLED", outreach);
    vi.stubEnv("OUTBOUND_EMAIL_ENABLED", email);
    await processSequenceStep(job);
    expect(enrollmentFindUnique).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
    expect(enrollmentUpdateMany).not.toHaveBeenCalled();
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it("restores the previous step processing when both flags and the legal config are set", async () => {
    enableAll();
    await processSequenceStep(job);
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({
      to: "lead@example.test",
      subject: "Hello",
      body: expect.stringMatching(/^Hi Lead<hr>/),
      outbound: { tenantId: "tenant-1" },
    }));
    expect(enrollmentUpdateMany).toHaveBeenCalledWith({
      where: activeRow({ currentStep: 0 }), data: { currentStep: 1, lastSentAt: expect.any(Date) },
    });
    expect(enrollmentUpdateMany).toHaveBeenLastCalledWith({ where: activeRow(), data: { status: "COMPLETED" } });
  });

  it("appends the opt-out link and the sender address from config", async () => {
    enableAll();
    await processSequenceStep(job);
    const { body } = sendEmail.mock.calls[0][0] as { body: string };
    expect(body).toContain('Opt out here: <a href="https://api.example.test/api/v1/public/unsubscribe?token=');
    expect(body).toContain("Test Street 1, Test City");
  });

  it.each([["OUTBOUND_LEGAL_SENDER_ADDRESS"], ["OUTBOUND_LEGAL_UNSUBSCRIBE_TEXT"]])(
    "flags true but %s missing: LEGAL_CONFIG_MISSING, nothing sent or advanced",
    async (name) => {
      enableAll();
      vi.stubEnv(name, "");
      await processSequenceStep(job);
      expect(sendEmail).not.toHaveBeenCalled();
      expect(enrollmentUpdateMany).not.toHaveBeenCalled();
      expect(queueAdd).not.toHaveBeenCalled();
    },
  );

  it("an unsubscribe text without the {url} placeholder counts as missing", async () => {
    enableAll();
    vi.stubEnv("OUTBOUND_LEGAL_UNSUBSCRIBE_TEXT", "Reply STOP");
    await processSequenceStep(job);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("a suppressed recipient is never mailed: enrollment UNSUBSCRIBED + activity logged", async () => {
    enableAll();
    suppressionFindFirst.mockResolvedValue({ id: "sup-1" });
    await processSequenceStep(job);
    expect(suppressionFindFirst).toHaveBeenCalledWith({
      where: { tenantId: "tenant-1", email: "lead@example.test" },
      select: { id: true },
    });
    expect(sendEmail).not.toHaveBeenCalled();
    expect(enrollmentUpdateMany).toHaveBeenCalledWith({
      where: activeRow(),
      data: { status: "UNSUBSCRIBED", unsubscribedAt: expect.any(Date) },
    });
    expect(activityLogCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ tenantId: "tenant-1", action: "outreach.suppressed_skip" }),
    });
  });

  it("spam guard in the runner: 3 unanswered sends stop the sequence (same result as before)", async () => {
    enableAll();
    activityLogCount.mockResolvedValueOnce(3).mockResolvedValueOnce(0);
    await processSequenceStep(job);
    expect(sendEmail).not.toHaveBeenCalled();
    expect(enrollmentUpdateMany).toHaveBeenCalledWith({ where: activeRow(), data: { status: "COMPLETED" } });
    expect(activityLogCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ action: "outreach.spam_stop", tenantId: "tenant-1" }),
    });
  });

  it("spam guard in the runner: replies offset sends (4 sent - 2 replies = 2 unanswered: still sends)", async () => {
    enableAll();
    activityLogCount.mockResolvedValueOnce(4).mockResolvedValueOnce(2);
    await processSequenceStep(job);
    expect(sendEmail).toHaveBeenCalledOnce();
  });
});

describe("enroll endpoint: spam guard uses the shared threshold", () => {
  beforeEach(() => enableAll());

  it("2 active unanswered enrollments: allowed", async () => {
    enrollmentCount.mockResolvedValue(2);
    const { error, res } = await invoke("/sequences/:id/enroll", enrollBody, { id: "seq-1" });
    expect(error).toBeUndefined();
    expect(res.status).toHaveBeenCalledWith(201);
  });

  it("a suppressed contact is not enrolled: 409 RECIPIENT_SUPPRESSED + activity_log", async () => {
    contactFindFirst.mockResolvedValue({ id: "contact-1", companyId: "company-1", email: "Lead@Example.test" });
    suppressionFindFirst.mockResolvedValue({ id: "sup-1" });
    const { error } = await invoke("/sequences/:id/enroll", enrollBody, { id: "seq-1" });
    expect(error).toMatchObject({ statusCode: 409, code: "RECIPIENT_SUPPRESSED" });
    expect(suppressionFindFirst).toHaveBeenCalledWith({
      where: { tenantId: "tenant-1", email: "lead@example.test" },
      select: { id: true },
    });
    expect(enrollmentCreate).not.toHaveBeenCalled();
    expect(activityLogCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        tenantId: "tenant-1",
        action: "outreach.enroll_blocked_suppressed",
        resourceId: "contact-1",
      }),
    });
  });

  it("a contact that is not suppressed still enrols", async () => {
    contactFindFirst.mockResolvedValue({ id: "contact-1", companyId: "company-1", email: "ok@example.test" });
    suppressionFindFirst.mockResolvedValue(null);
    const { error, res } = await invoke("/sequences/:id/enroll", enrollBody, { id: "seq-1" });
    expect(error).toBeUndefined();
    expect(res.status).toHaveBeenCalledWith(201);
  });

  it("3 active unanswered enrollments: 429, scoped to the tenant", async () => {
    enrollmentCount.mockResolvedValue(3);
    const { error } = await invoke("/sequences/:id/enroll", enrollBody, { id: "seq-1" });
    expect(error).toMatchObject({ statusCode: 429 });
    expect(enrollmentCount).toHaveBeenCalledWith({
      where: {
        contactId: "contact-1",
        status: "ACTIVE",
        repliedAt: null,
        sequence: { company: { tenantId: "tenant-1" } },
      },
    });
    expect(enrollmentCreate).not.toHaveBeenCalled();
  });
});

describe("reply endpoint: records outreach.reply_received for the spam guard", () => {
  it("marks the enrollment replied and logs contactEmail (the key spam-guard counts)", async () => {
    enrollmentUpdateMany.mockResolvedValue({ count: 1 });
    const { error, json } = await invoke("/enrollments/:id/reply", {}, { id: "enr-1" });
    expect(error).toBeUndefined();
    expect(json).toHaveBeenCalledWith({ success: true });
    expect(enrollmentUpdateMany).toHaveBeenCalledWith({
      where: { id: "enr-1", repliedAt: null, sequence: { company: { tenantId: "tenant-1" } }, status: { not: "UNSUBSCRIBED" } },
      data: { repliedAt: expect.any(Date), status: "COMPLETED" },
    });
    expect(activityLogCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        tenantId: "tenant-1",
        action: "outreach.reply_received",
        resourceId: "enr-1",
        details: expect.objectContaining({ contactEmail: "lead@example.test" }),
      }),
    });
  });

  it("double call: only the call that flips repliedAt writes one record", async () => {
    enrollmentUpdateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValue({ count: 0 });
    const a = await invoke("/enrollments/:id/reply", {}, { id: "enr-1" });
    const b = await invoke("/enrollments/:id/reply", {}, { id: "enr-1" });
    expect(a.error).toBeUndefined();
    expect(b.error).toBeUndefined();
    expect(b.json).toHaveBeenCalledWith({ success: true });
    expect(activityLogCreate).toHaveBeenCalledTimes(1);
  });

  it("a failing log write rolls the transaction back and surfaces the error", async () => {
    enrollmentUpdateMany.mockResolvedValue({ count: 1 });
    activityLogCreate.mockRejectedValueOnce(new Error("db down"));
    const { error, json } = await invoke("/enrollments/:id/reply", {}, { id: "enr-1" });
    expect(error).toMatchObject({ message: "db down" });
    expect(json).not.toHaveBeenCalled();
    expect(txRolledBack).toHaveBeenCalledOnce();
  });

  it("spam guard never goes negative (more replies than sends)", async () => {
    activityLogCount.mockResolvedValueOnce(1).mockResolvedValueOnce(3);
    const { countUnansweredSends } = await import("../../../lib/spam-guard");
    expect(await countUnansweredSends("tenant-1", "lead@example.test")).toBe(0);
  });

  it("another tenant's enrollment is 404 and writes nothing", async () => {
    enrollmentFindUnique.mockResolvedValue({ ...activeEnrollment(), sequence: { company: { tenantId: "other" } } });
    const { error } = await invoke("/enrollments/:id/reply", {}, { id: "enr-1" });
    expect(error).toMatchObject({ statusCode: 404 });
    expect(activityLogCreate).not.toHaveBeenCalled();
  });
});

describe("sequenceSteps", () => {
  it("reads the form of the route and the older one, in the order given", () => {
    expect(sequenceSteps([
      { order: 2, channel: "LINKEDIN", template: "Call", delayHours: 24 },
      { order: 1, channel: "EMAIL", template: "Hi", delayHours: 1, subject: "S" },
    ])).toEqual([
      { email: true, body: "Hi", subject: "S", delayMs: 3_600_000 },
      { email: false, body: "Call", delayMs: 86_400_000 },
    ]);
    expect(sequenceSteps([{ type: "email", body: "Hi", delayDays: 2 }])).toEqual([{ email: true, body: "Hi", delayMs: 172_800_000 }]);
  });
  it.each([
    [null], ["x"], [[null]], [[{ type: "email" }]], [[{ channel: "EMAIL", template: " ", delayHours: 0 }]],
    [[{ channel: "EMAIL", template: "Hi", delayHours: -1 }]], [[{ channel: "EMAIL", template: "Hi", delayHours: "1" }]],
    [[{ channel: "EMAIL", template: "Hi", delayHours: 9000 }]], [[{ channel: "EMAIL", template: "Hi", delayHours: 0, subject: 4 }]],
  ])("cannot be read: %j", (raw) => { expect(sequenceSteps(raw)).toBeNull(); });
});

describe("enroll endpoint: the first step is queued", () => {
  beforeEach(() => enableAll());
  const enroll = (body: Record<string, unknown> = enrollBody) => invoke("/sequences/:id/enroll", body, { id: "seq-1" });

  it("queues step 0 with the tenant and keeps the consent in the log", async () => {
    sequenceFindUnique.mockResolvedValue({
      id: "seq-1", enabled: true, steps: [{ order: 0, channel: "EMAIL", template: "Hi", delayHours: 2 }],
      company: { tenantId: "tenant-1", status: "ACTIVE" },
    });
    expect((await enroll()).res.status).toHaveBeenCalledWith(201);
    expect(queueAdd.mock.calls).toEqual([[
      "process-step", { tenantId: "tenant-1", enrollmentId: "enr-1", step: 0 }, expect.objectContaining({ delay: 7_200_000 }),
    ]]);
    expect(activityLogCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ action: "outreach.enroll", actor: "user-1", details: expect.objectContaining({ consentBasis: enrollBody.consentBasis }) }),
    });
  });

  it.each([[undefined], [""], ["  a "], ["x".repeat(501)]])("consent basis %j is refused before anything is read", async (consentBasis) => {
    expect((await enroll({ contactId: "contact-1", consentBasis })).error?.name).toBe("ZodError");
    expect(sequenceFindUnique).not.toHaveBeenCalled();
  });

  const seq = { id: "seq-1", enabled: true, steps: sequenceBody.steps, company: { tenantId: "tenant-1", status: "ACTIVE" } };
  it.each([
    ["company paused", { ...seq, company: { ...seq.company, status: "PAUSED" } }, 409, "SEQUENCE_INACTIVE"],
    ["sequence off", { ...seq, enabled: false }, 409, "SEQUENCE_INACTIVE"],
    ["no email step", { ...seq, steps: [{ order: 0, channel: "LINKEDIN", template: "Hi", delayHours: 0 }] }, 422, "SEQUENCE_NOT_SENDABLE"],
    ["unreadable steps", { ...seq, steps: {} }, 422, "SEQUENCE_NOT_SENDABLE"],
  ])("%s: refused, nothing written or queued", async (_name, sequence, statusCode, code) => {
    sequenceFindUnique.mockResolvedValue(sequence);
    expect((await enroll()).error).toMatchObject({ statusCode, code });
    expect(enrollmentCreate).not.toHaveBeenCalled();
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it("a contact without an address is refused", async () => {
    contactFindFirst.mockResolvedValue({ id: "contact-1", email: " " });
    expect((await enroll()).error).toMatchObject({ statusCode: 422, code: "CONTACT_WITHOUT_EMAIL" });
  });

  it("unsubscribed from another sequence counts as opted out", async () => {
    enrollmentFindFirst.mockResolvedValue({ id: "older" });
    expect((await enroll()).error).toMatchObject({ statusCode: 409, code: "RECIPIENT_SUPPRESSED" });
    expect((enrollmentFindFirst.mock.calls[0]![0] as { where: object }).where).toMatchObject({
      AND: [
        { OR: [{ status: "UNSUBSCRIBED" }, { unsubscribedAt: { not: null } }] },
        { contact: { company: { tenantId: "tenant-1" } }, OR: [{ contact: { email: { equals: "lead@example.test", mode: "insensitive" } } }, { id: { in: [] } }] },
      ],
    });
  });

  it("the queue does not answer: told after ten seconds", async () => {
    vi.useFakeTimers();
    try {
      queueAdd.mockReturnValue(new Promise(() => undefined));
      const call = enroll();
      await vi.advanceTimersByTimeAsync(10_000);
      expect((await call).error).toMatchObject({ code: "OUTREACH_QUEUE_UNAVAILABLE" });
    } finally { vi.useRealTimers(); }
  });

  it("the queue reports an error but the job has run: the enrollment stands", async () => {
    queueAdd.mockRejectedValue(new Error("redis"));
    enrollmentDeleteMany.mockResolvedValue({ count: 0 });
    expect((await enroll()).res.status).toHaveBeenCalledWith(201);
  });

  it("enrolled twice: 409, and no second job", async () => {
    enrollmentCreate.mockRejectedValue(Object.assign(new Error("unique"), { code: "P2002" }));
    expect((await enroll()).error).toMatchObject({ statusCode: 409, code: "ALREADY_ENROLLED" });
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it("the queue is down: the enrollment is taken back and the caller is told", async () => {
    queueAdd.mockRejectedValue(new Error("redis"));
    expect((await enroll()).error).toMatchObject({ statusCode: 503, code: "OUTREACH_QUEUE_UNAVAILABLE" });
    expect(enrollmentDeleteMany).toHaveBeenCalledWith({ where: activeRow({ currentStep: 0 }) });
    expect(activityLogCreate).toHaveBeenLastCalledWith({ data: expect.objectContaining({ action: "outreach.enroll_undone" }) });
  });
});

describe("outreach worker: what is asked before a mail", () => {
  beforeEach(() => enableAll());
  const run = (step?: number) => processSequenceStep({ data: { enrollmentId: "enr-1", tenantId: "tenant-1", ...(step === undefined ? {} : { step }) } } as never);
  const row = (over: { currentStep?: number; contact?: object; sequence?: object; company?: object }) => {
    const base = activeEnrollment();
    enrollmentFindUnique.mockResolvedValue({
      ...base, currentStep: over.currentStep ?? 0, contact: { ...base.contact, ...over.contact },
      sequence: { ...base.sequence, ...over.sequence, company: { ...base.sequence.company, ...over.company } },
    });
  };
  const queued = (step: number, delay: number) =>
    expect(queueAdd.mock.calls).toEqual([["process-step", expect.objectContaining({ step }), expect.objectContaining({ delay })]]);
  const pausedFor = (reason: string) => {
    expect(sendEmail).not.toHaveBeenCalled();
    expect(enrollmentUpdateMany).toHaveBeenCalledWith({ where: activeRow(), data: { status: "PAUSED" } });
    expect(activityLogCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ tenantId: "tenant-1", action: "outreach.paused", details: expect.objectContaining({ reason }) }),
    });
  };

  it.each([[null], [{ details: null }], [{ details: { consentBasis: " " } }]])("enrollment record %j: no consent, paused", async (log) => {
    activityLogFindFirst.mockResolvedValue(log);
    await run();
    pausedFor("consent_not_recorded");
  });
  it("steps that cannot be read: paused", async () => { row({ sequence: { steps: [{}] } }); await run(); pausedFor("steps_unreadable"); });
  it("an archived company: paused", async () => { row({ company: { status: "ARCHIVED" } }); await run(); pausedFor("company_not_active"); });
  it("the contact has another address now: paused", async () => { row({ contact: { email: "b@example.test" } }); await run(); pausedFor("address_changed"); });
  it("the contact lost its address: paused", async () => { row({ contact: { email: null } }); await run(); pausedFor("contact_without_email"); });

  it.each([[{ company: { status: "PAUSED" } }], [{ sequence: { enabled: false } }]])("%j: the same step is asked again in an hour", async (over) => {
    row(over);
    await run();
    expect(sendEmail).not.toHaveBeenCalled();
    expect(enrollmentUpdateMany).not.toHaveBeenCalled();
    queued(0, 3_600_000);
  });

  it("the daily number is used up: held until after midnight UTC", async () => {
    vi.useFakeTimers({ now: new Date("2026-05-05T22:00:00Z"), toFake: ["Date"] });
    try {
      claimEmailQuota.mockResolvedValue({ ok: false, sent: 200, limit: 200 });
      await run();
    } finally { vi.useRealTimers(); }
    expect(sendEmail).not.toHaveBeenCalled();
    expect(enrollmentUpdateMany).not.toHaveBeenCalled();
    queued(0, 7_260_000);
  });

  it("no opt-out link can be made: held, nothing claimed or counted; and nobody is enrolled", async () => {
    vi.mocked(env).API_PUBLIC_URL = "http://plain.example.test";
    try {
      await run();
      expect((await invoke("/sequences/:id/enroll", enrollBody, { id: "seq-1" })).error).toMatchObject({ code: "LEGAL_CONFIG_MISSING" });
    } finally { vi.mocked(env).API_PUBLIC_URL = "https://api.example.test"; }
    expect(sendEmail).not.toHaveBeenCalled();
    expect(claimEmailQuota).not.toHaveBeenCalled();
    expect(enrollmentUpdateMany).not.toHaveBeenCalled();
    expect(enrollmentCreate).not.toHaveBeenCalled();
    queued(0, 3_600_000);
  });

  it("someone else moved the step meanwhile (opt-out, second worker): not sent", async () => {
    enrollmentUpdateMany.mockResolvedValue({ count: 0 });
    await run();
    expect(sendEmail).not.toHaveBeenCalled();
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it.each([["throws", () => Promise.reject(new Error("timeout"))], ["only logged it", () => Promise.resolve({ messageId: "dev_1" })]])(
    "the adapter %s: paused, never called again, not counted as sent",
    async (_name, answer) => {
      sendEmail.mockImplementation(answer);
      await run();
      expect(sendEmail).toHaveBeenCalledOnce();
      expect(enrollmentUpdateMany).toHaveBeenLastCalledWith({ where: activeRow(), data: { status: "PAUSED" } });
      expect(activityLogCreate.mock.calls.map(([c]) => (c as { data: { action: string } }).data.action)).toEqual(["outreach.paused"]);
      expect(queueAdd).not.toHaveBeenCalled();
    },
  );

  const twoSteps = [{ order: 0, channel: "EMAIL", template: "One", delayHours: 0 }, { order: 1, channel: "EMAIL", template: "Two", delayHours: 3 }];
  it("the job came again after the send was recorded: only the next step is queued", async () => {
    row({ currentStep: 1, sequence: { steps: twoSteps } });
    await run(0);
    expect(sendEmail).not.toHaveBeenCalled();
    queued(1, 10_800_000);
  });
  it("the job came again while another one is sending: tried again later, nothing is paused", async () => {
    row({ currentStep: 1, sequence: { steps: twoSteps } });
    enrollmentFindUnique.mockResolvedValue({ ...(await enrollmentFindUnique()), lastSentAt: new Date() });
    activityLogFindFirst.mockResolvedValue(null);
    await expect(run(0)).rejects.toThrow("being sent");
    expect(enrollmentUpdateMany).not.toHaveBeenCalled();
    // the question is about this very step
    expect(activityLogFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ tenantId: "tenant-1", resourceId: "enr-1", details: { path: ["step"], equals: 0 } }),
    }));
  });
  it("the job came again and no send is recorded: paused for a person", async () => {
    row({ currentStep: 1, sequence: { steps: twoSteps } });
    activityLogFindFirst.mockResolvedValue(null);
    await run(0);
    pausedFor("delivery_uncertain");
  });
  it("a job for a step that is not due does nothing", async () => {
    await run(1);
    expect(sendEmail).not.toHaveBeenCalled();
    expect(enrollmentUpdateMany).not.toHaveBeenCalled();
  });

  it("a LinkedIn step is logged as skipped, not sent, and the next one is queued", async () => {
    row({ sequence: { steps: [{ order: 0, channel: "LINKEDIN", template: "x", delayHours: 0 }, twoSteps[1]] } });
    await run(0);
    expect(sendEmail).not.toHaveBeenCalled();
    expect(claimEmailQuota).not.toHaveBeenCalled();
    expect(activityLogCreate.mock.calls).toEqual([[{ data: expect.objectContaining({ action: "outreach.step_skipped" }) }]]);
    queued(1, 10_800_000);
  });

  it("a name cannot bring HTML into the mail", async () => {
    activityLogFindFirst.mockResolvedValue({
      details: { consentBasis: "asked", contactEmail: "lead@example.test", contactName: '<a href="x">y</a>' },
    });
    await run();
    expect((sendEmail.mock.calls[0]![0] as { body: string }).body).toMatch(/^Hi &lt;a href=&quot;x&quot;&gt;y&lt;\/a&gt;<hr>/);
  });
});
