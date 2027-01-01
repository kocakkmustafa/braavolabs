/**
 * Apple App Store Server API receipt verification.
 *
 * StoreKit 2 path (recommended). The mobile app obtains a transactionId
 * from `Transaction.currentEntitlements`, posts it to
 * /api/v1/billing/iap/verify with `provider: "apple"`, and we call:
 *
 *   GET https://api.storekit.itunes.apple.com/inApps/v1/transactions/{transactionId}
 *
 * with a JWT signed by the App Store Connect API key. The response is a
 * JWS (JSON Web Signature) blob whose payload contains the canonical
 * transaction record. We DO NOT trust the mobile-supplied receipt body —
 * only the JWS payload matters; the receipt parameter is what we got
 * from RevenueCat / native StoreKit2 on the client and we treat it as
 * the transactionId.
 *
 * The legacy /verifyReceipt path (pre-StoreKit2 builds, APPLE_SHARED_SECRET)
 * is kept as a fallback when APPLE_ISSUER_ID is missing — that endpoint
 * is officially deprecated but still serves apps not yet migrated.
 */

import jwt from "jsonwebtoken";
import { AppError } from "../../../middleware/error";
import { env } from "../../../config/env";
import { logger } from "../../../lib/logger";
import { verifyAppleJws, JwsVerificationError, JwsCertificateValidityError, type VerifyJwsOptions } from "./jws";
import { teamSeatsEnabled } from "../../team-seats/settings";
import { appleStoreEnvironment, type StoreEnvironment } from "../store-environment";
import { carriedToken } from "./purchase-account";
import { assertAppleNotificationFresh, assertAppleNotificationScope, parseAcceptedEnvironments } from "./apple-scope";

export interface VerifiedReceipt {
  originalTransactionId: string;
  status: "active" | "in_grace_period" | "expired" | "revoked" | "paused";
  startedAt: Date;
  /** Old receipts only, where startedAt is the newest renewal: the day of the first purchase, null = not told. */
  originalPurchaseAt?: Date | null;
  expiresAt: Date;
  /**
   * BRA-327: while the store retries a failed renewal (status "in_grace_period") it extends the right to this
   * date; `expiresAt` stays the lapsed period end. Absent outside grace, or when the store did not send it.
   */
  gracePeriodExpiresAt?: Date;
  autoRenew: boolean;
  /** BRA-253: store environment when the store told us (a mark only; absent = unknown, stored as NULL). */
  storeEnvironment?: StoreEnvironment;
  /**
   * BRA-297a: the bundle id of the SIGNED transaction. Present only when the caller asked for signature verification
   * (`verifyAppleReceipt(..., { verifySignature: true })`); every other caller gets exactly the object it always got.
   */
  bundleId?: string;
  /** The product that runs. Present only when the caller takes an answer about any product (`anyProduct`). */
  productId?: string;
  /** The account token the purchase carries, as the store gives it back (purchase-account.ts). Absent = it carries none. */
  accountToken?: string;
  /**
   * EK4-04: present only for a purchase that carries several seats, or that was given to this customer by such a
   * purchase ("ASSIGNED"). Who may invite is Apple's `invitationManagement`; the seat number itself comes from the
   * seat endpoint (team-seats/apple-seats.ts), because seats added later are separate transactions.
   */
  groupSeats?: { management: "DEVELOPER" | "APPLE" | "unknown"; assignedByGroup: boolean };
}

/** EK4-04: Apple's group fields of a signed transaction, or nothing for every ordinary purchase. */
function groupSeatsOf(tx: AppleTransactionPayload): VerifiedReceipt["groupSeats"] {
  const assignedByGroup = tx.inAppOwnershipType === "ASSIGNED";
  if (!assignedByGroup && (typeof tx.multiSeatInfo !== "object" || tx.multiSeatInfo === null)) return undefined;
  const management = tx.multiSeatInfo?.invitationManagement;
  return { management: management === "DEVELOPER" || management === "APPLE" ? management : "unknown", assignedByGroup };
}

