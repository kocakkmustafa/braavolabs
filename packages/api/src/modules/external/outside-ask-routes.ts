/**
 * OTO-02: the ways in for an outside flow that asks for an approval, and for the person who gives it the credential.
 * What an ask is and what a yes needs: outside-ask.ts. Both answer nothing while OUTSIDE_APPROVAL_ASKS is off.
 */
import crypto from "node:crypto";
import { Router, raw, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { memberCompany } from "../../lib/company-scope";
import { prisma, tenantTx } from "../../lib/db";
import { redis } from "../../lib/redis";
import { runWithTenant } from "../../lib/tenant-context";
import { authMiddleware } from "../../middleware/auth";
import { AppError } from "../../middleware/error";
import { requirePermission } from "../../middleware/require-permission";
import { systemScope } from "../../middleware/system-scope";
import { notifyTenantUsers } from "../../services/push";
import { holdTenant } from "../telegram/ownership";
import { credentialView, revokeStored, storeCredential } from "../webhook/credential-store";
import { isUniqueViolation } from "../webhook/delivery-run";
import { MAX_SECONDS, MIN_SECONDS, answer, ask, flowSecret, flowSlot, outsideAsksEnabled, withdraw, type AskState, type Flow } from "./outside-ask";
import { MAX_TEXT } from "./outside-ask-text";

const WINDOW_MS = 5 * 60 * 1000;
/** Before the signature is checked. High, because the customers of one automation service can share its address. */
export const PER_ADDRESS = 600;
const PER_CONNECTION = 60;
const NO_CREDENTIAL = crypto.randomBytes(32).toString("hex");

const request = z.string().regex(/^[\x20-\x7E]{1,200}$/);
const bodySchema = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("ask"), request, text: z.string().min(1).max(MAX_TEXT).refine((t) => !/\p{Surrogate}/u.test(t)),
    expiresInSeconds: z.number().int().min(MIN_SECONDS).max(MAX_SECONDS).optional() }),
  z.strictObject({ op: z.literal("answer"), request }),
  z.strictObject({ op: z.literal("withdraw"), request }),
]);

/** Counts a call in this minute. A Redis that is down or slow lets it pass: the signature and the limits in the database hold. */
async function overLimit(bucket: string, limit: number): Promise<boolean> {
  const key = `rl:outside-ask:${bucket}`;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<number>((resolve) => { timer = setTimeout(() => resolve(0), 2_000); });
  const count = redis.incr(key).then(async (n) => { if (n === 1) await redis.expire(key, 60); return n; });
  try { return await Promise.race([count, late]) > limit; } catch { return false; } finally { clearTimeout(timer); }
}

const mac = (secret: string, timestamp: string, body: Buffer) =>
  crypto.createHmac("sha256", secret).update(`${timestamp}.`).update(body).digest("hex");
const refused = () => new AppError(401, "Invalid webhook signature");

/** Whom a request comes from. Every way to fail is the same 401, and each costs one HMAC. */
async function verify(req: Request<{ companySlug: string }>): Promise<{ flow: Flow; secret: string }> {
  const [source, signature, timestamp] = ["x-webhook-source", "x-webhook-signature", "x-webhook-timestamp"].map((h) => req.headers[h]);
  if (typeof source !== "string" || typeof signature !== "string" || typeof timestamp !== "string" ||
      !/^\d{13}$/.test(timestamp) || Math.abs(Date.now() - Number(timestamp)) > WINDOW_MS) throw refused();
  const connectionId = /^flow:([A-Za-z0-9_-]{1,64})$/.exec(source)?.[1];
  const slug = req.params.companySlug;
  // The id of a connection is unique over all tenants; it only says where to look, the signature says whether it is true.
  const conn = connectionId ? await prisma.externalConnection.findUnique({
    where: { id: connectionId }, select: { id: true, tenantId: true, companyId: true, enabled: true },
  }) : null;
  const company = conn?.enabled ? await prisma.company.findFirst({
    where: { slug, tenantId: conn.tenantId, status: "ACTIVE", ...(conn.companyId ? { id: conn.companyId } : {}) },
    select: { id: true, tenantId: true, config: true },
  }) : null;
  const secret = conn && company ? flowSecret((await credentialView(company)).company.config, conn.id) : undefined;
  const expected = Buffer.from(mac(secret ?? NO_CREDENTIAL, timestamp, Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)));
  const given = Buffer.from(signature);
  const same = given.length === expected.length && crypto.timingSafeEqual(given, expected);
  if (!same || !secret || !conn || !company) throw refused();
  return { flow: { tenantId: conn.tenantId, companyId: company.id, connectionId: conn.id }, secret };
}

