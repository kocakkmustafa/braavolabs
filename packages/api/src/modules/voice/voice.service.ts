/**
 * Voice agent service.
 *
 * Provider-agnostic — the abstract VoiceProviderAdapter interface is
 * implemented in `providers/{vapi,twilio_deepgram,retell,custom}.ts`.
 * Service code stays clean of vendor-specific HTTP details.
 *
 * Outbound calls go through `placeOutboundCall()` which is the
 * back-end of the `make_outbound_call` tool. Inbound webhook deliveries
 * land at the router and call `recordInboundCall()` /
 * `appendTranscript()` / `finalizeCall()` to keep the VoiceCall row
 * fresh.
 *
 * Per-hour outbound rate limit is enforced at the service layer
 * (Redis ZSET) so an LLM that loops on dialing doesn't burn the
 * tenant's Twilio bill.
 */

import { Prisma } from "@prisma/client";
import { prisma } from "../../lib/db";
import { redis } from "../../lib/redis";
import { isDeniedBeforeSend } from "../../lib/egress-rules";
import { AppError } from "../../middleware/error";
import { logger } from "../../lib/logger";
import {
  assertOutboundFeatureEnabled,
  getOutboundLegalConfig,
  isWithinCallWindow,
  legalConfigMissingError,
  missingVoiceLegalConfig,
} from "../../lib/outbound-gates";
import { refuseStoppedWork } from "../governance/stopped-work";
import { callNotReached, callNotRecorded, callUnconfirmed } from "./call-outcome";

export interface OutboundCallRequest {
  voiceAgentId: string;
  tenantId: string;
  calleeNumber: string;
  // Free-text task description, fed to the conversational agent.
  prompt: string;
  // Optional run_step that initiated this call (audit trail).
  initiatedByRunStepId?: string;
}

export interface OutboundCallResult {
  callId: string;
  providerCallId: string;
  status: "queued" | "ringing";
}

const E164_RE = /^\+[1-9]\d{1,14}$/;

// Count and take in one step: two calls at the same moment cannot both have the last place.
const TAKE_SLOT = `
redis.call('zremrangebyscore', KEYS[1], 0, ARGV[1])
if redis.call('zcard', KEYS[1]) >= tonumber(ARGV[2]) then return 0 end
redis.call('zadd', KEYS[1], ARGV[3], ARGV[4])
redis.call('expire', KEYS[1], 3660)
return 1`;

/**
 * Per-hour outbound rate limit. Keyed by voiceAgentId; the ZSET
 * stores call timestamps so the count is exact across a sliding
 * window rather than a fixed-bucket. Redis-backed so multiple API
 * replicas share the same counter.
 */
async function consumeOutboundQuota(voiceAgentId: string, limitPerHour: number): Promise<{ key: string; slot: string }> {
  const key = `voice:outbound:${voiceAgentId}`;
  const now = Date.now();
  const windowStart = now - 60 * 60 * 1000;
  try {
    const slot = `${now}-${Math.random()}`;
    if (await redis.eval(TAKE_SLOT, 1, key, windowStart, limitPerHour, now, slot) !== 1) {
      throw new AppError(
        429,
        `Outbound call rate limit hit (${limitPerHour}/hour for this voice agent). Adjust the cap on Settings → Voice if this is legitimate burst dialing.`,
      );
    }
    return { key, slot };
  } catch (err) {
    if (err instanceof AppError) throw err;
    // Redis outage — fail closed for outbound dialing to keep the
    // tenant's phone bill bounded. Inbound is unaffected; calls
    // queued at the provider side can still be answered.
    logger.warn({ err, voiceAgentId }, "Voice outbound quota check failed — refusing to dial");
    throw new AppError(503, "Voice agent quota service temporarily unavailable");
  }
}