/** BRA-297a: extras the periodic re-verification asks for. Omitted = the historical behaviour, byte for byte. */
export interface VerifyAppleReceiptOptions {
  /** Abort the Apple HTTP call after this many ms (default: no explicit timeout, as before). */
  timeoutMs?: number;
  /** Verify the x5c chain and signature of the signed transaction/renewal blobs (verifyAppleJws) instead of only decoding them. */
  verifySignature?: boolean;
  /** Answer also when the chain goes on with another product, and name it (`productId`); without it that is a 400. */
  anyProduct?: boolean;
}

const PRODUCTION_BASE = "https://api.storekit.itunes.apple.com";
const SANDBOX_BASE = "https://api.storekit-sandbox.itunes.apple.com";

/**
 * Sign a short-lived ES256 JWT for the App Store Server API.
 * Apple caps `exp` at 60 minutes from `iat`; we use 5 minutes so a
 * leaked token is useless almost immediately. The kid header points at
 * the API key and `bid` claim binds the token to our bundleId.
 *
 * Key TYPE matters: APPLE_PRIVATE_KEY/APPLE_KEY_ID must be an
 * In-App Purchase key (App Store Connect → Users and Access →
 * Integrations → In-App Purchase). A general App Store Connect API
 * key is a different key type — the App Store Server API answers
 * it with 401 Unauthorized even though the JWT itself is valid.
 */
export function signAppStoreJwt(): string {
  if (!env.APPLE_ISSUER_ID || !env.APPLE_KEY_ID || !env.APPLE_PRIVATE_KEY || !env.APPLE_BUNDLE_ID) {
    throw new AppError(503, "Apple App Store Server API not configured");
  }
  const now = Math.floor(Date.now() / 1000);
  return jwt.sign(
    {
      iss: env.APPLE_ISSUER_ID,
      iat: now,
      exp: now + 300,
      aud: "appstoreconnect-v1",
      bid: env.APPLE_BUNDLE_ID,
    },
    env.APPLE_PRIVATE_KEY,
    {
      algorithm: "ES256",
      header: { alg: "ES256", kid: env.APPLE_KEY_ID, typ: "JWT" },
    },
  );
}

/**
 * Apple JWS payloads come back as `header.payload.signature` strings.
 * For verification of trust we'd validate the signature against Apple's
 * x5c chain; for read-only consumption of our OWN transaction lookup
 * we parse the payload directly — it's signed by Apple, the integrity
 * of the response we made is what HTTPS already guarantees.
 *
 * Returning unknown so the caller can pull strongly-typed fields out.
 */
function decodeJws(jws: string): Record<string, unknown> {
  const parts = jws.split(".");
  if (parts.length !== 3) throw new Error("Invalid JWS shape");
  const payloadB64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
  const padding = payloadB64.length % 4 === 0 ? "" : "=".repeat(4 - (payloadB64.length % 4));
  const json = Buffer.from(payloadB64 + padding, "base64").toString("utf8");
  return JSON.parse(json) as Record<string, unknown>;
}

/**
 * Apple's subscription status enum (lastTransactions[0].status):
 *   1 = Active
 *   2 = Expired
 *   3 = In Billing Retry Period   (no entitlement outside grace)
 *   4 = In Billing Grace Period   (retains entitlement during grace)
 *   5 = Revoked                    (refund / family-share removal)
 */
function mapAppleStatus(code: number, expiresAt: Date): VerifiedReceipt["status"] {
  if (code === 5) return "revoked";
  if (code === 1) return "active";
  if (code === 4) return "in_grace_period";
  if (expiresAt.getTime() < Date.now()) return "expired";
  return "expired";
}

interface AppleSubscriptionResponse {
  data?: Array<{
    subscriptionGroupIdentifier: string;
    lastTransactions: Array<{
      originalTransactionId: string;
      status: number;
      signedTransactionInfo: string;
      signedRenewalInfo: string;
    }>;
  }>;
}

interface AppleTransactionPayload {
  originalTransactionId: string;
  transactionId?: string;
  bundleId?: string;
  productId: string;
  purchaseDate: number;
  originalPurchaseDate: number;
  expiresDate?: number;
  type?: string;
  /** Apple documents Production | Sandbox | Xcode | LocalTesting; read as an open string and classified. */
  environment?: string;
  appAccountToken?: string;
  inAppOwnershipType?: string;
  /** When the App Store refunded it or took it back. */
  revocationDate?: number;
  multiSeatInfo?: { invitationManagement?: string } | null;
}