function parsed(body: unknown): z.infer<typeof bodySchema> {
  try { return bodySchema.parse(JSON.parse((body as Buffer).toString("utf8"))); } catch { throw new AppError(400, "Not one of the forms of an ask"); }
}

/** The answer, signed with the credential of the program that asked. */
function send(res: Response, status: number, state: AskState, secret: string) {
  const body = Buffer.from(JSON.stringify(state));
  const timestamp = String(Date.now());
  res.status(status).set({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store",
    "X-Webhook-Timestamp": timestamp, "X-Webhook-Signature": mac(secret, timestamp, body) }).end(body);
}

export const outsideAskRouter = Router();

// POST /hooks/outside/asks/:companySlug { op: "ask" | "answer" | "withdraw", ... }
outsideAskRouter.post(
  "/:companySlug",
  (_req: Request, _res: Response, next: NextFunction) => next(outsideAsksEnabled() ? undefined : "router"),
  systemScope("webhook:outside-ask"), raw({ type: "*/*", limit: "16kb" }),
  async (req: Request<{ companySlug: string }>, res: Response, next: NextFunction) => {
    try {
      if (await overLimit(`ip:${req.ip}`, PER_ADDRESS)) throw new AppError(429, "Too many calls");
      const { flow, secret } = await verify(req);
      if (await overLimit(`connection:${flow.connectionId}`, PER_CONNECTION)) throw new AppError(429, "Too many calls for this connection");
      const input = parsed(req.body);
      await runWithTenant(flow.tenantId, async () => {
        if (input.op === "withdraw") return send(res, 200, await withdraw(flow, input.request), secret);
        const { state, created } = input.op === "ask" ? await ask(flow, input) : await answer(flow, input.request);
        // The words of the program are not in the message on the lock screen.
        if (created) {
          void notifyTenantUsers(flow.tenantId, "approval", { title: "Approval needed", body: `An outside program asks: ${created.label}`,
            data: { kind: "approval", id: created.approvalId } }).catch(() => {});
        }
        send(res, created && input.op === "ask" ? 201 : 200, state, secret);
      });
    } catch (err) { next(err); }
  },
);

/** Mounted under /external-connections/:id/asks. */
export const outsideAskGrantRouter = Router({ mergeParams: true });
outsideAskGrantRouter.use(authMiddleware);
outsideAskGrantRouter.use((_req, _res, next) => next(outsideAsksEnabled() ? undefined : new AppError(404, "Not found")));

type Person = { tenantId: string; userId: string };
const COMPANY = { id: true, tenantId: true, name: true, slug: true, config: true, updatedAt: true } as const;

/** Takes back every credential of a connection that goes away. Call after the tenant and the connection are held; the companies it was for. */
export async function revokeFlowCredentials(tx: Prisma.TransactionClient, tenantId: string, connectionId: string, actor: string): Promise<string[]> {
  const rows = await tx.webhookCredential.findMany({
    where: { tenantId, kind: "intake_source", slot: flowSlot(connectionId), revokedAt: null },
    select: { id: true, tenantId: true, companyId: true, epoch: true }, orderBy: { companyId: "asc" },
  });
  for (const row of rows) {
    const company = await tx.company.findFirst({ where: { id: row.companyId, tenantId }, select: { id: true, tenantId: true, config: true, updatedAt: true } });
    if (!company || !await revokeStored(tx, company, row, actor)) throw new AppError(409, "Company changed concurrently, retry");
  }
  return rows.map((row) => row.companyId);
}

/** The connection, when this person may see it: it belongs to the workspace or to a company of theirs. */
async function connectionOf(req: Request) {
  const person = req.auth! as Person;
  const conn = await prisma.externalConnection.findFirst({ where: { id: (req.params as { id: string }).id, tenantId: person.tenantId }, select: { id: true, companyId: true } });
  if (!conn || (conn.companyId && !await prisma.company.findFirst({ where: { id: conn.companyId, ...memberCompany(req.auth!) }, select: { id: true } }))) {
    throw new AppError(404, "Connection not found");
  }
  return conn;
}

