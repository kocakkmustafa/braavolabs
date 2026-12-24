import { randomUUID } from "node:crypto";
import { scanBundle, worst } from "../skills-registry/scan";
import { verifyCanonical } from "../skills-registry/signing";
import type { SignedRevocations } from "../skills-registry/skills.router";
import {
  APPROVAL_TTL_MS,
  CONTRACT,
  consumeRequest,
  declaredPermissions,
  digestOf,
  issueRequest,
  principalOf,
  samePermissions,
  sha256,
  type Decision,
  type IssueRequest,
  type Operation,
} from "./contract";

// BRA-483 ENT-03 trusted install issuer (design: docs/ent-03-skill-install-authority.md).
// Behind SKILL_INSTALL_AUTHORITY (OFF). Every input is read from the server's
// own records at call time; the request only names the target. Any doubt
// returns null and the route answers one generic refusal.

export type Actor = { tenantId: string; userId: string };

export interface RegistryVersion {
  id: string;
  name: string;
  version: string;
  state: string;
  sha256: string;
  bundle: string;
  signedManifest: string | null;
  signature: string | null;
  reviewedAt: Date | null;
  publisher: { handle: string; status: string; verified: boolean; official: boolean };
}

/** Durable, atomic, cross-process single use. Production: prisma-store.ts. */
export interface SkillInstallApprovalStore {
  /** Record a fresh approval. Returns the database-clock expiry, or null to refuse. */
  issue(row: {
    id: string;
    tenantId: string;
    userId: string;
    decisionDigest: string;
    operation: Operation;
    name: string;
    version: string;
    sha256: string;
    ttlMs: number;
  }): Promise<{ expiresAt: Date } | null>;
  /** Spend once: true only for an unspent, unexpired row of this tenant, user and decision digest. */
  consume(row: { id: string; tenantId: string; userId: string; decisionDigest: string }): Promise<boolean>;
}

export interface SkillInstallDeps {
  readVersion(name: string, version: string): Promise<RegistryVersion | null>;
  /** ENT-01 organization authority for the tenant: the user's current tenant role and a row revision. */
  readAuthority(actor: Actor): Promise<{ role: string; revision: string } | null>;
  revocations(): Promise<SignedRevocations>;
  /** Base64 SPKI of the key this server signs with; null while signing is not configured. */
  publicKey(): string | null;
  store: SkillInstallApprovalStore;
}

export const skillInstallEnabled = () => process.env.SKILL_INSTALL_AUTHORITY === "true";

const AUTHORITY_ROLES = new Set(["OWNER", "ADMIN"]);
const SCANNER = "skill-scan.v1";

type Entry = { name: string; version: string; sha256: string };
function listEntries(signedList: string): Entry[] | null {
  try {
    const parsed = JSON.parse(signedList) as { version?: unknown; entries?: unknown };
    if (parsed.version !== 1 || !Array.isArray(parsed.entries)) return null;
    return parsed.entries.map((e) => {
      const { name, version, sha256: hash } = e as Record<string, unknown>;
      if (typeof name !== "string" || typeof version !== "string" || typeof hash !== "string") throw new Error("entry");
      return { name, version, sha256: hash };
    });
  } catch {
    return null;
  }
}

type ManifestFile = { path: string; size: number; sha256: string };
function verifiedFiles(v: RegistryVersion, key: string): Array<{ path: string; content: string }> | null {
  if (!v.signedManifest || !v.signature || !verifyCanonical(v.signedManifest, v.signature, key)) return null;
  let manifest: { name?: unknown; version?: unknown; sha256?: unknown; files?: unknown };
  let bundle: { format?: unknown; files?: unknown };
  try {
    manifest = JSON.parse(v.signedManifest);
    bundle = JSON.parse(v.bundle);
  } catch {
    return null;
  }
  if (
    manifest.name !== v.name ||
    manifest.version !== v.version ||
    manifest.sha256 !== v.sha256 ||
    sha256(v.bundle) !== v.sha256 ||
    bundle.format !== 1 ||
    !Array.isArray(manifest.files) ||
    !Array.isArray(bundle.files) ||
    manifest.files.length !== bundle.files.length
  )
    return null;
  const want = manifest.files as ManifestFile[];
  const files = bundle.files as Array<{ path?: unknown; content?: unknown }>;
  const ok = files.every(
    (f, i) =>
      typeof f.path === "string" &&
      typeof f.content === "string" &&
      f.path === want[i]?.path &&
      Buffer.byteLength(f.content) === want[i].size &&
      sha256(f.content) === want[i].sha256,
  );
  return ok ? (files as Array<{ path: string; content: string }>) : null;
}

/**
 * The permissions of a released version, from its signed SKILL.md; null when it is not released, not signed
 * by `key`, revoked, or the scan finds anything. Also read by the signed packages (EK3-06).
 */
