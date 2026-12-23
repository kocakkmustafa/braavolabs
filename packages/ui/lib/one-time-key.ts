/** A key for one action, so that the server can recognise the same request when it arrives twice. */
export const newOneTimeKey = (): string =>
  typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `k${Date.now()}${Math.random().toString(36).slice(2)}`;

const keys = new WeakMap<object, string>();

/**
 * The key of one draft: made at its first use and the same for as long as this draft object lives (a second press after a
 * clear refusal, a replay after a token refresh). A new draft is a new object and gets a new key, also with equal content.
 */
export function draftKey(draft: object): string {
  const known = keys.get(draft);
  if (known) return known;
  const key = newOneTimeKey();
  keys.set(draft, key);
  return key;
}
