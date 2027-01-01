import { onlyNoOf } from "./approvalOpen";
import { mediaIdOf } from "./kept-media";
/**
 * KOD-02: what a person can read of a waiting approval. One rule for every web approval, the same as on the phone
 * (mobile `lib/inboxModel.ts`): nobody approves content of which only the beginning is here, and an input value that the
 * server keeps to itself is named, never shown. Rejecting is always possible.
 */
export interface ReadableApproval {
  type?: string | null;
  details?: unknown;
  artifact?: { title?: string; body: string; source?: string; guessed?: boolean; cut?: boolean; changed?: boolean; shows?: string[]; mediaId?: string } | null;
  /** The agent's own words of a sandbox escape. */
  additionalText?: unknown;
  /** The question itself is longer than what the server sends. */
  descriptionCut?: unknown;
  /** OTO-02: who asks and what, when it is a program outside and no agent. */
  outsideAsk?: unknown;
  /** OTO-02 (`lib/approvalOpen.ts`): the server said that only a no is possible now, and why. */
  onlyNo?: string;
  /** The same was approved before, by a person or device that may not approve any more; the server says so and nothing was done. */
  askedAgain?: unknown;
  metadata?: unknown;
  amountUsd?: unknown;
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
  const shown = !own ? [] : Array.isArray(own.shows) ? [...own.shows]
    : [own.title ? first(["subject", "title"]) : "", first(["body", "content", "message", "post", "text", "prompt", "draftBody"])];
  // The kept picture or video is drawn on the card (KeptMedia.tsx).
  if (mediaIdOf(own)) shown.push("mediaId");
  const names = named.filter((field) => !shown.includes(field));
  // A field that is shown but not named was counted with the unnamed ones.
  const more = typeof a.details.unlistedFields === "number" ? a.details.unlistedFields - shown.filter((field) => field && !named.includes(field)).length : 0;
  return names.length || more > 0 ? { names, more: Math.max(0, more) } : null;
}

/** A connector action with a price: an outside service does it and sends the bill, so the approved amount is not a limit for that service. */
export function outsideBills(a: ReadableApproval): boolean {
  const tool = isObj(a.metadata) ? a.metadata.toolName : null;
  // An amount that cannot be read is no reason to leave the sentence out.
  return typeof tool === "string" && tool.startsWith("mcp_") && a.amountUsd !== null && a.amountUsd !== undefined && Number(a.amountUsd) !== 0;
}

const cutBehind = (value: unknown, length: number) => typeof value === "string" && value.length > length && value.endsWith("…");

/** Something of what would be approved is not here: no yes is offered. An older server only ends a text with a sign, behind a fixed length. */
export function contentCut(a: ReadableApproval): boolean {
  if (onlyNoOf(a as { id?: unknown; onlyNo?: string }) || a.descriptionCut) return true;
  // What an escape would reach is not here at all: a stored target that the server could not read.
  if (a.type === "SANDBOX_ESCAPE" && !escapeTexts(a).target) return true;
  // An outside program that asks without its name or its words: nobody knows what the yes would be to.
  if (a.type === "OUTSIDE_ASK" && !outsideAsk(a)) return true;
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

/** Asked again because the earlier yes fell with the right to give it. A reason this version does not know is not guessed. */
export const yesFell = (a: ReadableApproval): boolean => a.askedAgain === "approver_right_lost";

/** Resuming a Make scenario where the server says that it cannot be undone (the start may run it at once). */
export function makeResumeForGood(a: Described & { details?: unknown }): boolean {
  const control = externalControl(a);
  return control?.platform === "Make" && control.action === "RESUME" && isObj(a.details) && a.details.reversible === false;
}

/** Platform names are not translated. */
const PLATFORMS: Record<string, string> = { N8N: "n8n", MAKE: "Make", ZAPIER: "Zapier", GENERIC: "REST" };

/** The program took its ask back: nobody decided it, whatever the row's status says. */
export const askTakenBack = (a: ReadableApproval): boolean =>
  a.type === "OUTSIDE_ASK" && isObj(a.outsideAsk) && a.outsideAsk.withdrawn === true;

/** OTO-02: the outside program that asks, and its own words. Null for every approval of an agent. */
export function outsideAsk(a: ReadableApproval): { program: string; platform: string; text: string } | null {
  if (a.type !== "OUTSIDE_ASK" || !isObj(a.outsideAsk)) return null;
  const { program, platform, text } = a.outsideAsk;
  if (typeof program !== "string" || !program || typeof platform !== "string" || typeof text !== "string" || !text) return null;
  return { program, platform: PLATFORMS[platform] ?? platform, text };
}

type Described = ReadableApproval & { description?: string | null };
type Say = (key: string, values?: Record<string, string>) => string;

const CONTROL_TITLES: Record<string, string> = { PAUSE: "askPause", RESUME: "askResume", RETRY: "askRetry", STOP: "askStop", TRIGGER: "askTrigger" };

/** The ids behind a name that somebody gave: two connections can have the same name. */
function idsOf(a: ReadableApproval): string {
  const s = isObj(a.details) ? a.details.dataTransferStructured : null;
  return isObj(s) && s.kind === "external_control" ? [s.connectionId, s.targetId].filter((id) => typeof id === "string" && id).map((id) => ` · ${id}`).join("") : "";
}

/**
 * ENT-10: what the server's line of an n8n or Make control says ("PAUSE N8N · connection · target · run", "PAUSE MAKE
 * webhook id", 'PAUSE MAKE automation "name"'). Null for every other approval and for a form this version does not know:
 * then the line itself is shown.
 */
export function externalControl(a: Described): { action: string; platform: string; target: string; webhook: boolean } | null {
  if (a.type !== "EXTERNAL_CONTROL" || typeof a.description !== "string") return null;
  const [, action, platform, rest] = /^([A-Z]+) ([A-Z0-9]+) (.+)$/s.exec(a.description) ?? [];
  if (!rest || !Object.hasOwn(CONTROL_TITLES, action!) || !Object.hasOwn(PLATFORMS, platform!)) return null;
  const label = /^automation (".+")$/s.exec(rest)?.[1];
  const target = /^· (.+ · .+) · [^·]+$/s.exec(rest)?.[1] ?? /^webhook (.+)$/s.exec(rest)?.[1] ?? (label && label + idsOf(a));
  return target ? { action: action!, platform: PLATFORMS[platform!]!, target, webhook: rest.startsWith("webhook ") } : null;
}

/** The title that this app writes itself, or null: then the approval carries its own. The words of an outside program are never the title: they stand below, marked as its own. */
export function titleInWords(a: Described, t: Say): string | null {
  const outside = outsideAsk(a);
  if (outside) return t("app.approvals.reading.outsideTitle", { program: outside.program });
  // The server sends the same English words for every site question and does not say which site it is about.
  if (a.type === "SITE_PERMISSION") return t("app.approvals.reading.siteTitle");
  const control = externalControl(a);
  if (!control) return null;
  return `${t(`app.connections.${control.action === "TRIGGER" && control.webhook ? "askTriggerWebhook" : CONTROL_TITLES[control.action]}`)} · ${control.platform}`;
}

/** The same where the title stands alone, without the card that names the target: two controls must not read alike. */
export function lineInWords(a: Described, t: Say): string | null {
  return [titleInWords(a, t), externalControl(a)?.target].filter(Boolean).join(" · ") || null;
}

/** The title of an approval. */
export const approvalTitle = (a: Described, t: Say): string => titleInWords(a, t) ?? a.description ?? "";
