/**
 * A closed account (the person is under 18) gets no session. Signing in answers ACCOUNT_CLOSED with a short pass
 * that opens two things only: download the own data and delete the account. The pass lives in component state,
 * never in the store or on disk, and never replaces a session.
 */
import { API_BASE, ApiRequestError } from "./api";
import { prepareExportPart, type ExportProgress } from "./personal-export";

export const ACCOUNT_CLOSED = "ACCOUNT_CLOSED";
/** A part holds 1,000 rows of each list. The limit only ends a loop with a server that never finishes. */
const MAX_PARTS = 1000;
/** The server hands out 20 further parts a minute; after that the download waits and goes on. */
const PAUSE_MS = 61_000;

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

async function nextPart(pass: string, cursor: string): Promise<unknown> {
  const ask = () => request(pass, "/users/me/export/page", { method: "POST", body: JSON.stringify({ cursor }) });
  try {
    return await ask();
  } catch (error) {
    if (!(error instanceof ApiRequestError) || error.status !== 429) throw error;
    await new Promise((done) => setTimeout(done, PAUSE_MS));
    return ask();
  }
}

type Lists = Record<string, unknown> & { subscription: { storeSubscriptions: unknown[] } };

/** Adds the lists of a further part to the first one. */
function append(whole: Lists, part: Lists) {
  for (const [key, rows] of Object.entries(part)) {
    const kept = whole[key];
    if (Array.isArray(kept) && Array.isArray(rows)) whole[key] = kept.concat(rows);
  }
  whole.subscription.storeSubscriptions = whole.subscription.storeSubscriptions.concat(part.subscription.storeSubscriptions);
}

/**
 * Downloads the data as ONE file, after the last part has arrived. A browser may hold back a second file without
 * telling the page, and the person deletes the account next. Throws, and saves nothing, unless it is complete.
 */
export async function downloadClosedAccountData(pass: string): Promise<void> {
  const { userId, tenantId } = owner(pass);
  let progress: ExportProgress | null = null;
  let whole: Lists | null = null;
  for (let page = 0; page < MAX_PARTS; page++) {
    const data: unknown = progress?.status === "more"
      ? await nextPart(pass, progress.cursor)
      : await request(pass, "/users/me/export?paged=1");
    const part = prepareExportPart(data, userId, tenantId, progress);
    const { exportLimits: _limits, ...rows } = part.payload as Record<string, unknown>;
    if (whole) append(whole, rows as Lists);
    else whole = rows as Lists;
    if (part.progress?.status === "complete") return save(part.filename.replace(/-part-\d+/, ""), whole);
    if (part.progress?.status !== "more") break;
    progress = part.progress;
  }
  throw new Error("Incomplete export");
}

/** True: "Sign in with Apple" was not ended for the person; they do it in their Apple account. */
export async function deleteClosedAccount(pass: string): Promise<boolean> {
  const done = await request(pass, "/users/me", { method: "DELETE", body: JSON.stringify({ confirm: "DELETE" }) });
  return (done as { appleAccessRemovalRequired?: unknown } | null)?.appleAccessRemovalRequired === true;
}

export const APPLE_ACCESS_REMOVAL_URL = "https://support.apple.com/102571";
