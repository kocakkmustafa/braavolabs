/**
 * Client-side ("send") redaction profile. The local surfaces (CLI, desktop) scan outbound text before
 * it leaves the machine; the server (`redact()` in relay-protocol.ts) scans again as a second line.
 * The client profile is DELIBERATELY stricter in one place: its opaque-run pattern also covers the
 * standard base64 alphabet (`+`, `/`, `=`), so a base64-encoded secret does not split into sub-32
 * alnum runs and slip through (adversarial review P2-1, carried by the CLI and desktop mirrors).
 * The server pattern is not widened because it also guards `cwd`/`label`/phone `steer` text, where
 * long paths and URLs must stay readable. The vectors pin both profiles (`redactText[].server|client`).
 *
 * Decision pending (Yönetim/Orchestration): keep two profiles, or widen the server. Until then this
 * file is the reference for the client profile; CLI and desktop copies must match it.
 */
const CLIENT_PATTERNS: RegExp[] = [
  /sk-[A-Za-z0-9_-]{10,}/g,
  /Bearer\s+[A-Za-z0-9._-]{10,}/gi,
  /(?<![A-Za-z0-9+/=._-])[A-Za-z0-9+/=._-]{32,}(?![A-Za-z0-9+/=._-])/g,
];

export function redactClient(text: string): string {
  let out = text;
  for (const pattern of CLIENT_PATTERNS) {
    out = out.replace(pattern, "«redacted»");
  }
  return out;
}
