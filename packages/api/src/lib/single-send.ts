// MAL-01: a single-use capability for exactly one wire request.
//
// With PROVIDER_SPEND_CAP on, chatCompletion refuses every cloud request
// unless it carries a token minted here for that one request. The token is
// consumed on first use, and a request carrying one runs with every transport
// retry disabled (SDK and our own loop), so one approved call can never become
// several provider requests. Minting is server-only: never from a request
// body, tool input or model output.
const live = new WeakSet<object>();
/** Tokens whose request reached the network layer (or may have). */
const wired = new WeakSet<object>();

export type SingleSend = Readonly<{ kind: "single-send.v1" }>;

export function mintSingleSend(): SingleSend {
  const token = Object.freeze({ kind: "single-send.v1" as const });
  live.add(token);
  return token;
}

/** Called by the transport immediately before the network request. */
export function markWire(token: unknown): void {
  if (typeof token === "object" && token !== null) wired.add(token);
}

/** Only for a request the egress rules refused before anything was sent (isDeniedBeforeSend). */
export function unmarkWire(token: unknown): void {
  if (typeof token === "object" && token !== null) wired.delete(token);
}

/** False only when the token's request provably never reached the network layer. */
export function reachedWire(token: unknown): boolean {
  return typeof token !== "object" || token === null || wired.has(token);
}

/** True exactly once per minted token. */
export function consumeSingleSend(token: unknown): boolean {
  if (typeof token !== "object" || token === null || !live.has(token)) return false;
  live.delete(token);
  return true;
}