export function signedSkillPermissions(v: RegistryVersion, key: string, revocations: SignedRevocations) {
  if (v.state !== "APPROVED" || v.publisher.status !== "ACTIVE") return null;
  const files = verifiedFiles(v, key);
  const skillMd = files?.find((f) => f.path === "SKILL.md")?.content;
  if (!files || skillMd === undefined) return null;
  const permissions = declaredPermissions(skillMd, v.name, v.version);
  if (!permissions) return null;
  const findings = scanBundle({ format: 1, files }, v.name);
  if (worst(findings) !== null) return null;
  if (!verifyCanonical(revocations.signedList, revocations.signature, key)) return null;
  const entries = listEntries(revocations.signedList);
  if (!entries || entries.some((e) => e.name === v.name && (e.version === v.version || e.sha256 === v.sha256))) return null;
  return { permissions, findings };
}

/**
 * The current g28.v1 decision for this actor and target, or null. Reads the
 * registry row, verifies the signed manifest and bundle with the server's own
 * key, takes the permission source from the signed SKILL.md, reruns the scan,
 * checks the signed revocation list and the actor's organization authority.
 */
export async function currentDecision(
  deps: SkillInstallDeps,
  actor: Actor,
  req: IssueRequest,
  revocations: SignedRevocations,
): Promise<Decision | null> {
  const key = deps.publicKey();
  if (!key) return null;
  const authority = await deps.readAuthority(actor);
  if (!authority || !AUTHORITY_ROLES.has(authority.role)) return null;
  const v = await deps.readVersion(req.target, req.version);
  if (
    !v ||
    v.name !== req.target ||
    v.version !== req.version ||
    v.sha256 !== req.sha256 ||
    !v.signedManifest ||
    sha256(v.signedManifest) !== req.manifestHash
  )
    return null;
  const signed = signedSkillPermissions(v, key, revocations);
  if (!signed || !samePermissions(signed.permissions, req.permissions)) return null;
  const { permissions: declared, findings } = signed;
  const principal = principalOf(actor);
  return {
    contract: CONTRACT,
    scope: { kind: "skill", target: v.name, version: v.version, permissions: declared },
    principal,
    policyRevision: digestOf([
      "skill-install.v1",
      principal,
      authority.role,
      authority.revision,
      v.id,
      v.state,
      v.reviewedAt?.toISOString() ?? null,
      sha256(v.signature ?? ""),
      v.publisher.handle,
      v.publisher.status,
      v.publisher.verified,
      v.publisher.official,
    ]),
    operation: req.operation,
    sha256: v.sha256,
    manifestHash: req.manifestHash,
    scan: "clean",
    scanRevision: `${SCANNER}:${digestOf(findings)}`,
    granted: true,
    revocationsHash: sha256(revocations.signedList),
  };
}

// An unavailable list (signing not configured, over the ceiling) is a plain refusal, never a detailed error.
async function readRevocations(deps: SkillInstallDeps): Promise<SignedRevocations | null> {
  try {
    return await deps.revocations();
  } catch {
    return null;
  }
}

/** POST issue: the current decision plus a single-use approval of exactly it, and the signed list it is bound to. */
export async function issueApproval(deps: SkillInstallDeps, actor: Actor, body: unknown) {
  const req = issueRequest.safeParse(body);
  if (!req.success) return null;
  const revocations = await readRevocations(deps);
  if (!revocations) return null;
  const decision = await currentDecision(deps, actor, req.data, revocations);
  if (!decision) return null;
  const id = randomUUID();
  const stored = await deps.store.issue({
    id,
    tenantId: actor.tenantId,
    userId: actor.userId,
    decisionDigest: digestOf(decision),
    operation: decision.operation,
    name: decision.scope.target,
    version: decision.scope.version,
    sha256: decision.sha256,
    ttlMs: APPROVAL_TTL_MS,
  });
  if (!stored) return null;
  return {
    current: decision,
    approval: { id, approved: true as const, expiresAt: stored.expiresAt.getTime(), decision },
    revocations,
  };
}

/**
 * POST consume: recheck that the decision is still current, spend the approval
 * once, then recheck again so a change that raced the spend still refuses.
 * A refreshed revocation list with the same entries keeps the issued hash.
 */
export async function consumeApproval(deps: SkillInstallDeps, actor: Actor, body: unknown): Promise<boolean> {
  const input = consumeRequest.safeParse(body);
  if (!input.success) return false;
  const { id, decision, signedList } = input.data;
  if (decision.principal !== principalOf(actor) || sha256(signedList) !== decision.revocationsHash) return false;
  const issued = listEntries(signedList);
  if (!issued) return false;
  const want = digestOf(decision);
  const req: IssueRequest = {
    operation: decision.operation,
    target: decision.scope.target,
    version: decision.scope.version,
    sha256: decision.sha256,
    manifestHash: decision.manifestHash,
    permissions: decision.scope.permissions,
  };
  const stillCurrent = async () => {
    const revocations = await readRevocations(deps);
    if (!revocations) return false;
    const now = await currentDecision(deps, actor, req, revocations);
    if (!now) return false;
    if (now.revocationsHash !== decision.revocationsHash) {
      const current = listEntries(revocations.signedList);
      if (!current || digestOf(current) !== digestOf(issued)) return false;
      now.revocationsHash = decision.revocationsHash;
    }
    return digestOf(now) === want;
  };
  if (!(await stillCurrent())) return false;
  if ((await deps.store.consume({ id, tenantId: actor.tenantId, userId: actor.userId, decisionDigest: want })) !== true) return false;
  return stillCurrent();
}
