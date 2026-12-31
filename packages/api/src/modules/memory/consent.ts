import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { lockMember } from "./access";
import { env } from "../../config/env";
import { tenantTx } from "../../lib/db";
import { currentTenantId } from "../../lib/tenant-context";
import { AppError } from "../../middleware/error";

const normalVersion = "memory-consent.v1";
const editVersion = "memory-replacement.v1";
const companyId = z.string().trim().min(1).max(200);
const input = z.union([
  z.strictObject({ companyId, action: z.literal("PREVIEW") }),
  z.strictObject({
    companyId, action: z.enum(["APPROVE", "REJECT"]), confirmed: z.literal(true),
    version: z.enum([normalVersion, editVersion]), expiresAtMs: z.number().int().positive().safe(),
    review: z.string().regex(/^[a-f0-9]{64}$/),
  }),
]);
const windowMs = 5 * 60_000;

type Actor = { userId: string; tenantId: string };
const discovery = z.strictObject({ companyId, cursor: z.string().min(1).max(200).optional() });

function requireConsent(actor: Actor) {
  if (process.env.MEMORY_CONSENT !== "true" || !actor.tenantId || !actor.userId ||
      currentTenantId() !== actor.tenantId) throw new AppError(404, "Review unavailable");
}

// Discovery discloses only ordinary candidate IDs. Each page must still
// satisfy the same live membership and tenant role as a fresh PREVIEW.
export async function pendingCandidates(actor: Actor, query: unknown) {
  requireConsent(actor);
  const { companyId, cursor } = discovery.parse(query);
  const { tenantId, userId } = actor;
  return tenantTx(async tx => {
    await lockMember(tx, actor, companyId);
    const reviewer = await tx.user.findFirst({
      where: { id: userId, tenantId, role: { in: ["ADMIN", "OWNER"] } }, select: { id: true },
    });
    if (!reviewer) throw new AppError(404, "Review unavailable");
    const rows = await tx.memoryItem.findMany({
      where: {
        companyId, company: { tenantId }, status: "CANDIDATE",
        editParentId: null, editParentAt: null, editProposerId: null,
        ...(cursor && { id: { gt: cursor } }),
      },
      select: { id: true }, orderBy: { id: "asc" }, take: 51,
    });
    return { version: "memory-candidates.v1", items: rows.slice(0, 50), nextCursor: rows.length > 50 ? rows[49].id : null };
  });
}

