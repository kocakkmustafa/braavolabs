import { REPLY_CATEGORY } from "../modules/approval/spoken-reply";
import { bounded } from "../modules/device/bounded";
/**
 * Expo Push API client — sends push notifications to the mobile
 * companion app (Apps/Braavo). We talk to https://exp.host/--/api/v2/push/send
 * directly rather than pulling in `expo-server-sdk` because:
 *
 *   1. The SDK is a thin wrapper over the same HTTP API
 *   2. We only use a tiny slice of it (batch send, receipt sweep)
 *   3. Fewer transitive deps in production
 *
 * Pipeline:
 *   1. notifyUsers(...) collects the user's enabled prefs + devices
 *   2. Splits into ≤100-message chunks (Expo's hard limit)
 *   3. POSTs each chunk to /push/send
 *   4. Inspects each ticket — if `DeviceNotRegistered`, deletes that
 *      device row so we stop sending to dead tokens
 *
 * Receipts (the second-stage delivery confirmation Expo offers via
 * /push/getReceipts) are intentionally NOT polled here — that's a
 * background-job concern and the immediate ticket already tells us
 * about the most common failure (revoked / unregistered token). If we
 * later want to detect APNs/FCM-side delivery failures we add a
 * scheduled job that polls receipts and prunes accordingly.
 */
import { prisma } from "../lib/db";
import { currentPushDevices, withCurrentPushDelivery, type PushDevice } from "../lib/pushOwnership";
import { countNotificationAttempts } from "../lib/hosted-usage";
import { logger } from "../lib/logger";
import { lockWake } from "../lib/lock-wake";
import { deepLinkDataFor } from "../lib/notificationDeepLink";
import { notificationText, type NotificationDescriptor } from "../lib/notificationCopy";

const EXPO_ENDPOINT = "https://exp.host/--/api/v2/push/send";
const MAX_BATCH = 100;

export type NotifyKind = "approval" | "risk" | "draft" | "run" | "company";

export interface NotifyPayload {
  title: string;
  body: string;
  /** Routed to the mobile app's `usePushNotifications` deep-link mapper. */
  data: { kind: NotifyKind; id?: string; [k: string]: unknown };
  /** iOS only — leaves the app badge as-is when omitted. */
  badge?: number;
  /** Platform-authored framing; user/model content remains the literal body. */
  localized?: NotificationDescriptor;
  /** No sound, no wake of the lock screen, ordinary priority: a reminder, nothing new happened. */
  quiet?: true;
}

type NotificationDevice = PushDevice & { checkActivity?: boolean };

interface ExpoPushTicket {
  status: "ok" | "error";
  id?: string;
  message?: string;
  details?: { error?: string };
}

interface ExpoPushResponse {
  data?: ExpoPushTicket[];
  errors?: Array<{ code: string; message: string }>;
}

/**
 * Resolve every device that should be notified for a given user × kind,
 * filtered by the user's NotificationPref. Returns an empty list (silently)
 * if push is disabled, the user has no devices, or the user's prefs row
 * doesn't exist yet — we treat the absence of a prefs row as "use the
 * defaults" (approvals + risks on, runs + drafts off).
 */
async function devicesForUserKind(
  userId: string,
  kind: NotifyKind,
): Promise<NotificationDevice[]> {
  const prefs = await prisma.notificationPref.findUnique({
    where: { userId },
  });

  // Defaults match the schema column defaults — keep these in sync if
  // you ever rebalance the signal/noise tradeoff.
  const allowed = (() => {
    if (!prefs) {
      return kind === "approval" || kind === "risk";
    }
    if (kind === "approval") return prefs.approvals;
    if (kind === "risk") return prefs.risks;
    if (kind === "draft") return prefs.drafts;
    if (kind === "run") return prefs.runs;
    // `company` is informational — opt in via runs flag.
    return prefs.runs;
  })();

  if (!allowed) return [];
  const devices = await currentPushDevices(userId);
  return prefs?.suppressWhenDesktopActive && kind !== "approval" && kind !== "risk"
    ? devices.map(d => ({ ...d, checkActivity: true })) : devices;
}

