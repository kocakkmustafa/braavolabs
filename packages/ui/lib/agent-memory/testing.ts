/** Invented answers of the API for the tests of the memory screens. No live service, no real text. */
import type { EditView } from "./edit";
import type { SavedView } from "./reader";

export const companyId = "c_demo";
export const parent = { id: "m_demo", type: "SEMANTIC", updatedAt: "2026-12-18T00:00:00.000Z", content: "Synthetic note" } as const;
export const proposal = { version: "memory-edit.v1", id: parent.id, candidateId: "p_demo", status: "CANDIDATE" };
export const serverNowMs = Date.parse(parent.updatedAt) + 10_000;
/** What the server shows of a correction. It is good for one second here. */
export const proof = {
  version: "memory-replacement.v1", serverNowMs, expiresAtMs: serverNowMs + 1000, review: "a".repeat(64),
  replaces: { id: parent.id, updatedAt: parent.updatedAt },
  item: { id: proposal.candidateId, type: parent.type, companyId, updatedAt: new Date(serverNowMs).toISOString(), confidence: 0.5, content: "New text" },
};
export function stageOf<K extends EditView["stage"]>(view: SavedView, name: K) {
  if (view.state !== "detail" || view.editor?.stage !== name) throw new Error(`Expected ${name}, got ${view.state === "detail" ? view.editor?.stage : view.state}`);
  return view.editor as Extract<EditView, { stage: K }>;
}
