import { spendN8nPermit } from "./n8n-approval";
/**
 * External-automation CONTROL plane.
 *
 * The poller only READS. This turns the same connections into a control plane:
 * trigger a run, pause/resume the automation, stop a live execution — across
 * n8n / Make / Zapier / generic from one pane. Every action is:
 *   - capability-gated  — we refuse what the platform's API can't actually do,
 *   - tenant-scoped     — the caller already proved ownership of the row,
 *   - audited           — written to activity_log (rule #9) on success AND
 *                          failure, since each is a real tool call (rule #1).
 *
 * n8n (and Make, except its trigger, with MAKE_RUN_AUTHORITY ON) requires a fresh run
 * approval. The direct route cannot obtain a permit.
 */
import { allowedTarget, usesWebhook, webhookAad, webhookCipher, webhookId } from "./webhook";
import { prisma } from "../../lib/db";
import { decrypt } from "../../lib/encryption";
import { logger } from "../../lib/logger";
import { runWithTenant } from "../../lib/tenant-context";
import { AppError } from "../../middleware/error";
import { ADAPTERS, credentialsAad } from "./poller";
import { assertPublicUrl, controlFailure, executionControlEnabled, needsPinnedApproval } from "./adapters/types";
import type {
  ControlFailure,
  ControlResult,
  ExternalActionType,
  ExternalCapabilities,
  ExternalWorkflowSummary,
} from "./adapters/types";

const NO_CAPS: ExternalCapabilities = {
  discover: false,
  trigger: false,
  pauseResume: false,
  stopExecution: false,
};

/** What can be controlled on a platform — drives the UI buttons + the gate. */
export function capabilitiesFor(platform: string): ExternalCapabilities {
  if (usesWebhook(platform)) return { ...NO_CAPS, discover: true, trigger: true };
  return ADAPTERS[platform]?.capabilities ?? NO_CAPS;
}

interface ControllableConnection {
  id: string;
  tenantId: string;
  platform: string;
  baseUrl: string;
  enabled?: boolean;
  encryptedCredentials: string;
}

/** Decrypt the connection's credential just-in-time, or fail loudly. */
function decryptKey(conn: ControllableConnection): string {
  try {
    return decrypt(conn.encryptedCredentials, credentialsAad(conn.tenantId, conn.id));
  } catch {
    throw new AppError(502, "Credential decryption failed");
  }
}

/** List the automations on a connected platform (discover capability). */
export async function listExternalWorkflows(
  conn: ControllableConnection,
): Promise<ExternalWorkflowSummary[]> {
  if (usesWebhook(conn.platform)) {
    const id = webhookId(conn);
    return id ? [{ id, name: "Webhook", active: true }] : [];
  }
  const adapter = ADAPTERS[conn.platform];
  if (!adapter?.capabilities.discover || !adapter.discoverWorkflows) {
    throw new AppError(400, `${conn.platform} does not support listing automations`);
  }
  const apiKey = decryptKey(conn);
  try {
    return await runWithTenant(conn.tenantId, () => adapter.discoverWorkflows!({ baseUrl: conn.baseUrl, apiKey, cursor: null }));
  } catch (err) {
    throw new AppError(502, `Discover failed: ${(err as Error).message.slice(0, 300)}`);
  }
}

const FAILURE_CODES: Record<ControlFailure, string> = {
  REFUSED: "CONTROL_REFUSED", NOT_REACHED: "CONTROL_NOT_REACHED", UNKNOWN: "CONTROL_OUTCOME_UNKNOWN",
};

/** What an error thrown after `beforeSend` returned says about the action. Unmarked errors prove nothing: UNKNOWN. */
export function controlFailureOf(err: unknown): ControlFailure {
  const code = err instanceof AppError ? err.code : undefined;
  return code === FAILURE_CODES.REFUSED ? "REFUSED" : code === FAILURE_CODES.NOT_REACHED ? "NOT_REACHED" : "UNKNOWN";
}

/**
 * Run a control action against the connected platform and audit it.
 * `targetId` is platform-specific (workflow/scenario id, execution id, or — for
 * GENERIC trigger — an opaque webhook id).
 */
