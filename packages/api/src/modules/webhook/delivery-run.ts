/**
 * OTO-09 w — the run a webhook delivery starts, exactly once.
 *
 * A delivery with an identity of its own (the provider's event, a mail's Message-ID) gets run ids derived
 * from that identity. Whatever was lost on the way (the reply of the insert, the closing update, the Redis
 * marker), the next copy finds the run of the first one. PENDING says both "queued" and "just being queued
 * by another copy", so that copy touches nothing and is told to come again; it starts a new run only when the
 * earlier try is closed as failed to start. A PENDING run nobody queued is the sweeper's to start.
 */
import crypto from "crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../../lib/db";

/** Uuid-shaped, like the random ids of the other deliveries. */
export function webhookRunId(identity: readonly string[], attempt: number): string {
  const h = crypto.createHash("sha256").update(JSON.stringify([...identity, attempt])).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Tries of one delivery on one pipeline whose start failed before we stop making new runs. */
const MAX_TRIES = 50;

export type RunSlot =
  | { state: "free"; id: string }
  /** Another copy created it; whether it is queued cannot be told from here. */
  | { state: "pending"; id: string }
  | { state: "started"; id: string };

/** The run this delivery may create now, or the one that stands in its place. */
export async function runSlot(identity: readonly string[], tenantId: string): Promise<RunSlot> {
  let id = "";
  for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
    id = webhookRunId(identity, attempt);
    const run = await prisma.run.findFirst({ where: { id, tenantId }, select: { status: true, error: true } });
    if (!run) return { state: "free", id };
    if (run.status === "PENDING") return { state: "pending", id };
    if (run.status !== "FAILED" || run.error !== "enqueue_failed") return { state: "started", id };
  }
  return { state: "started", id };
}

export const isUniqueViolation = (err: unknown): boolean =>
  err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";