async function companyOf(req: Request, conn: { companyId: string | null }) {
  const { companyId } = z.object({ companyId: z.string().min(1).max(200) }).parse(req.body);
  if (conn.companyId && conn.companyId !== companyId) throw new AppError(404, "Company not found");
  const company = await prisma.company.findFirst({ where: { id: companyId, ...memberCompany(req.auth!) }, select: COMPANY });
  if (!company) throw new AppError(404, "Company not found");
  return company;
}

async function change(req: Request, connectionId: string, company: Awaited<ReturnType<typeof companyOf>>, action: "grant" | "revoke",
  write: (tx: Parameters<Parameters<typeof tenantTx>[0]>[0]) => Promise<boolean>) {
  const { tenantId, userId } = req.auth!;
  const conflict = new AppError(409, "Company changed concurrently, retry");
  try {
    await tenantTx(async (tx) => {
      await holdTenant(tx, tenantId); // before the company, as every change of a webhook credential
      // A connection that is being removed takes no credential any more, and its removal waits for this one.
      const held = await tx.$queryRaw<unknown[]>`SELECT 1 FROM external_connections WHERE id = ${connectionId} AND tenant_id = ${tenantId} FOR KEY SHARE`;
      if (held.length !== 1) throw new AppError(404, "Connection not found");
      if (!await write(tx)) throw conflict;
      await tx.activityLog.create({ data: { tenantId, actor: userId, action: `external.asks.${action}`, resource: "external_connection",
        resourceId: connectionId, details: { companyId: company.id } } });
    });
  } catch (err) { throw isUniqueViolation(err) ? conflict : err; }
}

// GET /api/v1/external-connections/:id/asks: where this connection may ask. No credential in it.
outsideAskGrantRouter.get("/", requirePermission("integration:credentials-manage"), async (req, res, next) => {
  try {
    const conn = await connectionOf(req);
    const companies = await prisma.company.findMany({
      where: { AND: [memberCompany(req.auth!), conn.companyId ? { id: conn.companyId } : {}] }, select: COMPANY, orderBy: [{ name: "asc" }, { id: "asc" }],
    });
    const rows = [];
    for (const company of companies) {
      const view = await credentialView(company);
      const entry = (view.company.config as { intakeSources?: Record<string, { grantedAt?: unknown }> } | null)?.intakeSources?.[flowSlot(conn.id)];
      const active = flowSecret(view.company.config, conn.id) !== undefined;
      rows.push({ companyId: company.id, name: company.name, path: `/hooks/outside/asks/${company.slug}`, active,
        grantedAt: active && typeof entry?.grantedAt === "string" ? entry.grantedAt : null });
    }
    res.json({ source: flowSlot(conn.id), companies: rows });
  } catch (err) { next(err); }
});

// POST /api/v1/external-connections/:id/asks { companyId }: a credential, or a new one in its place. Shown once.
outsideAskGrantRouter.post("/", requirePermission("integration:credentials-manage"), async (req, res, next) => {
  try {
    const conn = await connectionOf(req);
    const company = await companyOf(req, conn);
    const secret = crypto.randomBytes(32).toString("hex");
    await change(req, conn.id, company, "grant", (tx) => storeCredential(tx, company, "intake_source", flowSlot(conn.id), secret, req.auth!.userId));
    res.set("Cache-Control", "no-store").status(201).json({ source: flowSlot(conn.id), path: `/hooks/outside/asks/${company.slug}`, secret });
  } catch (err) { next(err); }
});

// POST /api/v1/external-connections/:id/asks/revoke { companyId }: from now on it asks nothing, reads nothing, and its open asks get no yes.
outsideAskGrantRouter.post("/revoke", requirePermission("integration:credentials-manage"), async (req, res, next) => {
  try {
    const conn = await connectionOf(req);
    const company = await companyOf(req, conn);
    const view = await credentialView(company);
    const ref = flowSecret(view.company.config, conn.id) ? view.ref("intake_source", flowSlot(conn.id)) : undefined;
    if (!ref) throw new AppError(404, "No active credential for this connection");
    await change(req, conn.id, company, "revoke", (tx) => revokeStored(tx, company, ref, req.auth!.userId));
    res.json({ revoked: true });
  } catch (err) { next(err); }
});
