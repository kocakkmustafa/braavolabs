/**
 * KOD-02: what a person can read of a waiting approval. One rule for every web approval, the same as on the phone
 * (mobile `lib/inboxModel.ts`): nobody approves content of which only the beginning is here, and an input value that the
 * server keeps to itself is named, never shown. Rejecting is always possible.
 */
export interface ReadableApproval {
  type?: string | null;
  details?: unknown;
  artifact?: { title?: string; body: string; source?: string; guessed?: boolean; cut?: boolean; changed?: boolean; shows?: string[] } | null;
  /** The agent's own words of a sandbox escape. */
  additionalText?: unknown;
  /** The question itself is longer than what the server sends. */
  descriptionCut?: unknown;
}
type Artifact = NonNullable<ReadableApproval["artifact"]>;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Only a recent draft that nothing ties to the approval. An older server says it by the source alone. */
export const isGuessed = (artifact: Pick<Artifact, "guessed" | "source">): boolean => !!artifact.guessed || artifact.source === "draft";

/** The content of the approval itself, or null. */
export const ownContent = <A extends Pick<Artifact, "guessed" | "source">>(artifact: A | null | undefined): A | null =>
  artifact && !isGuessed(artifact) ? artifact : null;

/** The input fields whose values the server keeps to itself; `more`: how many it does not even name. Null: none. */
export function hiddenFields(a: ReadableApproval): { names: string[]; more: number } | null {
  if (!isObj(a.details)) return null;
  const structured = a.details.dataTransferStructured;
  const raw = isObj(structured) && structured.kind === "input_fields" && Array.isArray(structured.fields) ? structured.fields : [];
  const named = raw.filter((field): field is string => typeof field === "string" && field.length > 0);
  const own = ownContent(a.artifact);
  // An older server does not say which fields it took. With two of a kind it can be either: then neither counts as shown.
  const first = (fields: string[]) => { const found = fields.filter((field) => named.includes(field)); return found.length === 1 ? found[0]! : ""; };
  const shown = !own ? [] : Array.isArray(own.shows) ? own.shows
    : [own.title ? first(["subject", "title"]) : "", first(["body", "content", "message", "post", "text", "prompt", "draftBody"])];
  const names = named.filter((field) => !shown.includes(field));
  // A field that is shown but not named was counted with the unnamed ones.
  const more = typeof a.details.unlistedFields === "number" ? a.details.unlistedFields - shown.filter((field) => field && !named.includes(field)).length : 0;
  return names.length || more > 0 ? { names, more: Math.max(0, more) } : null;
}

const cutBehind = (value: unknown, length: number) => typeof value === "string" && value.length > length && value.endsWith("…");

/** Something of what would be approved is not here: no yes is offered. An older server only ends a text with a sign, behind a fixed length. */
export function contentCut(a: ReadableApproval): boolean {
  if (a.descriptionCut) return true;
  // What an escape would reach is not here at all: a stored target that the server could not read.
  if (a.type === "SANDBOX_ESCAPE" && !escapeTexts(a).target) return true;
  if (cutBehind(a.additionalText, 2_000) || (typeof a.additionalText === "string" && a.additionalText.length === 200)) return true;
  const own = ownContent(a.artifact);
  return !!own && (!!own.cut || !!own.changed || (!own.shows && (cutBehind(own.body, 8_000) || cutBehind(own.title, 300))));
}

/** What a sandbox escape reaches, in full, and the words the agent added: the description carries only a shortened line. */
export function escapeTexts(a: ReadableApproval): { target: string | null; agentText: string | null } {
  const structured = isObj(a.details) ? a.details.dataTransferStructured : null;
  const text = (v: unknown) => (typeof v === "string" && v.length > 0 ? v : null);
  return { target: isObj(structured) && structured.kind === "sandbox_escape" ? text(structured.target) : null, agentText: text(a.additionalText) };
}

/** The whole question of an agent on the run page: the description holds only its first 2,000 characters. */
export function wholeQuestion(a: { description?: string | null; metadata?: unknown }): string | undefined {
  const question = isObj(a.metadata) ? a.metadata.question : null;
  const start = a.description ?? "";
  return typeof question === "string" && question.length > start.length && question.startsWith(start) ? question : a.description ?? undefined;
}
