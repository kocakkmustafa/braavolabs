/**
 * Keys and passwords do not travel in an export (EKP-10). What a model wrote, what a tool returned and what somebody typed
 * can hold one, so every text goes through here on its way into the file.
 *
 * The patterns are those of the chat (modules/run/chat.ts). Its texts are 4000 characters at most, the texts here have no
 * limit, so the three patterns whose time grows with the square of the length are replaced by linear ones.
 * It masks what looks like a secret, also when it is none. It cannot know a password written as an ordinary word.
 */
import { isSecretKey, MASK } from "../modules/automation-importer/mask-secrets";
import { LONG_TEXT_UNSAFE, SECRET_PATTERNS } from "../modules/run/chat";

const DEPTH = 64;
const shared = SECRET_PATTERNS.filter(p => !LONG_TEXT_UNSAFE.includes(p)).map(p => new RegExp(p.source, p.flags + "g"));

/** Forms that a file of results holds and a typed chat hardly does: a login in a header, and JSON inside JSON. */
const own = [
  /\b(Authorization["'\\]{0,16}\s{0,8}[:=]\s{0,8}["'\\]{0,16}Basic\s{1,8})[A-Za-z0-9+/_=-]{4,}/gi,
  /(?<![A-Za-z0-9])([A-Za-z0-9_-]{0,40}(?:api[_-]?key|secret|token|password|passwd)[A-Za-z0-9_-]{0,20}\\{1,15}["']\s{0,8}:\s{0,8}\\{1,15}["'])[^\s"'\\]{4,}/gi,
];

/** Three parts with dots between them, the first one a JSON object in base64. Reads each part once. */
const isJwt = (run: string): boolean => {
  const parts = run.split(".");
  return parts.some((part, i) => part.length >= 13 && /(?:^|[^A-Za-z0-9])eyJ/.test(part) &&
    (parts[i + 1]?.length ?? 0) >= 10 && (parts[i + 2]?.length ?? 0) >= 10);
};

export function maskText(text: string): string {
  let out = text
    // The whole block. Without an end line the rest of the text is the key.
    .replace(/-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY-----|$)/g, MASK)
    .replace(/:\/\/[^\s:/@]{0,200}:[^\s@/]{1,500}@/g, `://${MASK}@`)
    .replace(/[A-Za-z0-9_.-]{33,}/g, run => isJwt(run) ? MASK : run);
  for (const pattern of own) out = out.replace(pattern, `$1${MASK}`);
  for (const pattern of shared) out = out.replace(pattern, MASK);
  return out;
}

/** A JSON value with every text masked, and whatever stands under a name such as "password" or "apiKey" taken out. */
export function maskValue(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return maskText(value);
  if (value === null || typeof value !== "object") return value;
  if (depth >= DEPTH) return MASK;
  if (value instanceof Date) return value;
  if (Array.isArray(value)) return value.map(item => maskValue(item, depth + 1));
  // The name can hold one as well; Object.fromEntries keeps "__proto__" an ordinary name.
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [maskText(key),
    // "tokens": 120 is a count, not a secret.
    isSecretKey(key) && !(typeof item === "number" && /tokens/i.test(key)) && item !== null && typeof item !== "boolean" ? MASK : maskValue(item, depth + 1)]));
}
