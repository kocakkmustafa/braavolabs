/**
 * A closed account (the person is under 18) gets no session. Signing in answers ACCOUNT_CLOSED with a short pass
 * that opens two things only: download the own data and delete the account. The pass lives in component state,
 * never in the store or on disk, and never replaces a session.
 */
import { API_BASE, ApiRequestError } from "./api";
import { prepareExportPart, type ExportProgress } from "./personal-export";

export const ACCOUNT_CLOSED = "ACCOUNT_CLOSED";
/** 20 parts hold far more than the server keeps for one person; a server that never ends must not loop us. */
const MAX_PARTS = 20;

/** The pass inside an ACCOUNT_CLOSED refusal, or null for any other error. */
export function closedAccountPass(error: unknown): string | null {
  return error instanceof ApiRequestError && error.code === ACCOUNT_CLOSED ? error.closedAccountToken ?? null : null;
}

function owner(pass: string): { userId: string; tenantId: string } {
  const part = pass.split(".")[1]?.replace(/-/g, "+").replace(/_/g, "/") ?? "";
  const payload = JSON.parse(atob(part)) as { userId?: unknown; tenantId?: unknown };
  if (typeof payload.userId !== "string" || typeof payload.tenantId !== "string") throw new Error("Unreadable pass");
  return { userId: payload.userId, tenantId: payload.tenantId };
}

async function request(pass: string, path: string, init: RequestInit = {}): Promise<unknown> {
  const res = await fetch(`${API_BASE}${path}`, {
    ...init,
    cache: "no-store",
    redirect: "error",
    // No cookies: a session of somebody else in this browser must never answer for the closed account.
    credentials: "omit",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${pass}` },
  });
  if (!res.ok) throw new ApiRequestError(res.status, `API error: ${res.status}`);
  return res.json();
}

function save(filename: string, payload: unknown) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" }));
  const link = document.createElement("a");
  try {
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
  } finally {
    link.remove();
    URL.revokeObjectURL(url);
  }
}

/** Downloads every part, one file each. Throws unless the last part is reached. */
export async function downloadClosedAccountData(pass: string): Promise<void> {
  const { userId, tenantId } = owner(pass);
  let progress: ExportProgress | null = null;
  for (let page = 0; page < MAX_PARTS; page++) {
    const data: unknown = progress?.status === "more"
      ? await request(pass, "/users/me/export/page", { method: "POST", body: JSON.stringify({ cursor: progress.cursor }) })
      : await request(pass, "/users/me/export?paged=1");
    const part = prepareExportPart(data, userId, tenantId, progress);
    save(part.filename, part.payload);
    if (!part.progress || part.progress.status === "complete") return;
    if (part.progress.status !== "more") break;
    progress = part.progress;
  }
  throw new Error("Incomplete export");
}

export async function deleteClosedAccount(pass: string): Promise<void> {
  await request(pass, "/users/me", { method: "DELETE", body: JSON.stringify({ confirm: "DELETE" }) });
}