interface AppleRenewalPayload {
  autoRenewStatus?: 0 | 1;
  expirationIntent?: number;
  recentSubscriptionStartDate?: number;
  gracePeriodExpiresDate?: number;
}

/**
 * Apple answers with every subscription group of the customer, not only the one that was asked for. The payloads are
 * read here only to choose; the caller checks the chosen one.
 */
function subscriptionAskedFor(response: AppleSubscriptionResponse, transactionId: string, productId: string) {
  const all = (response.data ?? []).flatMap(group => group.lastTransactions ?? []);
  if (all.length < 2) return all[0];
  const read = all.map(item => {
    try { return { item, tx: decodeJws(item.signedTransactionInfo) as unknown as AppleTransactionPayload }; } catch { return { item, tx: null }; }
  });
  return (
    read.find(({ item }) => item.originalTransactionId === transactionId) ??
    read.find(({ tx }) => tx?.transactionId === transactionId) ??
    read.find(({ tx }) => tx?.productId === productId) ??
    read[0]
  )?.item;
}

async function callAppleSubscriptionApi(
  transactionId: string,
  base: string,
  timeoutMs?: number,
): Promise<AppleSubscriptionResponse | null> {
  const token = signAppStoreJwt();
  const res = await fetch(`${base}/inApps/v1/subscriptions/${encodeURIComponent(transactionId)}`, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}` },
    ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
  });
  // 404 in production usually means the receipt belongs to sandbox —
  // caller retries against sandbox base.
  if (res.status === 404) return null;
  if (!res.ok) {
    await res.text().catch(() => "");
    logger.error({ status: res.status, base }, "Apple subscription lookup failed");
    throw new AppError(502, `Apple subscription lookup failed: ${res.status}`);
  }
  return res.json() as Promise<AppleSubscriptionResponse>;
}

/**
 * BRA-298. Only for an already owned production subscription. A chain can
 * appear alongside other products in the response. Neither a different
 * chain, an unsigned environment nor a legacy receipt can authorize replay.
 */
export async function verifyOwnedAppleSubscription(
  originalTransactionId: string,
  productId: string,
): Promise<VerifiedReceipt | null> {
  if (!env.APPLE_ISSUER_ID || !env.APPLE_KEY_ID || !env.APPLE_PRIVATE_KEY || !env.APPLE_BUNDLE_ID?.trim()) return null;
  const response = await callAppleSubscriptionApi(originalTransactionId, PRODUCTION_BASE, 10_000);
  const matches = response?.data?.flatMap(group => group.lastTransactions)
    .filter(item => item.originalTransactionId === originalTransactionId);
  if (matches?.length !== 1 || matches[0].status !== 1) return null;

  const [tx, renewal] = await Promise.all([
    verifyAppleJws(matches[0].signedTransactionInfo),
    verifyAppleJws(matches[0].signedRenewalInfo),
  ]);
  if (
    tx.originalTransactionId !== originalTransactionId || renewal.originalTransactionId !== originalTransactionId ||
    tx.environment !== "Production" || renewal.environment !== "Production" ||
    tx.bundleId !== env.APPLE_BUNDLE_ID || tx.productId !== productId || renewal.productId !== productId ||
    tx.revocationDate != null || (tx.isUpgraded != null && tx.isUpgraded !== false) ||
    (renewal.autoRenewStatus !== 0 && renewal.autoRenewStatus !== 1) ||
    typeof tx.expiresDate !== "number" || !(new Date(tx.expiresDate).getTime() > Date.now()) ||
    typeof tx.originalPurchaseDate !== "number" || !(new Date(tx.originalPurchaseDate).getTime() <= Date.now())
  ) return null;
  if (teamSeatsEnabled() && tx.inAppOwnershipType === "ASSIGNED") return null; // EK4-04: somebody else's purchase
  return {
    originalTransactionId, status: "active", storeEnvironment: "production", bundleId: env.APPLE_BUNDLE_ID,
    startedAt: new Date(tx.originalPurchaseDate), expiresAt: new Date(tx.expiresDate),
    autoRenew: renewal.autoRenewStatus === 1,
    ...carriedToken(tx.appAccountToken),
  };
}

/** One payment in the customer's history: whom it names, and whether the App Store gave it back. */
export interface AppleHistoryPeriod { accountToken?: string; refunded: boolean }

/** 20 payments a page, the last changed first: far more than a chain has within the time that is asked about. */
const HISTORY_MAX_PAGES = 5;

/**
 * The payments of a chain whose paid time ends at `expiresAt`, as the App Store signs them now. The subscription answer
 * names only what runs last; an earlier payment, and whether it was given back, stands only here. Null: not told, or
 * not all of it was read.
 */
export async function readAppleHistory(asked: {
  originalTransactionId: string; productId: string; expiresAt: Date; storeEnvironment?: StoreEnvironment;
}): Promise<AppleHistoryPeriod[] | null> {
  const { originalTransactionId, productId, expiresAt, storeEnvironment = "production" } = asked;
  const base = storeEnvironment === "production" ? PRODUCTION_BASE : SANDBOX_BASE;
  const query = new URLSearchParams({ productType: "AUTO_RENEWABLE", productId, sort: "DESCENDING" });
  const found: AppleHistoryPeriod[] = [];
  for (let page = 0; page < HISTORY_MAX_PAGES; page++) {
    const res = await fetch(`${base}/inApps/v2/history/${encodeURIComponent(originalTransactionId)}?${query}`, {
      headers: { Authorization: `Bearer ${signAppStoreJwt()}` }, signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new AppError(502, `Apple history lookup failed: ${res.status}`);
    const body = await res.json() as { signedTransactions?: string[]; hasMore?: boolean; revision?: string };
    for (const signed of body.signedTransactions ?? []) {
      let tx: AppleTransactionPayload;
      try {
        tx = await verifyAppleJws(signed) as unknown as AppleTransactionPayload;
      } catch {
        throw new AppError(502, "Apple response signature could not be verified");
      }
      if (tx.originalTransactionId !== originalTransactionId || tx.bundleId !== env.APPLE_BUNDLE_ID || tx.productId !== productId
        || tx.expiresDate !== expiresAt.getTime() || appleStoreEnvironment(tx.environment, "sandbox") !== storeEnvironment) continue;
      found.push({ refunded: tx.revocationDate != null, ...carriedToken(tx.appAccountToken) });
    }
    if (!body.hasMore) return found;
    if (!body.revision) return null;
    query.set("revision", body.revision);
  }
  return null;
}

export async function verifyAppleReceipt(
  receipt: string,
  productId: string,
  options: VerifyAppleReceiptOptions = {},
): Promise<VerifiedReceipt> {
  const hasServerApi =
    !!env.APPLE_ISSUER_ID && !!env.APPLE_KEY_ID && !!env.APPLE_PRIVATE_KEY && !!env.APPLE_BUNDLE_ID;
  const hasLegacy = !!env.APPLE_SHARED_SECRET;

  if (!hasServerApi && !hasLegacy) {
    throw new AppError(
      503,
      "Apple receipt verification not configured. See docs/manual-tasks.md → Mobile IAP credentials.",
    );
  }

  if (hasServerApi) {
    // The "receipt" parameter is the StoreKit2 transactionId (or the
    // RevenueCat-forwarded equivalent). Apple recommends production
    // first, then sandbox on 404 — sandbox transactions live on the
    // sandbox base, and we don't always know which environment the
    // mobile build pointed at.
    let answeringBase: "production" | "sandbox" = "production";
    let resp = await callAppleSubscriptionApi(receipt, PRODUCTION_BASE, options.timeoutMs);
    if (!resp) {
      answeringBase = "sandbox";
      resp = await callAppleSubscriptionApi(receipt, SANDBOX_BASE, options.timeoutMs);
    }
    if (!resp || !resp.data || resp.data.length === 0) {
      throw new AppError(404, "Apple did not return a subscription record for that transaction");
    }

    // The mobile app could in theory ship a transactionId from a
    // different productId — verify the response actually matches the
    // tier the caller is requesting.
    const last = subscriptionAskedFor(resp, receipt, productId);
    if (!last) throw new AppError(404, "Apple subscription has no recent transactions");

    let tx: AppleTransactionPayload;
    let renewal: AppleRenewalPayload;
    if (options.verifySignature) {
      // BRA-297a: a right is only ever closed on a SIGNED answer (x5c chain to the Apple root + ES256 signature).
      try {
        tx = (await verifyAppleJws(last.signedTransactionInfo)) as unknown as AppleTransactionPayload;
        renewal = (await verifyAppleJws(last.signedRenewalInfo)) as unknown as AppleRenewalPayload;
      } catch (err) {
        if (err instanceof JwsVerificationError) throw new AppError(502, "Apple response signature could not be verified");
        throw err;
      }
    } else {
      tx = decodeJws(last.signedTransactionInfo) as unknown as AppleTransactionPayload;
      renewal = decodeJws(last.signedRenewalInfo) as unknown as AppleRenewalPayload;
    }

    if (tx.productId !== productId && !options.anyProduct) {
      throw new AppError(
        400,
        `Receipt productId (${tx.productId}) does not match requested productId (${productId})`,
      );
    }

    const expiresAt = new Date(tx.expiresDate ?? Date.now());
    const startedAt = new Date(tx.originalPurchaseDate);
    const groupSeats = groupSeatsOf(tx);
    // EK4-04: a seat given by somebody else's purchase belongs to that team and grants nothing by itself.
    const status = groupSeats?.assignedByGroup && teamSeatsEnabled() ? "revoked" : mapAppleStatus(last.status, expiresAt);
    const graceEnd =
      status === "in_grace_period" && typeof renewal.gracePeriodExpiresDate === "number"
        ? new Date(renewal.gracePeriodExpiresDate)
        : null;
    return {
      originalTransactionId: tx.originalTransactionId,
      status,
      ...(groupSeats ? { groupSeats } : {}),
      startedAt,
      expiresAt,
      ...(graceEnd && !Number.isNaN(graceEnd.getTime()) ? { gracePeriodExpiresAt: graceEnd } : {}),
      autoRenew: renewal.autoRenewStatus === 1,
      // the signed transaction's own environment wins; else the base that answered
      storeEnvironment: appleStoreEnvironment(tx.environment, answeringBase),
      ...carriedToken(tx.appAccountToken),
      ...(options.verifySignature && typeof tx.bundleId === "string" ? { bundleId: tx.bundleId } : {}),
      ...(options.anyProduct ? { productId: tx.productId } : {}),
    };
  }

  // Legacy /verifyReceipt path. The "receipt" parameter is a base64
  // receipt blob from `Bundle.main.appStoreReceiptURL`. Apple wants
  // production tried first, then sandbox on status 21007.
  const verify = async (base: string) => {
    const res = await fetch(`${base}/verifyReceipt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        "receipt-data": receipt,
        password: env.APPLE_SHARED_SECRET,
        "exclude-old-transactions": true,
      }),
    });
    return res.json() as Promise<{
      status: number;
      latest_receipt_info?: Array<{
        original_transaction_id: string;
        product_id: string;
        purchase_date_ms: string;
        original_purchase_date_ms?: string;
        expires_date_ms: string;
      }>;
      pending_renewal_info?: Array<{ auto_renew_status: string }>;
    }>;
  };

  let legacyBase: "production" | "sandbox" = "production";
  let body = await verify("https://buy.itunes.apple.com");
  if (body.status === 21007) {
    legacyBase = "sandbox";
    body = await verify("https://sandbox.itunes.apple.com");
  }
  if (body.status !== 0 || !body.latest_receipt_info?.length) {
    throw new AppError(400, `Apple verifyReceipt status ${body.status}`);
  }
  const latest = body.latest_receipt_info[body.latest_receipt_info.length - 1];
  if (latest.product_id !== productId) {
    throw new AppError(
      400,
      `Receipt productId (${latest.product_id}) does not match requested productId (${productId})`,
    );
  }
  const expiresAt = new Date(parseInt(latest.expires_date_ms, 10));
  const startedAt = new Date(parseInt(latest.purchase_date_ms, 10));
  const original = new Date(Number(latest.original_purchase_date_ms || NaN));
  const autoRenew = body.pending_renewal_info?.[0]?.auto_renew_status === "1";
  return {
    originalTransactionId: latest.original_transaction_id,
    status: expiresAt.getTime() > Date.now() ? "active" : "expired",
    startedAt,
    originalPurchaseAt: Number.isNaN(original.getTime()) ? null : original,
    expiresAt,
    autoRenew,
    // the legacy response carries no per-transaction environment here: the endpoint that answered (21007 -> sandbox)
    storeEnvironment: appleStoreEnvironment(undefined, legacyBase),
  };
}