export async function placeOutboundCall(req: OutboundCallRequest): Promise<OutboundCallResult> {
  // B-06: every outbound dial (REST and the make_outbound_call tool) stops here
  // while the voice agent is disabled — before quota, provider or DB writes.
  assertOutboundFeatureEnabled("voice");
  if (process.env.PROVIDER_SPEND_CAP === "true") {
    throw new AppError(409, "Provider spend blocked: no enforceable maximum");
  }
  // Flag on is not enough: the AI-disclosure text and the calling window are
  // founder-approved config. Missing => refuse (LEGAL_CONFIG_MISSING), before
  // quota, provider or DB writes.
  const legal = getOutboundLegalConfig();
  const missingLegal = missingVoiceLegalConfig(legal);
  if (missingLegal.length > 0 || !legal.voiceDisclosure || !legal.voiceCallWindow) {
    logger.warn({ missing: missingLegal }, "Outbound call refused — legal config incomplete (LEGAL_CONFIG_MISSING)");
    throw legalConfigMissingError();
  }
  // Calling hours. The window is evaluated in the zone named in VOICE_CALL_WINDOW
  // (UTC when none): the schema has no per-contact, per-campaign or tenant time zone.
  if (!isWithinCallWindow(legal.voiceCallWindow)) {
    throw new AppError(
      422,
      "Outbound calls are outside the permitted calling window.",
      undefined,
      "OUTSIDE_CALL_WINDOW",
    );
  }
  // DNC for phone numbers: NOT enforced here. The email suppression list does not
  // cover phone numbers and no PhoneSuppression model exists; whether to add one
  // (and its source of truth) is a founder decision. See the delivery report.
  if (!E164_RE.test(req.calleeNumber)) {
    throw new AppError(400, "calleeNumber must be in E.164 format (e.g. +14155550101)");
  }

  const agent = await prisma.voiceAgent.findFirst({
    where: { id: req.voiceAgentId, company: { tenantId: req.tenantId } },
    include: { company: true },
  });
  if (!agent) throw new AppError(404, "Voice agent not found in this tenant");
  if (!agent.isActive) throw new AppError(409, "Voice agent is disabled");

  // ONY-05: a call started by hand belongs to no run, so nothing else asks for the global Stop.
  await refuseStoppedWork({ tenantId: req.tenantId, companyId: agent.companyId });

  // Rate limit per-hour. NULL = no cap, 0 = no calls.
  const quota = agent.outboundPerHour !== null ? await consumeOutboundQuota(agent.id, agent.outboundPerHour) : null;

  const provider = await getProviderAdapter(agent.provider);
  const providerCall = await provider.placeOutboundCall({
    voiceAgent: agent,
    calleeNumber: req.calleeNumber,
    prompt: req.prompt,
    disclosure: legal.voiceDisclosure,
  }).catch(async (cause: unknown) => {
    const err = callNotReached(cause) ?? cause;
    // Refused by the egress rules, or the provider's key could not be used, before it was sent: no call was
    // placed (nor was one when the provider could not be reached), so it does not use up the hour. If this fails the slot expires on its own.
    if (quota && isDeniedBeforeSend(err)) await redis.zrem(quota.key, quota.slot).catch(() => undefined);
    if (err instanceof AppError || isDeniedBeforeSend(err)) throw err;
    // Sent, but no answer came back: the phone may be ringing. A second call would be paid too.
    logger.error({ err, voiceAgentId: agent.id }, "Outbound call without an answer from the provider");
    throw callUnconfirmed();
  });

  const call = await recordOutboundCall(providerCall.providerCallId, {
    voiceAgentId: agent.id,
    tenantId: req.tenantId,
    direction: "OUTBOUND",
    callerNumber: agent.phoneNumber ?? "",
    calleeNumber: req.calleeNumber,
    initiatedByRunStepId: req.initiatedByRunStepId,
  }).catch((err: unknown) => {
    logger.error({ err, voiceAgentId: agent.id, providerCallId: providerCall.providerCallId }, "Outbound call placed but not recorded");
    throw callNotRecorded();
  });
  await prisma.activityLog.create({
    data: {
      tenantId: req.tenantId,
      actor: "voice-agent",
      action: "voice.outbound_placed",
      resource: "voice_call",
      resourceId: call.id,
      details: { voiceAgentId: agent.id, calleeNumber: req.calleeNumber },
    },
  }).catch((err: unknown) => {
    // The call is on record. An error here would only make somebody call again.
    logger.error({ err, callId: call.id }, "Activity entry of an outbound call could not be written");
  });
  return { callId: call.id, providerCallId: providerCall.providerCallId, status: "ringing" };
}

