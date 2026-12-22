import { createHash } from "node:crypto";
import { z } from "zod";
import { frontmatter } from "../skills-registry/bundle";
import { canonicalJson } from "../skills-registry/signing";
import { microAppBundleSchema } from "../templates/micro-app-manifest";

// BRA-483 ENT-03 platform contract. The CLI (src/daemon/skill-market.ts,
// authorize()) accepts an install, update or recover only with an exact
// g28.v1 decision, the same decision inside a single-use approval, and the
// signed current revocation list whose hash the decision names. This file
// is the server copy of that shape and of the skill permission source.

export const CONTRACT = "g28.v1" as const;
export const OPERATIONS = ["install", "update", "recover"] as const;
export type Operation = (typeof OPERATIONS)[number];
/** Single-use approvals live this long (milliseconds). The store may shorten, never lengthen. */
export const APPROVAL_TTL_MS = 5 * 60_000;

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
export const digestOf = (value: unknown) => sha256(canonicalJson(value));

const identity = z
  .string()
  .min(1)
  .max(256)
  // No whitespace or control characters; Postgres text cannot hold NUL, so it must refuse here, not raise there.
  .refine((v) => !/[\s\p{Cc}]/u.test(v));
const hex64 = z.string().regex(/^[a-f0-9]{64}$/);
const permissions = z.array(identity).min(1).max(50);

/** Same field order as the CLI's zod schema, so JSON.stringify is identical on both sides. */
export const decisionSchema = z.strictObject({
  contract: z.literal(CONTRACT),
  scope: z.strictObject({ kind: z.literal("skill"), target: identity, version: identity, permissions }),
  principal: identity,
  policyRevision: identity,
  operation: z.enum(OPERATIONS),
  sha256: hex64,
  manifestHash: hex64,
  scan: z.literal("clean"),
  scanRevision: identity,
  granted: z.literal(true),
  revocationsHash: hex64,
});
export type Decision = z.infer<typeof decisionSchema>;

/** What the CLI asks for: its InstallTarget plus the permissions the user reviewed locally. */
export const issueRequest = z.strictObject({
  operation: z.enum(OPERATIONS),
  target: identity,
  version: identity,
  sha256: hex64,
  manifestHash: hex64,
  permissions,
});
export type IssueRequest = z.infer<typeof issueRequest>;

export const consumeRequest = z.strictObject({
  id: z.string().uuid(),
  decision: decisionSchema,
  /** The signed list the CLI received at issue time; lets a refreshed list with the same entries still match. */
  signedList: z
    .string()
    .min(1)
    .max(4 * 1024 * 1024),
});

/** The principal the platform names in a decision: tenant and user, never from the request body. */
export const principalOf = (actor: { tenantId: string; userId: string }) => `${actor.tenantId}/${actor.userId}`;

// ── Skill permission source ─────────────────────────────────────────────────
//
// A registry skill's permissions are the `permissions:` line of the SKILL.md
// frontmatter inside the signed bundle (comma separated, e.g.
// `permissions: web.read, files.write`). The bundle's SHA-256 and each file's
// hash are in the registry-signed manifest, and a moderator approved exactly
// these bytes, so the list is publisher-declared, registry-reviewed and
// signature-bound. It is a ceiling, never a grant: the issuer grants only
// with current organization authority, and only the whole declared set.
//
// Identifiers are validated by the EK3-06 bundle schema (skillRequests), the
// same rule the micro-app permission preview uses (EK3-02), so a skill and a
// micro-app speak one vocabulary. No line, an empty line or any invalid
// identifier means "no permission source": the issuer refuses.

const skillRequests = microAppBundleSchema.shape.skillRequests;

export function declaredPermissions(skillMd: string, name: string, version: string): string[] | null {
  // Exactly one permissions line: frontmatter() keeps the last, another reader may keep the first.
  const block = /^---\r?\n([\s\S]*?)\r?\n---/.exec(skillMd)?.[1] ?? "";
  if (block.split(/\r?\n/).filter((l) => /^permissions\s*:/.test(l)).length !== 1) return null;
  const line = frontmatter(skillMd).permissions;
  if (typeof line !== "string") return null;
  const list = line.split(",").map((p) => p.trim());
  if (!list.length || list.some((p) => !p)) return null;
  const parsed = skillRequests.safeParse([{ name, version, permissions: list }]);
  return parsed.success && parsed.data.length === 1 ? parsed.data[0].permissions : null;
}

/** Exact set equality, case-sensitive: the user approves every declared permission or none. */
export function samePermissions(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const want = new Set(a);
  return want.size === a.length && new Set(b).size === b.length && b.every((p) => want.has(p));
}