/**
 * High-level entry point. Pass a tenant ID and a notify kind, and we
 * will fan out to every user in the tenant whose prefs allow the kind.
 *
 * Errors are caught and logged — push failures must NEVER break the
 * upstream business operation (creating an approval, logging a risk,
 * publishing a draft). If Expo is down or the network is partitioned
 * we just skip the notification; the user will still see the change in
 * the app via the polling fallback.
 */
export async function notifyTenantUsers(
  tenantId: string,
  kind: NotifyKind,
  payload: NotifyPayload,
  /** These people get this text and link instead (approval/spoken-reply.ts). */
  some?: { userIds: string[]; body: string; link: Record<string, string> },
): Promise<void> {
  // Includes expiry notices. Paired grants never use account fan-out.
  if (payload.data.kind === "approval" && payload.data.id?.startsWith("p16_")) return;
  try {
    const users = await prisma.user.findMany({
      where: { tenantId },
      select: { id: true },
    });
    if (users.length === 0) return;

    const allDevices: NotificationDevice[] = [];
    const someDevices: NotificationDevice[] = [];
    for (const u of users) {
      const ds = await devicesForUserKind(u.id, kind);
      (some?.userIds.includes(u.id) ? someDevices : allDevices).push(...ds);
    }

    if (some && someDevices.length > 0) {
      await dispatch(someDevices, { ...payload, body: some.body, data: { ...payload.data, ...some.link } });
    }
    if (allDevices.length === 0) return;

    await dispatch(allDevices, payload);
  } catch (err) {
    logger.warn(
      { err, tenantId, kind, title: payload.title },
      "Push notification dispatch failed (non-fatal)",
    );
  }
}

/**
 * Same shape but targets a single user — used when an event is scoped
 * to one specific account (e.g. a draft addressed to that user, not
 * the whole tenant).
 */
export async function notifyUser(
  userId: string,
  kind: NotifyKind,
  payload: NotifyPayload,
): Promise<void> {
  // Includes expiry notices. Paired grants never use account fan-out.
  if (payload.data.kind === "approval" && payload.data.id?.startsWith("p16_")) return;
  try {
    const devices = await devicesForUserKind(userId, kind);
    if (devices.length === 0) return;
    await dispatch(devices, payload);
  } catch (err) {
    logger.warn(
      { err, userId, kind, title: payload.title },
      "Push notification dispatch failed (non-fatal)",
    );
  }
}

/** `withCurrentPushDelivery` that also counts the destinations handed to the push service (EK4-06): `send` calls `attempt` right before its request. */
async function deliver(
  devices: PushDevice[], send: (...args: [...Parameters<Parameters<typeof withCurrentPushDelivery>[1]>, attempt: () => void]) => Promise<PushDevice[]>,
): Promise<void> {
  let attempted: string[] = [];
  try {
    await withCurrentPushDelivery(devices, (live, tx) => send(live, tx, () => { attempted = live.map(d => d.userId); }));
  } finally {
    void countNotificationAttempts(attempted); // also when the request failed; never awaited, it handles its own errors
  }
}

