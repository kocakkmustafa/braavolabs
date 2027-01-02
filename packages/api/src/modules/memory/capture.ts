import { createHash, createHmac, randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { storeEpisodicMemory, storeProceduralMemory, storeSemanticMemory } from "@ai-company-os/memory";
import { z } from "zod";
import { env } from "../../config/env";
import { tenantTx } from "../../lib/db";
import { currentTenantId, currentTenantContext, runWithTenant } from "../../lib/tenant-context";
import { AppError } from "../../middleware/error";
import { lockMembership } from "./access";
import { embedInBackground } from "./embed-background";

const version = "memory-capture.v1";
const identifier = z.string().trim().min(1).max(200);
const kind = z.enum(["EPISODIC", "SEMANTIC", "PROCEDURAL"]);
const origin = z.enum(["manual", "store_memory", "generate_brand_voice", "generate_icp", "handoff"]);
const decimal = z.string().trim().regex(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/);
const draft = z.strictObject({
  content: z.string().refine(text => !!text.trim() && !text.includes("\0")),
  metadata: z.record(z.string(), z.unknown()).optional(),
  source: z.string().optional(),
  confidence: z.union([z.number(), decimal.transform(Number)]).pipe(z.number().min(0).max(1)).default(0.5),
});
const scope = z.strictObject({
  companyId: identifier, type: kind, origin, runId: identifier.optional(),
});
const decision = scope.extend({ version: z.literal(version) });
const change = decision.extend({ confirmed: z.literal(true), revision: z.string().uuid().nullable() });
const request = z.discriminatedUnion("action", [
  decision.extend({ action: z.literal("STATUS") }),
  change.extend({ action: z.literal("ACCEPT"), candidate: draft.optional() }),
  change.extend({ action: z.enum(["REJECT", "REVOKE"]) }),
]);
const manual = draft.extend({ companyId: identifier, type: kind, captureRevision: z.string().uuid().optional() });
type Actor = { tenantId: string; userId: string };
type Tx = Prisma.TransactionClient;
type Scope = z.infer<typeof scope>;
type Draft = z.infer<typeof draft>;
type Automated = Scope & { runId: string; origin: Exclude<Scope["origin"], "manual"> };

const receipt = z.strictObject({
  revision: z.string().uuid(),
  state: z.enum(["ACCEPT", "REJECT", "REVOKE", "USED"]),
  membership: z.string(),
  expiresAtMs: z.number().int(),
  commitment: z.string().nullable(),
});
type Receipt = z.infer<typeof receipt>;

function deny(): never {
  throw new AppError(403, "Memory capture requires current consent");
}

function key(tenantId: string, s: Scope, userId?: string) {
  return createHash("sha256").update(JSON.stringify([
    version, tenantId, s.companyId, s.origin, s.type, s.runId ?? null, s.origin === "manual" ? userId : null,
  ])).digest("hex");
}

// Never retain the proposed text, source or metadata in a grant or audit.
function bindDraft(resourceId: string, data: Draft) {
  return createHmac("sha256", env.JWT_SECRET).update(JSON.stringify([
    version, resourceId, data.content, data.metadata ?? {}, data.source ?? null, data.confidence,
  ])).digest("hex");
}

async function authority(tx: Tx, actor: Actor, s: Scope, writing = false) {
  const { tenantId, userId } = actor;
  if (!tenantId || currentTenantId() !== tenantId || !userId) deny();
  const mode = !writing || s.origin === "manual" ? "decision" : s.origin === "handoff" ? "handoff" : "tool";
  const member = await lockMembership(tx, actor, s.companyId, s.runId, mode, s.origin);
  if (member.role !== "OWNER" || !["OWNER", "ADMIN"].includes(member.tenantRole)) deny();
  if (s.origin === "manual") {
    if (s.runId !== undefined) deny();
  } else {
    if (!s.runId || (s.origin === "handoff" && s.type !== "EPISODIC") ||
      (s.origin.startsWith("generate_") && s.type !== "SEMANTIC")) deny();
  }
  return { membership: member.membershipId, now: member.now.getTime() };
}

async function latest(tx: Tx, tenantId: string, resourceId: string) {
  const row = await tx.activityLog.findFirst({
    where: { tenantId, resourceId, resource: version, action: "memory.capture" },
    orderBy: { createdAt: "desc" },
    select: { actor: true, createdAt: true, details: true },
  });
  return row && { ...row, details: receipt.parse(row.details) };
}

// Append-only compare-and-swap. All successors of one revision compete for
// the SAME primary key. A revocation and a write can never both win.
async function append(tx: Tx, actor: Actor, resourceId: string, prior: Awaited<ReturnType<typeof latest>>,
  now: number, fields: Omit<Receipt, "revision">) {
  const id = createHash("sha256").update(JSON.stringify([version, resourceId, prior?.details.revision ?? null])).digest("hex");
  const details = { ...fields, revision: randomUUID() };
  const result = await tx.activityLog.createMany({
    data: [{
      id, tenantId: actor.tenantId, resourceId, actor: actor.userId, action: "memory.capture",
      resource: version, details, createdAt: new Date(Math.max(now, (prior?.createdAt.getTime() ?? 0) + 1)),
    }],
    skipDuplicates: true,
  });
  if (result.count !== 1) throw new AppError(409, "Capture decision changed");
  return details;
}

export async function decideCapture(actor: Actor, body: unknown) {
  const input = request.parse(body);
  const resourceId = key(actor.tenantId, input, actor.userId);
  return tenantTx(async tx => {
    const { membership, now } = await authority(tx, actor, input);
    const prior = await latest(tx, actor.tenantId, resourceId);
    let current = prior?.details;
    if (input.action !== "STATUS") {
      if (input.revision !== (current?.revision ?? null)) throw new AppError(409, "Capture decision changed");
      if (input.action === "REVOKE" && current?.state !== "ACCEPT") throw new AppError(409, "No active consent");
      const accept = input.action === "ACCEPT";
      const candidate = input.action === "ACCEPT" ? input.candidate : undefined;
      if (accept && (input.origin === "manual") !== !!candidate) throw new AppError(400, "Invalid capture scope");
      current = await append(tx, actor, resourceId, prior, now, {
        state: input.action, membership, expiresAtMs: accept ? now + 300_000 : 0,
        commitment: candidate ? bindDraft(resourceId, candidate) : null,
      });
    }
    return {
      version, revision: current?.revision ?? null, expiresAtMs: current?.expiresAtMs ?? 0,
      state: current?.state === "ACCEPT" && (current.expiresAtMs <= now || current.membership !== membership) ? "EXPIRED" : current?.state ?? "NONE",
    };
  });
}

async function capture(tenantId: string, s: Scope, data: Draft, manualRequest?: { userId: string; revision: string | undefined }) {
  if (!tenantId || currentTenantId() !== tenantId) deny();
  const resourceId = key(tenantId, s, manualRequest?.userId);
  const { memoryId, userId } = await tenantTx(async tx => {
    // Preserve the opaque 404 for absent or revoked members, including
    // legacy clients. Never look up a grant for an unauthorized company.
    const manualAuthority = manualRequest
      ? await authority(tx, { tenantId, userId: manualRequest.userId }, s, true)
      : undefined;
    if (manualRequest && !manualRequest.revision) throw new AppError(400, "Capture revision required");
    const prior = await latest(tx, tenantId, resourceId);
    if (prior?.details.state !== "ACCEPT") deny();
    const actor = { tenantId, userId: prior.actor };
    const { membership, now } = manualAuthority ?? await authority(tx, actor, s, true);
    if (membership !== prior.details.membership || prior.details.expiresAtMs <= now) deny();
    if (manualRequest && (prior.actor !== manualRequest.userId || prior.details.revision !== manualRequest.revision ||
      prior.details.commitment !== bindDraft(resourceId, data))) deny();
    await append(tx, actor, resourceId, prior, now, { state: "USED", membership, expiresAtMs: 0, commitment: null });
    const store = { EPISODIC: storeEpisodicMemory, SEMANTIC: storeSemanticMemory, PROCEDURAL: storeProceduralMemory }[s.type];
    const id = await store({ ...data, tenantId, companyId: s.companyId, type: s.type }, tx);
    await tx.activityLog.create({ data: {
      tenantId, actor: actor.userId, resource: "memory", resourceId: id, action: "memory.create",
      details: { type: s.type, origin: s.origin, revision: prior.details.revision },
    } });
    return { memoryId: id, userId: actor.userId };
  });
  embedInBackground(tenantId, memoryId, { userId, companyId: s.companyId });
  return { memoryId, type: s.type, status: "CANDIDATE" };
}

export function manualCapture(actor: Actor, body: unknown) {
  const { companyId, type, captureRevision, ...data } = manual.parse(body);
  return capture(actor.tenantId, { companyId, type, origin: "manual" }, data,
    { userId: actor.userId, revision: captureRevision });
}

export function automatedCapture(tenantId: string, target: Automated, content: z.input<typeof draft>) {
  const s = scope.parse(target);
  if (s.origin === "manual" || !s.runId) deny();
  // Pipeline workers have an explicit system marker, not an HTTP tenant.
  // Their executor supplies the run's DB tenant, never a model-provided ID.
  // The locked run and pipeline must independently match it before consumption.
  const context = currentTenantContext();
  if (context?.kind === "system" && context.reason === "worker:pipeline-runs") {
    return runWithTenant(tenantId, () => capture(tenantId, s, draft.parse(content)));
  }
  return capture(tenantId, s, draft.parse(content));
}