/** The provider can report the call before our own row is written; that row is then completed, never a second one made. */
async function recordOutboundCall(providerCallId: string, data: Omit<Prisma.VoiceCallUncheckedCreateInput, "providerCallId" | "status">): Promise<{ id: string }> {
  try {
    return await prisma.voiceCall.create({ data: { ...data, status: "RINGING", providerCallId }, select: { id: true } });
  } catch (err) {
    if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== "P2002") throw err;
    // Only our own row of this voice agent. Its status is the provider's and stays.
    return prisma.voiceCall.update({
      where: { providerCallId, tenantId: data.tenantId, voiceAgentId: data.voiceAgentId }, data, select: { id: true },
    });
  }
}

export async function recordInboundCall(input: {
  voiceAgentId: string;
  callerNumber: string;
  providerCallId: string;
}) {
  const agent = await prisma.voiceAgent.findUnique({
    where: { id: input.voiceAgentId },
    include: { company: true },
  });
  if (!agent) throw new AppError(404, "Voice agent not found");
  if (!agent.inboundEnabled || !agent.isActive) {
    // The provider's webhook still records the attempt so the call
    // log isn't missing entries, but the call itself is rejected at
    // the provider's instruction layer (the adapter returns the
    // proper response shape).
    logger.info({ voiceAgentId: input.voiceAgentId }, "Inbound rejected — agent disabled");
  }
  // De-dup: providerCallId is globally unique. A second webhook for
  // the same call (e.g. retry) lands on the existing row.
  const call = await prisma.voiceCall.upsert({
    where: { providerCallId: input.providerCallId },
    create: {
      voiceAgentId: agent.id,
      tenantId: agent.company.tenantId,
      direction: "INBOUND",
      callerNumber: input.callerNumber,
      calleeNumber: agent.phoneNumber ?? "",
      status: "RINGING",
      providerCallId: input.providerCallId,
      startedAt: new Date(),
    },
    // Events do not arrive in order: a late "started" must not make an ended call ring again.
    update: {},
  });
  return call;
}

export async function finalizeCall(input: {
  providerCallId: string;
  status: "COMPLETED" | "FAILED" | "NO_ANSWER" | "BUSY";
  durationSeconds?: number;
  costUsd?: number;
  recordingUrl?: string;
  transcript?: unknown;
}) {
  await prisma.voiceCall.update({
    where: { providerCallId: input.providerCallId },
    data: {
      status: input.status,
      durationSeconds: input.durationSeconds,
      costUsd: input.costUsd,
      recordingUrl: input.recordingUrl,
      transcript: input.transcript as any,
      endedAt: new Date(),
    },
  });
}

// ── Provider adapter loader ────────────────────────────────

export interface VoiceProviderAdapter {
  placeOutboundCall(input: {
    voiceAgent: { id: string; voiceConfig: unknown; phoneNumber: string | null };
    calleeNumber: string;
    prompt: string;
    /** AI-disclosure text; MUST be the first thing the callee hears. */
    disclosure: string;
  }): Promise<{ providerCallId: string }>;
  // Verify the webhook signature for inbound provider callbacks.
  // Each provider has its own signing scheme; the adapter returns
  // true on valid signature, false otherwise.
  verifyWebhookSignature(req: {
    rawBody: Buffer;
    headers: Record<string, string | string[] | undefined>;
  }): boolean;
  // Parse the provider's event envelope into our normalised form.
  parseWebhookEvent(payload: unknown): {
    type: "call.started" | "call.completed" | "call.failed" | "transcript.appended";
    providerCallId: string;
    data: Record<string, unknown>;
  } | null;
}

async function getProviderAdapter(provider: string): Promise<VoiceProviderAdapter> {
  switch (provider) {
    case "VAPI":
      return (await import("./providers/vapi")).vapiAdapter;
    case "TWILIO_DEEPGRAM":
      return (await import("./providers/twilio_deepgram")).twilioDeepgramAdapter;
    case "RETELL":
      return (await import("./providers/retell")).retellAdapter;
    case "CUSTOM":
      return (await import("./providers/custom")).customAdapter;
    default:
      throw new AppError(500, `Unknown voice provider: ${provider}`);
  }
}