/** `"wake"`: nothing to see, hear or read; it only wakes the iPhone app (`wakePhones`). */
async function dispatch(devices: NotificationDevice[], payload: NotifyPayload | "wake") {
  // BRA-P1-08-N2: data is the versioned deep-link contract (only kind + ids,
  // `v: 1` added; legacy field names kept for older mobile builds).
  const link = payload === "wake" ? undefined : deepLinkDataFor(payload.data);
  if (payload !== "wake" && link?.dropped.length) logger.warn({ kind: payload.data.kind, dropped: link.dropped }, "Push deep-link fields dropped by contract");
  for (let i = 0; i < devices.length; i += MAX_BATCH) {
    let batch = devices.slice(i, i + MAX_BATCH);
    const owners = new Set(batch.filter(d => d.checkActivity).map(d => d.userId));
    if (owners.size) {
      const { desktopActive } = await import("../modules/device/activity");
      const quiet = new Set(await Promise.all([...owners].map(async id => await desktopActive(id) ? id : null)));
      batch = batch.filter(d => !quiet.has(d.userId));
    }
    if (!batch.length) continue;
    await deliver(batch, async (live, _tx, attempt) => {
      const messages = live.map(d => payload === "wake"
        // Ordinary priority, as Apple asks for a background push.
        ? { to: d.pushToken, priority: "normal" as const, ...lockWake() }
        : ({
        to: d.pushToken, ...(payload.quiet ? {} : { sound: "default" as const }),
        title: payload.localized ? notificationText(d.locale, payload.localized.title, payload.localized.parameters) : payload.title,
        body: payload.localized?.body ? notificationText(d.locale, payload.localized.body, payload.localized.parameters) : payload.body,
        data: link!.data, ...(payload.badge !== undefined ? { badge: payload.badge } : {}),
        priority: !payload.quiet && (payload.data.kind === "approval" || payload.data.kind === "risk") ? "high" as const : "default" as const,
        ...(payload.data.kind === "approval" && !payload.quiet ? lockWake() : {}),
        ...("question" in link!.data ? { categoryId: REPLY_CATEGORY } : {}),
        channelId: payload.data.kind === "approval" ? "approvals" : payload.data.kind === "risk" ? "risks" : "default",
      }));
      attempt();
      const response = await fetch(EXPO_ENDPOINT, {
        method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json", "Accept-Encoding": "gzip, deflate" },
        body: JSON.stringify(messages), signal: AbortSignal.timeout(5000),
      });
      const json = await response.json().catch(() => ({})) as ExpoPushResponse;
      if (json.errors?.length) { logger.warn({ errors: json.errors }, "Expo push API returned top-level errors"); return []; }
      const dead: PushDevice[] = [];
      (json.data ?? []).forEach((ticket, index) => {
        if (ticket.status !== "error" || !live[index]) return;
        if (ticket.details?.error === "DeviceNotRegistered") dead.push(live[index]!);
        else logger.warn({ ticket, deviceId: live[index]!.id }, "Expo push ticket reported error");
      });
      // The adapter prunes these exact session/revision snapshots while the
      // delivery/ownership locks remain held; opaque high-water fences survive.
      return dead;
    });
  }
}

/**
 * A push with no text, data or count that only wakes the iPhone app (`lib/lock-wake.ts`, which holds the switch), so that
 * it reads its lock screen counts again. Goes to the people who get approval pushes.
 */
export async function wakePhones(tenantId: string): Promise<void> {
  const users = await prisma.user.findMany({ where: { tenantId }, select: { id: true } });
  const devices: PushDevice[] = [];
  for (const u of users) devices.push(...await devicesForUserKind(u.id, "approval"));
  if (!devices.length) return;
  const iphones = new Set((await prisma.device.findMany({
    where: { id: { in: devices.map(d => d.id) }, platform: "ios" }, select: { id: true },
  })).map(d => d.id));
  await dispatch(devices.filter(d => iphones.has(d.id)), "wake");
}

// No caller-supplied address, text or deep link. A ticket confirms acceptance only.
export async function diagnosticPush({ userId, pushSessionId }: { userId: string; pushSessionId?: string }) {
  if (process.env.NOTIFICATION_TEST_SEND !== "true" || !pushSessionId) return "unavailable";
  try {
    const { redis } = await import("../lib/redis");
    const lease = await bounded(redis.set("notifications:test:" + userId, "1", "EX", 60, "NX"), null);
    if (lease !== "OK") return "limited";
    const targets = (await currentPushDevices(userId)).filter(d => d.userId === userId && d.pushSessionId === pushSessionId);
    if (targets.length !== 1) return "unavailable";
    let accepted = false;
    await deliver(targets, async (live, _tx, attempt) => {
      if (live.length !== 1 || live[0].id !== targets[0].id) return [];
      attempt();
      const response = await fetch(EXPO_ENDPOINT, {
        method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(5000),
        body: JSON.stringify([{ to: live[0].pushToken, title: "Braavolabs", body: "Test notification", sound: "default", channelId: "default" }]),
      });
      if (!response.ok) return [];
      const json = await response.json() as ExpoPushResponse;
      if (json.errors?.length || json.data?.length !== 1) return [];
      const ticket = json.data[0];
      accepted = ticket.status === "ok" && !!ticket.id;
      return ticket.status === "error" && ticket.details?.error === "DeviceNotRegistered" ? live : [];
    });
    return accepted ? "accepted" : "unconfirmed";
  } catch {
    return "unconfirmed";
  }
}