export async function runControlAction(args: {
  conn: ControllableConnection;
  actor: string;
  type: ExternalActionType;
  targetId: string;
  /**
   * Runs once, after the target, credential and destination checks, directly
   * before the adapter is called: the approval is spent here (ENT-10), so a
   * refusal of any earlier check leaves it unspent. Returns the single-use
   * permit of a pinned control. A rejection stops the request and means that
   * nothing was sent; for a later failure see `controlFailureOf`.
   */
  beforeSend?: () => Promise<object | undefined>;
}): Promise<ControlResult> {
  const { conn, actor, type, targetId } = args;
  // OTO-03: RETRY and STOP act on one execution and are never direct: only a
  // spent approval permit of exactly that action can reach the provider. Refused
  // here, before the credential is read, when no approval can be spent.
  // (A STOP on another platform keeps its earlier capability refusal below.)
  if ((type === "RETRY" || (type === "STOP" && conn.platform === "N8N")) && !executionControlEnabled(conn.platform)) {
    throw new AppError(403, "Fresh approval required");
  }
  const pinned = needsPinnedApproval(conn.platform, type);
  if (pinned && !args.beforeSend) throw new AppError(403, "Fresh approval required");
  const adapter = ADAPTERS[conn.platform];
  if (!adapter) throw new AppError(400, `No adapter for platform ${conn.platform}`);
  const caps = adapter.capabilities;
  if (!allowedTarget(conn, type, targetId)) throw new AppError(400, "Invalid control target");
  const webhook = usesWebhook(conn.platform);
  let destination = targetId;

  // Map action → required capability + bound executor. Refuse anything the
  // platform can't actually back (honest control surface).
  let exec: (() => Promise<ControlResult>) | null = null;
  const cfg = { baseUrl: conn.baseUrl, apiKey: "", cursor: null as string | null };
  if (type === "TRIGGER" && caps.trigger && adapter.triggerWorkflow) {
    exec = () => adapter.triggerWorkflow!(cfg, destination);
  } else if (type === "PAUSE" && caps.pauseResume && adapter.setActive) {
    exec = () => adapter.setActive!(cfg, targetId, false);
  } else if (type === "RESUME" && caps.pauseResume && adapter.setActive) {
    exec = () => adapter.setActive!(cfg, targetId, true);
  } else if (type === "STOP" && caps.stopExecution && adapter.stopExecution) {
    exec = () => adapter.stopExecution!(cfg, targetId);
  } else if (type === "RETRY" && caps.retryExecution && adapter.retryExecution) {
    exec = () => adapter.retryExecution!(cfg, targetId);
  }
  if (!exec) throw new AppError(400, `${conn.platform} does not support ${type}`);

  if (webhook) {
    try {
      destination = decrypt(webhookCipher(conn.encryptedCredentials)!, webhookAad(conn));
    } catch {
      throw new AppError(502, "Webhook unavailable");
    }
  } else {
    cfg.apiKey = decryptKey(conn);
  }

  // The adapter repeats this check (and the fetch pins the address); here it
  // tells a refused or unresolvable destination apart from a failed request.
  try {
    await assertPublicUrl(webhook ? destination : conn.baseUrl);
  } catch (err) {
    const message = webhook ? "Webhook unavailable" : (err as Error).message.slice(0, 300);
    await tryAudit(conn, actor, type, targetId, false, message);
    throw new AppError(502, message);
  }

  if (type === "RETRY" || (type === "STOP" && pinned)) await sameExecution(conn, type, targetId, () => adapter.readExecution!(cfg, targetId));

  const permit = await args.beforeSend?.();
  if ((pinned || permit) && !spendN8nPermit(permit, conn, actor, type, targetId)) {
    throw new AppError(403, "Fresh approval required", undefined, FAILURE_CODES.NOT_REACHED);
  }
  let result: ControlResult;
  try {
    const response = await runWithTenant(conn.tenantId, exec);
    result = webhook ? { ok: true, detail: "Webhook triggered" } : response;
  } catch (err) {
    const message = webhook ? "Webhook unavailable" : (err as Error).message.slice(0, 300);
    const failure = controlFailure(err);
    await tryAudit(conn, actor, type, targetId, false, message, failure);
    throw new AppError(502, failure === "UNKNOWN"
      ? `No clear answer from the platform for ${type} (${message}). It may have run; check the platform before trying again`
      : `${type} failed: ${message}`, undefined, FAILURE_CODES[failure]);
  }
  // The platform accepted the action. A lost audit row must not turn that into
  // a provider failure: the caller would try the same action again.
  if (await tryAudit(conn, actor, type, targetId, true, result.detail)) return result;
  return { ...result, detail: `${result.detail ?? "ok"} (the activity log entry could not be saved)` };
}

/**
 * OTO-03: the mirror is only as new as the last poll. Before the approval is spent the platform itself must still call
 * this execution failed (RETRY) or running (STOP), of the workflow we know it under (the database never lets that id
 * change; a platform that was reset gives old numbers to other executions), and for a retry not yet repeated with
 * success. No answer is no proof: nothing is sent.
 */
async function sameExecution(
  conn: ControllableConnection,
  type: "RETRY" | "STOP",
  targetId: string,
  read: () => Promise<{ workflowId?: string; status: string; retried?: boolean }>,
): Promise<void> {
  const known = await prisma.externalRun.findFirst({
    where: { connectionId: conn.id, externalId: targetId, connection: { tenantId: conn.tenantId } },
    select: { workflowId: true },
  });
  if (!known || (!known.workflowId && type === "RETRY")) throw new AppError(409, "The workflow of this execution is not known");
  let live;
  try {
    live = await read();
  } catch (err) {
    throw new AppError(502, `The execution could not be checked (${(err as Error).message.slice(0, 200)})`);
  }
  if (known.workflowId && live.workflowId !== known.workflowId) throw new AppError(409, "The execution belongs to another workflow");
  if (type === "STOP") {
    if (live.status !== "RUNNING") throw new AppError(409, "The execution is no longer running");
    return;
  }
  if (live.status !== "FAILED") throw new AppError(409, "The execution is no longer failed");
  if (live.retried) throw new AppError(409, "The execution was already repeated with success");
}

/** False when the audit row could not be written; the outcome then goes to the server log. */
async function tryAudit(...entry: Parameters<typeof writeAudit>): Promise<boolean> {
  try {
    await writeAudit(...entry);
    return true;
  } catch (err) {
    const [conn, actor, type, targetId, ok] = entry;
    logger.error({ tenantId: conn.tenantId, connectionId: conn.id, actor, type, targetId, ok, err: (err as Error)?.name },
      "External control audit row could not be written");
    return false;
  }
}

async function writeAudit(
  conn: ControllableConnection,
  actor: string,
  type: ExternalActionType,
  targetId: string,
  ok: boolean,
  detail?: string,
  failure?: ControlFailure,
): Promise<void> {
  await prisma.activityLog.create({
    data: {
      tenantId: conn.tenantId,
      actor,
      action: `external.control.${type.toLowerCase()}`,
      resource: "external_connection",
      resourceId: conn.id,
      details: { platform: conn.platform, type, targetId, ok, detail, ...(failure ? { outcome: failure } : {}) },
    },
  });
}
