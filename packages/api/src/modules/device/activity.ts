import { bounded } from "./bounded";
import { relayHostEnd } from "../relay/bus";
import { z } from "zod";
import { prisma } from "../../lib/db";
import { createRedisRegistryStore, type RegistryRedis } from "../relay/registry-store";
import type { AuthPayload } from "../../middleware/auth";

const ttl = 30_000;
const key = (userId: string) => "notifications:foreground:" + userId;
export const interaction = z.object({
  sessionId: z.string().regex(/^sess_[a-f0-9-]{36}$/),
  foreground: z.boolean(),
  interactedAt: z.number().int().positive(),
}).strict();
const proof = interaction.extend({
  tenantId: z.string().min(1), pushSessionId: z.string().min(1), receivedAt: z.number().int(),
});

function fresh(p: z.infer<typeof proof>) {
  const now = Date.now();
  return p.interactedAt <= p.receivedAt && p.receivedAt <= now && now - p.interactedAt < ttl;
}

// A registry entry alone never counts. Require a recent explicit interaction
// and revalidate both the companion and its login before suppressing delivery.
async function verified(userId: string, p: z.infer<typeof proof>) {
  if (!fresh(p)) return false;
  const { redis } = await import("../../lib/redis");
  const row = await createRedisRegistryStore(redis as unknown as RegistryRedis).load(p.tenantId, p.sessionId);
  if (!row || row.userId !== userId || row.surface !== "desktop" || row.status !== "active" ||
      !(Date.parse(row.createdAt) <= p.interactedAt)) return false;
  const login = await prisma.pushSession.findFirst({
    where: { id: p.pushSessionId, userId, tenantId: p.tenantId }, select: { expiresAt: true },
  });
  if (await redis.get(relayHostEnd(p.tenantId, p.sessionId))) return false;
  return !!login && login.expiresAt.getTime() > Date.now() && fresh(p);
}

async function record(actor: AuthPayload, event: z.infer<typeof interaction>) {
  if (!actor.pushSessionId || process.env.DESKTOP_NOTIFICATION_ACTIVITY !== "true") return false;
  const p = { ...event, tenantId: actor.tenantId, pushSessionId: actor.pushSessionId, receivedAt: Date.now() };
  if (p.receivedAt - p.interactedAt > 5000 || !await verified(actor.userId, p)) return false;
  const { redis } = await import("../../lib/redis");
  // Keep a short negative marker so a delayed event cannot undo blur.
  if (!fresh(p)) return false;
  const saved = await redis.eval(`
    local now = redis.call('TIME')
    local age = now[1] * 1000 + math.floor(now[2] / 1000) - tonumber(ARGV[4])
    if age > 500 or age < -500 then return 0 end
    local old = redis.call('GET', KEYS[1])
    if old then
      local prev = cjson.decode(old)
      local t = tonumber(ARGV[1])
      if prev.interactedAt > t or (prev.interactedAt == t and not prev.foreground) then return 0 end
    end
    redis.call('SET', KEYS[1], ARGV[2], 'PX', ARGV[3])
    return 1`, 1, key(actor.userId), p.interactedAt, JSON.stringify(p), ttl, p.receivedAt);
  return saved === 1;
}

export function recordInteraction(actor: AuthPayload, event: z.infer<typeof interaction>) {
  return bounded(record(actor, event), false);
}

export function desktopActive(userId: string) {
  return bounded(check(userId), false);
}

async function check(userId: string) {
  if (process.env.DESKTOP_NOTIFICATION_ACTIVITY !== "true") return false;
  try {
    const { redis } = await import("../../lib/redis");
    const raw = await redis.get(key(userId));
    if (!raw) return false;
    const p = proof.parse(JSON.parse(raw));
    return p.foreground && await verified(userId, p) && raw === await redis.get(key(userId)) && fresh(p);
  } catch {
    return false;
  }
}