// One current destination per alert. Do not use approval grants or tenant fan-out.
// False (including no eligible device) leaves the job available for recovery.
export async function sendJobAlert(userId: string, runId: string, valid: (tx: import("@prisma/client").Prisma.TransactionClient) => Promise<boolean>): Promise<boolean> {
  const link = deepLinkDataFor({ kind: "run", id: runId });
  if (link.dropped.length) return false;
  const devices = await devicesForUserKind(userId, "run");
  const device = devices.filter(d => d.userId === userId).sort((a, b) => a.id.localeCompare(b.id))[0];
  if (!device) return false;
  if (device.checkActivity && await (await import("../modules/device/activity")).desktopActive(userId)) return false;
  let accepted = false;
  await deliver([device], async ([live], tx, attempt) => {
    if (!live || live.userId !== userId || !await valid(tx)) return [];
    attempt();
    const response = await fetch(EXPO_ENDPOINT, {
      method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify([{ to: live.pushToken, sound: "default", title: "Braavolabs",
        body: live.locale?.startsWith("tr") ? "Bir görev ilginizi bekliyor." : "A job needs your attention.",
        data: link.data, channelId: "default" }]), signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return [];
    const result = await response.json() as ExpoPushResponse;
    if (result.errors?.length || !Array.isArray(result.data) || result.data.length !== 1) return [];
    const ticket = result.data[0]!;
    accepted = ticket.status === "ok" && typeof ticket.id === "string" && !!ticket.id.trim();
    return ticket.status === "error" && ticket.details?.error === "DeviceNotRegistered" ? [live] : [];
  });
  return accepted;
}

// AJS-03: one budget threshold alert to one current recipient. The alert row is
// already committed (the send); this is the delivery attempt. True only when
// the push service accepted exactly one ticket. A ticket is not a handset
// receipt. `valid` rechecks the recipient under the delivery lock.
export async function sendBudgetAlert(userId: string, runId: string, valid: (tx: import("@prisma/client").Prisma.TransactionClient) => Promise<boolean>, level: "warn" | "limit" = "limit"): Promise<boolean> {
  const link = deepLinkDataFor({ kind: "run", id: runId });
  if (link.dropped.length) return false;
  const devices = await devicesForUserKind(userId, "risk");
  const device = devices.filter(d => d.userId === userId).sort((a, b) => a.id.localeCompare(b.id))[0];
  if (!device) return false;
  let accepted = false;
  await deliver([device], async ([live], tx, attempt) => {
    if (!live || live.userId !== userId || !await valid(tx)) return [];
    attempt();
    const response = await fetch(EXPO_ENDPOINT, {
      method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify([{ to: live.pushToken, sound: "default", title: "Braavolabs",
        body: level === "warn"
          ? (live.locale?.startsWith("tr") ? "Bir bütçe sınırının %80'ine ulaşıldı." : "A budget reached 80% of its limit.")
          : (live.locale?.startsWith("tr") ? "Bir bütçe sınırına ulaşıldı." : "A budget limit was reached."),
        data: link.data, priority: "high", channelId: "risks" }]), signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return [];
    const result = await response.json() as ExpoPushResponse;
    if (result.errors?.length || !Array.isArray(result.data) || result.data.length !== 1) return [];
    const ticket = result.data[0]!;
    accepted = ticket.status === "ok" && typeof ticket.id === "string" && !!ticket.id.trim();
    return ticket.status === "error" && ticket.details?.error === "DeviceNotRegistered" ? [live] : [];
  });
  return accepted;
}