/**
 * Verify an App Store Server Notifications V2 webhook payload. Apple
 * POSTs a signed JWS to our notify endpoint on every renewal /
 * cancellation / refund. The JWS structure mirrors the one returned by
 * the Server API, so we reuse decodeJws.
 *
 * Returns the canonicalised subscription state for the upsert path.
 */
export async function parseAppleNotification(
  signedPayload: string,
  opts?: VerifyJwsOptions,
): Promise<{
  notificationType: string;
  subtype?: string;
  originalTransactionId: string;
  productId: string;
  expiresAt: Date;
  status: VerifiedReceipt["status"];
  autoRenew: boolean;
  /** Apple's own per-delivery id (top-level `notificationUUID` in the
   * decoded payload) — the entitlement ledger's dedup key. NOT the same
   * thing as originalTransactionId (which identifies the SUBSCRIPTION,
   * not this delivery) — a redelivery of the same notification carries
   * the same notificationUUID, which is exactly what makes it dedupe. */
  notificationUUID: string;
  /** When Apple signed this notification — the ledger's ordering key.
   * Distinct from "when we received it", same principle as Stripe's
   * event.created. */
  signedDate: Date;
  /** EK4-04: UNCLAIM_SEATS only: the seats the App Store itself took back. */
  unclaimSeatIds?: string[];
}> {
  // FINDINGS C1 — this payload arrives at the UNAUTHENTICATED notify
  // endpoint, so we MUST verify Apple's signature (x5c chain → Apple Root
  // CA - G3) before trusting any field. Verify the outer JWS and each
  // nested signed blob; reject forged/replayed payloads with a 401.
  let payload: Record<string, unknown> & {
    notificationType?: string;
    subtype?: string;
    notificationUUID?: string;
    signedDate?: number;
    data?: {
      signedTransactionInfo?: string;
      signedRenewalInfo?: string;
      bundleId?: string;
      environment?: string;
      appAppleId?: number | string;
    };
    unclaimInfo?: {
      appAppleId?: number | string;
      bundleId?: string;
      environment?: string;
      originalTransactionId?: string;
      unclaimSeatIds?: unknown;
    };
  };
  try {
    payload = await verifyAppleJws(signedPayload, opts);
  } catch (err) {
    // A genuine chain outside its validity window is not a forgery: surface it as is (BRA-301 r2, class c).
    if (err instanceof JwsCertificateValidityError) throw err;
    if (err instanceof JwsVerificationError) {
      throw new AppError(401, `Apple notification signature invalid: ${err.message}`);
    }
    throw err;
  }
  // BRA-303: Apple's TEST notification (sent on request to check the endpoint) carries no transaction. It is signed
  // and fresh like any other, but there is nothing to apply: hand it back as a note the route acknowledges.
  if (payload.notificationType === "TEST") {
    assertAppleNotificationFresh(payload.signedDate, (opts?.now ?? new Date()).getTime(), env.APPLE_NOTIFY_MAX_AGE_HOURS);
    return {
      notificationType: "TEST",
      originalTransactionId: "",
      productId: "",
      expiresAt: new Date(0),
      status: "active",
      autoRenew: false,
      notificationUUID: String(payload.notificationUUID ?? ""),
      signedDate: new Date(payload.signedDate ?? Date.now()),
    };
  }
  // EK4-04: this type has `unclaimInfo` instead of `data` and no signed transaction. Same scope and age checks. It is
  // taken with Team seats off too: Apple only sends it about a seat we claimed while they were on, and never again.
  if (payload.notificationType === "UNCLAIM_SEATS") {
    const info = payload.unclaimInfo;
    assertAppleNotificationScope(
      {
        dataBundleId: info?.bundleId, dataEnvironment: info?.environment, dataAppAppleId: info?.appAppleId,
        txBundleId: info?.bundleId, txEnvironment: info?.environment,
      },
      {
        bundleId: env.APPLE_BUNDLE_ID,
        acceptedEnvironments: parseAcceptedEnvironments(env.APPLE_ASN_ACCEPTED_ENVIRONMENTS),
        appAppleId: env.APPLE_APP_APPLE_ID,
      },
    );
    assertAppleNotificationFresh(payload.signedDate, (opts?.now ?? new Date()).getTime(), env.APPLE_NOTIFY_MAX_AGE_HOURS);
    const ids = info?.unclaimSeatIds;
    if (!info?.originalTransactionId || !Array.isArray(ids) || !ids.length || !ids.every(id => typeof id === "string" && id)) {
      throw new AppError(400, "Apple notification missing the unclaimed seats");
    }
    return {
      notificationType: "UNCLAIM_SEATS", originalTransactionId: info.originalTransactionId, productId: "",
      expiresAt: new Date(0), status: "active", autoRenew: false,
      notificationUUID: String(payload.notificationUUID ?? ""), signedDate: new Date(payload.signedDate ?? Date.now()),
      unclaimSeatIds: ids as string[],
    };
  }
  const tx = payload.data?.signedTransactionInfo
    ? ((await verifyAppleJws(payload.data.signedTransactionInfo, opts)) as unknown as AppleTransactionPayload)
    : null;
  const renewal = payload.data?.signedRenewalInfo
    ? ((await verifyAppleJws(payload.data.signedRenewalInfo, opts)) as unknown as AppleRenewalPayload)
    : null;
  if (!tx) throw new AppError(400, "Apple notification missing transaction payload");
  // BRA-300 (A3): Apple's signature says "from Apple", not "for this app, from this environment". The bundle id
  // and environment of BOTH signed parts must match configuration before anything else is done with the payload.
  assertAppleNotificationScope(
    {
      dataBundleId: payload.data?.bundleId,
      dataEnvironment: payload.data?.environment,
      dataAppAppleId: payload.data?.appAppleId,
      txBundleId: tx.bundleId,
      txEnvironment: tx.environment,
    },
    {
      bundleId: env.APPLE_BUNDLE_ID,
      acceptedEnvironments: parseAcceptedEnvironments(env.APPLE_ASN_ACCEPTED_ENVIRONMENTS),
      appAppleId: env.APPLE_APP_APPLE_ID,
    },
  );
  // BRA-303: after the signature chain and the scope, the age of Apple's own signed clock reading.
  assertAppleNotificationFresh(payload.signedDate, (opts?.now ?? new Date()).getTime(), env.APPLE_NOTIFY_MAX_AGE_HOURS);

  const expiresAt = new Date(tx.expiresDate ?? Date.now());
  const notificationType = String(payload.notificationType ?? "UNKNOWN");
  let status: VerifiedReceipt["status"] = "active";
  if (notificationType === "EXPIRED" || notificationType === "GRACE_PERIOD_EXPIRED") status = "expired";
  else if (notificationType === "REFUND" || notificationType === "REVOKE") status = "revoked";
  else if (notificationType === "GRACE_PERIOD") status = "in_grace_period";

  return {
    notificationType,
    subtype: payload.subtype as string | undefined,
    originalTransactionId: tx.originalTransactionId,
    productId: tx.productId,
    expiresAt,
    status,
    autoRenew: renewal?.autoRenewStatus === 1,
    notificationUUID: String(payload.notificationUUID ?? ""),
    signedDate: new Date(payload.signedDate ?? Date.now()),
  };
}
