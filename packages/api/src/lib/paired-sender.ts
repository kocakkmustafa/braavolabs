import { lockWake } from "./lock-wake";
import type { AuthorityTransaction } from "./device-credential-store";
import type { PairedApprovalSource } from "../modules/approval/paired-approval";
import { configureDestinationChallenge, withPairedPushTarget } from "../modules/device-pairing/destination";
import { pairedOutbox } from "./paired-outbox";
import { prisma } from "./db";
import { countNotificationAttempts } from "./hosted-usage";
import { notificationText } from "./notificationCopy";
import { buildDeepLink } from "./notificationDeepLink";
import type { PushDevice } from "./pushOwnership";

type Challenge = Parameters<Parameters<typeof configureDestinationChallenge>[0]>[1];

// Include target resolution and the pooled preference read in the deadline.
// A late DB result must never start a send after the authority locks expire.
function deadline() {
  return { end: performance.now() + 2000, signal: AbortSignal.timeout(2000) };
}

// Called only inside the existing token/session fences. Never log a ticket,
// follow a redirect, use the account broadcast path or retry ambiguous errors.
async function send(device: PushDevice, data: Challenge | { kind: "approval"; id: string },
  { end, signal } = deadline()) {
  try {
    if (process.env.PAIRED_PRIVATE_PUSH !== "true") return false;
    if (signal.aborted || performance.now() >= end) return false;
    const prefs = await Promise.race([
      prisma.notificationPref.findUnique({
        where: { userId: device.userId }, select: { approvals: true },
      }),
      new Promise<false>(resolve => signal.addEventListener("abort", () => resolve(false), { once: true })),
    ]);
    if (prefs === false || prefs?.approvals === false || signal.aborted || performance.now() >= end) return false;
    const content = data.kind === "pairing-challenge"
      ? { data, _contentAvailable: true }
      : { data: buildDeepLink(data), channelId: "approvals", sound: "default",
          title: notificationText(device.locale, "push.toolApprovalTitle"), ...lockWake() };
    void countNotificationAttempts([device.userId]); // EK4-06: measurement only, never awaited
    const response = await fetch("https://exp.host/--/api/v2/push/send", {
      method: "POST", redirect: "error", signal,
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify([{ to: device.pushToken, priority: "high", ttl: 0, ...content }]),
    });
    if (!response.ok) return false;
    const result = await response.json() as { errors?: unknown; data?: { status: string; id?: string }[] };
    return !result.errors && Array.isArray(result.data) && result.data.length === 1 &&
      result.data[0].status === "ok" && typeof result.data[0].id === "string" && !!result.data[0].id;
  } catch {
    return false;
  }
}

/** Once per process: also gives the pairing routes their challenge sender. */
export function configurePairedSender(transaction: AuthorityTransaction): PairedApprovalSource {
  if (process.env.PAIRED_PRIVATE_PUSH === "true") configureDestinationChallenge(send);
  return pairedSender(transaction);
}

/**
 * The outbox that also wakes the phone (PAIRED_PRIVATE_PUSH). Claim inside this
 * source's own `transaction`: the one push goes out after that commit, within the
 * deadline above once its device is locked. It never fails the caller.
 */
export function pairedSender(transaction: AuthorityTransaction): PairedApprovalSource {
  const source = pairedOutbox(transaction);
  if (process.env.PAIRED_PRIVATE_PUSH !== "true") return source;

  // The durable claimedAt CAS + unique outbox insert IS the sole attempt.
  // Only its committing request can send. A crash after commit loses delivery
  // deliberately. Never scan/replay old rows or send within the claiming tx.
  const claims = new WeakMap<object, string>();
  return {
    ...source,
    async claimAndEnqueue(tx, row, data) {
      if (!await source.claimAndEnqueue(tx, row, data)) return false;
      claims.set(tx, row.approvalId);
      return true;
    },
    async transaction(action) {
      let id: string | undefined;
      const result = await transaction(async tx => {
        const value = await action(tx);
        id = claims.get(tx);
        return value;
      });
      if (id) {
        const budget = deadline();
        await withPairedPushTarget(transaction, id, (device, data) => send(device, data, budget));
      }
      return result;
    },
  };
}
