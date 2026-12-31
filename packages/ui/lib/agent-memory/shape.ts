/** What every answer about agent memory is checked with before it reaches a screen. */
export const TYPES = ["SEMANTIC", "EPISODIC", "PROCEDURAL"] as const;
export type MemoryType = (typeof TYPES)[number];
export type Entry = Readonly<{ id: string; type: MemoryType; content: string; updatedAt: string }>;
export const LIMIT = 8000;
/** A longer entry never comes to an agent by itself (LONGEST in the server's memory/prompt-memory.ts); a search still finds it. */
export const AGENT_LIMIT = 10_000;

/** Broken halves of a character and marks that turn the reading direction: with them a text does not look like what it is. */
const HIDDEN = /[\u0000\ud800-\udfff\u202a-\u202e\u2066-\u2069]/u;
/** The text with every such mark written out, so that a yes is a yes to what is there. Nobody can send one from here. */
export const visible = (text: string): string =>
  text.replace(new RegExp(HIDDEN, "gu"), mark => `[U+${mark.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}]`);

export function exact(value: unknown, fields: string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === fields.length &&
    fields.every(field => Object.prototype.hasOwnProperty.call(value, field));
}
export const isId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{1,200}$/.test(value);
export const isType = (value: unknown): value is MemoryType => TYPES.includes(value as MemoryType);
export const isText = (value: unknown): value is string => typeof value === "string" && !!value.trim();
export const isStamp = (value: unknown): value is string =>
  typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
/** A text a person may send: readable, not empty and within the limit. It is never cut or trimmed for them. */
export const sendable = (value: unknown): value is string => isText(value) && !HIDDEN.test(value) && value.length <= LIMIT;

export function entry(raw: unknown): Entry {
  if (!exact(raw, ["id", "type", "content", "updatedAt"]) || !isId(raw.id) || !isType(raw.type) || !isText(raw.content) || !isStamp(raw.updatedAt)) {
    throw new Error("Unexpected memory entry");
  }
  return { id: raw.id, type: raw.type, content: raw.content, updatedAt: raw.updatedAt };
}

/** Why something did not go through, in a word the page has a sentence for. */
export type Failure = "noPrevious" | "useRequired" | "editPending" | "changed" | "failed";
export function failureOf(error: unknown): Failure {
  const { code, status } = (error ?? {}) as { code?: unknown; status?: unknown };
  return code === "MEMORY_USE_REQUIRED" ? "useRequired" : code === "MEMORY_EDIT_PENDING" ? "editPending" : status === 409 ? "changed" : "failed";
}