// Explicit admin review of a candidate for passive prompt use. No inference,
// client-supplied actor, automatic promotion or memory content in the audit.
export async function memoryConsent(actor: Actor, id: string, body: unknown) {
  const { tenantId, userId } = actor;
  requireConsent(actor);
  const request = input.parse(body);
  const scope = { id, companyId: request.companyId, company: { tenantId } };
  return tenantTx(async tx => {
    const [locked] = await tx.$queryRaw<Array<{ stamp: Date }>>`
      WITH candidate AS MATERIALIZED (
        SELECT m.id FROM memory_items m JOIN companies c ON c.id = m.company_id
          JOIN users u ON u.tenant_id = c.tenant_id
          JOIN company_members cm ON cm.company_id = c.id AND cm.tenant_id = c.tenant_id
            AND cm.user_id = u.id AND cm.role IN ('MEMBER','OWNER')
        WHERE m.id = ${id} AND m.company_id = ${request.companyId} AND c.tenant_id = ${tenantId}
          AND u.id = ${userId} AND u.role IN ('ADMIN','OWNER')
          AND m.status = 'CANDIDATE'
        FOR UPDATE OF m FOR SHARE OF c, u, cm
      )
      SELECT clock_timestamp() AS stamp FROM candidate`;
    if (!locked) throw new AppError(404, "Candidate unavailable");
    const { editParentId, editParentAt, editProposerId, ...item } = await tx.memoryItem.findFirstOrThrow({
      where: { ...scope, status: "CANDIDATE" },
      select: { id: true, companyId: true, type: true, content: true, confidence: true, updatedAt: true,
        editParentId: true, editParentAt: true, editProposerId: true },
    });
    const version = editParentId === null ? normalVersion : editVersion;
    if (request.action !== "PREVIEW" && request.version !== version) throw new AppError(409, "Review changed");
    if (editParentId !== null) {
      if (process.env.MEMORY_SAVED_EDIT !== "true" || !editParentAt || editProposerId !== userId ||
          !await tx.companyMember.findFirst({
            where: { tenantId, companyId: item.companyId, userId, role: "OWNER" }, select: { id: true },
          })) throw new AppError(404, "Candidate unavailable");
    }
    const replacement = editParentId === null ? undefined : { id: editParentId, updatedAt: editParentAt };
    const now = locked.stamp.getTime();
    const expiresAtMs = request.action === "PREVIEW" ? now + windowMs : request.expiresAtMs;
    if (!Number.isSafeInteger(now) || expiresAtMs <= now || expiresAtMs > now + windowMs) {
      throw new AppError(409, "Review expired");
    }
    // A dedicated domain, distinct from JWT input. Bind the exact material
    // used in the passive context plus its version and authenticated reviewer.
    const mac = createHmac("sha256", env.JWT_SECRET).update(JSON.stringify([
      version, tenantId, userId, item.companyId, item.id, item.type, item.content,
      item.confidence, item.updatedAt.getTime(), expiresAtMs, ...(replacement ? [replacement] : []),
    ])).digest();
    if (request.action === "PREVIEW") {
      // The same locked DB sample fixes the MAC-bound expiry. Never accept
      // a client clock or change the existing v1 decision format.
      return { version, serverNowMs: now, expiresAtMs, review: mac.toString("hex"), item, ...(replacement && { replaces: replacement }) };
    }
    if (!timingSafeEqual(mac, Buffer.from(request.review, "hex"))) throw new AppError(409, "Review changed");
    const approved = request.action === "APPROVE";
    if (approved) {
      // Rule 4: a counter, source string or duplicate candidate is not proof.
      // Require the actual tool result in a completed step and run here and
      // in another company of this tenant. Never return sibling data.
      // Skip busy proof rows to avoid reciprocal locks between sibling reviews.
      for (const local of [true, false]) {
        const [proof] = await tx.$queryRaw<Array<{ valid: boolean }>>`
          SELECT TRUE AS valid FROM companies c
          JOIN pipelines p ON p.company_id = c.id
          JOIN runs r ON r.pipeline_id = p.id
          JOIN run_steps s ON s.run_id = r.id
          JOIN tool_calls t ON t.run_step_id = s.id
          JOIN memory_items m ON m.company_id = c.id
          WHERE c.tenant_id = ${tenantId} AND (c.id = ${item.companyId}) = ${local}
            AND (NOT ${local} OR m.id = ${id})
            AND m.type::text = ${item.type} AND m.content = ${item.content}
            AND m.status IN ('CANDIDATE', 'APPROVED')
            AND r.status = 'COMPLETED' AND s.status = 'COMPLETED' AND t.status = 'COMPLETED'
            AND r.error IS NULL AND s.error IS NULL AND t.error IS NULL
            AND t.tool_name = 'recall_memory' AND t.input->>'companyId' = c.id
            AND t.output->'results' @> jsonb_build_array(jsonb_build_object(
              'id', m.id, 'type', m.type::text, 'content', m.content))
          LIMIT 1 FOR SHARE OF c, p, r, s, t, m SKIP LOCKED`;
        if (!proof) throw new AppError(409, "Successful use required", undefined, "MEMORY_USE_REQUIRED");
      }
    }
    if (approved && editParentId !== null && editParentAt) {
      const retired = await tx.memoryItem.updateMany({
        where: { id: editParentId, companyId: item.companyId, status: "APPROVED", updatedAt: editParentAt, type: item.type },
        data: { status: "DEPRECATED" },
      });
      if (retired.count !== 1) throw new AppError(409, "Saved version changed");
    }
    const [clock] = await tx.$queryRaw<Array<{ stamp: Date }>>`SELECT clock_timestamp() AS stamp`;
    if (!(clock?.stamp.getTime() < expiresAtMs)) throw new AppError(409, "Review expired");
    const status = approved ? "APPROVED" as const : "DEPRECATED" as const;
    const claim = await tx.memoryItem.updateMany({
      where: { ...scope, status: "CANDIDATE", updatedAt: item.updatedAt },
      data: { status, promotedAt: approved ? clock.stamp : null },
    });
    if (claim.count !== 1) throw new AppError(409, "Review changed");
    await tx.activityLog.create({ data: {
      tenantId, actor: userId, resource: "memory", resourceId: id,
      action: approved ? "memory.approved" : "memory.rejected",
      details: { companyId: item.companyId, type: item.type, version, ...(replacement && { replaces: replacement.id }) },
    } });
    return { version, id, status };
  });
}
