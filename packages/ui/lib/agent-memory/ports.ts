/** The connection of the memory screens to the API: one sign-in, no cache, no second try of a decision. */
import { apiFetch } from "../../lib/api";
import { captureAuthSession, isAuthSessionCurrent } from "../../lib/store";
import type { CandidatePort } from "./candidates";
import type { Ask, CapturePort } from "./capture";
import { NO_OPTIONS, noQuestion, parseOptions, type MemoryOptions } from "./options";
import type { Decision, Proof } from "./review";
import type { SavedPort } from "./reader";
import type { RolePort } from "./roles";

type Request = (path: string, signal: AbortSignal, body?: object) => Promise<unknown>;

export function memoryConnection(companyId: string) {
  const session = captureAuthSession();
  const query = `?companyId=${encodeURIComponent(companyId)}`;
  const path = (id: string) => `/memory/${encodeURIComponent(id)}`;
  const page = (cursor: string | null) => query + (cursor ? `&cursor=${encodeURIComponent(cursor)}` : "");
  const valid = () => isAuthSessionCurrent(session);
  // The token is renewed while a page is open; the sign-in stays the same.
  const request: Request = (to, signal, body) => {
    if (!valid()) return Promise.reject(new Error("Signed in anew"));
    return apiFetch<unknown>(to, { token: captureAuthSession().token ?? "", signal, cache: "no-store", ...(body ? { method: "POST", body: JSON.stringify(body) } : {}) });
  };
  const preview = (id: string, signal: AbortSignal) => request(`${path(id)}/consent`, signal, { companyId, action: "PREVIEW" });
  const decide = (id: string, proof: Proof, action: Decision, signal: AbortSignal) =>
    request(`${path(id)}/consent`, signal, { ...proof, companyId, action, confirmed: true });
  const options = (signal: AbortSignal, runId?: string): Promise<MemoryOptions> =>
    request(`/memory/options${query}${runId ? `&runId=${encodeURIComponent(runId)}` : ""}`, signal).then(raw => parseOptions(raw, companyId));
  return {
    valid,
    options: (signal: AbortSignal) => options(signal).catch(() => NO_OPTIONS),
    /** What a run asks now; null: no answer, and nobody knows. */
    asks: (signal: AbortSignal, runId: string): Promise<readonly Ask[] | null> => options(signal, runId).then(({ asks }) => asks, noQuestion),
    saved: ({ edit, recovery }: Pick<MemoryOptions, "edit" | "recovery">): SavedPort => ({
      list: signal => request(`/memory${query}&status=APPROVED`, signal),
      detail: (id, signal) => request(path(id) + query, signal),
      ...(edit ? { edits: {
        preview, decide,
        edit: (id, body, signal) => request(`${path(id)}/edit`, signal, body),
        ...(recovery ? { recovery: {
          pending: (cursor, signal) => request(`/memory/edits/pending${page(cursor)}`, signal),
          previous: (id, signal) => request(`${path(id)}/edit${query}`, signal),
        } } : {}),
      } } : {}),
    }),
    candidates: { preview, decide, page: (cursor, signal) => request(`/memory/candidates/pending${page(cursor)}`, signal) } satisfies CandidatePort as CandidatePort,
    roles: {
      read: (id, signal) => request(`${path(id)}/roles${query}`, signal),
      change: (id, body, signal) => request(`${path(id)}/roles`, signal, body),
    } satisfies RolePort as RolePort,
    capture: {
      consent: (body, signal) => request("/memory/capture-consent", signal, body),
      store: (body, signal) => request("/memory", signal, body),
    } satisfies CapturePort as CapturePort,
  };
}
export type MemoryConnection = ReturnType<typeof memoryConnection>;
