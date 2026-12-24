/**
 * KOD-02: all of a draft, as the phone shows it (mobile `lib/draftPresentation.ts`). `text`: the message with its hashtags.
 * `tags`: tags of which one or more are stored without a "#", as they are stored. `rest`: every other field, and a value of
 * another shape, as exact JSON.
 */
export function draftContent(content: unknown): { text: string | null; tags?: string; rest: string | null } {
  const json = (value: unknown) => JSON.stringify(value, null, 2) ?? null;
  if (content === null || content === undefined) return { text: null, rest: null };
  if (typeof content === "string" && content) return { text: content, rest: null };
  if (typeof content !== "object" || Array.isArray(content)) return { text: null, rest: json(content) };
  const rest = { ...content } as Record<string, unknown>;
  const lines: string[] = [];
  if (typeof rest.body === "string" && rest.body) { lines.push(rest.body); delete rest.body; }
  // Written as they are stored; tags that would not read as such (a space in one, another shape) stay in the JSON.
  const stored = rest.hashtags;
  const tags = Array.isArray(stored) && stored.every((tag) => typeof tag === "string" && /^\S{1,65}$/u.test(tag)) ? stored.join(" ") : null;
  if (tags !== null) delete rest.hashtags;
  const signed = tags !== null && (stored as string[]).every((tag) => /^#[^#]+$/u.test(tag));
  if (tags && signed) lines.push(tags);
  return { text: lines.join("\n") || null, ...(tags && !signed ? { tags } : {}), rest: Object.keys(rest).length ? json(rest) : null };
}

/** What was stored beside the content, and a time the page cannot draw as one. Null: nothing. */
export function draftExtras({ scheduledAt, metadata }: { scheduledAt?: unknown; metadata?: unknown }): string | null {
  const time = scheduledAt && !(typeof scheduledAt === "string" && Number.isFinite(Date.parse(scheduledAt))) ? scheduledAt : null;
  const empty = metadata === null || metadata === undefined || (typeof metadata === "object" && Object.keys(metadata).length === 0);
  const extras = { ...(time ? { scheduledAt: time } : {}), ...(empty ? {} : { metadata }) };
  return Object.keys(extras).length ? JSON.stringify(extras, null, 2) : null;
}

/**
 * A draft on the page. `simple`: it is nothing but its text, which then stands there in full. Everything else (recipient,
 * subject, stored data) opens on request, and nobody approves before it was open. `version`: what was opened; a draft that
 * changed meanwhile is opened again.
 */
export function readDraft(draft: { id?: string; content?: unknown; scheduledAt?: unknown; metadata?: unknown; updatedAt?: unknown }) {
  const { text, tags, rest } = draftContent(draft.content);
  const extras = draftExtras(draft);
  return { text, tags: tags ?? null, rest, extras, simple: !tags && !rest && !extras,
    version: JSON.stringify([draft.id, text, tags, rest, extras, draft.updatedAt]) };
}
