/**
 * BIL-08: what the steps of a run asked for on a computer, from `computerSteps` of GET /runs/:id. The server sends it only for a
 * run that has some, and never a text, a key, a point or a picture. Here is only what the page may show of it.
 */
const KINDS = ["click", "type", "key", "scroll", "look", "open"] as const;
/** The server's word for the end of a step -> its text under `app.computerSteps`. */
const RESULTS = { waiting: "waiting", done: "done", sent: "sent", failed: "failed", declined: "declined", expired: "expired", not_started: "notStarted", stopped: "stopped",
  unknown: "unknown", looked: "looked", opened: "opened", not_shown: "notShown", no_picture: "noPicture" } as const;

export type ComputerStepView = { id: string; step: string; kind: (typeof KINDS)[number]; app: string; characters: number; at: string; result: (typeof RESULTS)[keyof typeof RESULTS] };

export function computerSteps(run: unknown): { steps: ComputerStepView[]; cut: boolean } | null {
  const sent = (run as { computerSteps?: { steps?: unknown; cut?: unknown } } | null)?.computerSteps;
  if (!Array.isArray(sent?.steps)) return null;
  const steps = (sent.steps as Record<string, unknown>[]).flatMap((s) => {
    const kind = KINDS.find((k) => k === s?.kind);
    if (!kind) return [];
    // A word this page does not know says nothing about what happened.
    const result = Object.hasOwn(RESULTS, String(s.result)) ? RESULTS[s.result as keyof typeof RESULTS] : "unknown";
    return [{ id: String(s.id), step: String(s.step ?? ""), kind, app: String(s.app ?? ""), characters: Number(s.characters) || 0, at: String(s.at ?? ""), result }];
  });
  return steps.length ? { steps, cut: sent.cut === true } : null;
}
