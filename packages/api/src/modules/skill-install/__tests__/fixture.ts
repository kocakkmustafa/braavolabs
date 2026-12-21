import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { bundleBytes, bundleDigest, type Bundle } from "../../skills-registry/bundle";
import { publicKeyB64, signCanonical } from "../../skills-registry/signing";
import type { SignedRevocations } from "../../skills-registry/skills.router";
import { sha256 } from "../contract";
import type { Actor, RegistryVersion, SkillInstallApprovalStore, SkillInstallDeps } from "../service";

// Synthetic ed25519 registry key, generated per test run. Never a real key.
export function syntheticRegistry() {
  const { privateKey } = generateKeyPairSync("ed25519");
  return { key: privateKey, spki: publicKeyB64(privateKey) };
}

export const skillMd = (permissions: string | null, extra = "", name = "weekly-report") =>
  `---\nname: ${name}\ndescription: Writes the weekly report\n${permissions === null ? "" : `permissions: ${permissions}\n`}---\n# Weekly report\n${extra}`;

export function signedVersion(key: KeyObject, md = skillMd("web.read, files.write"), name = "weekly-report"): RegistryVersion {
  const bundle: Bundle = {
    format: 1,
    files: [
      { path: "SKILL.md", content: md },
      { path: "notes.md", content: "plain notes\n" },
    ],
  };
  const d = bundleDigest(bundle);
  const signed = signCanonical(
    {
      name,
      version: "1.2.0",
      sha256: d.sha256,
      publisher: "acme",
      trust: "VERIFIED",
      approvedAt: "2026-12-21T07:00:00.000Z",
      files: d.files,
    },
    key,
  );
  return {
    id: "ver-1",
    name,
    version: "1.2.0",
    state: "APPROVED",
    sha256: d.sha256,
    bundle: bundleBytes(bundle),
    signedManifest: signed.text,
    signature: signed.signature,
    reviewedAt: new Date("2026-12-21T07:00:00.000Z"),
    publisher: { handle: "acme", status: "ACTIVE", verified: true, official: false },
  };
}

export function signedRevocations(
  key: KeyObject,
  entries: SignedRevocations["entries"] = [],
  issuedAt = "2026-12-21T08:00:00.000Z",
): SignedRevocations {
  const { text, signature } = signCanonical({ version: 1, issuedAt, count: entries.length, entries }, key);
  return { issuedAt, entries, signedList: text, signature };
}

export function memoryStore(now: () => number) {
  const rows = new Map<string, { tenantId: string; userId: string; decisionDigest: string; expiresAt: number; consumed: boolean }>();
  const store: SkillInstallApprovalStore & { onConsume?: () => void } = {
    async issue(row) {
      if (rows.has(row.id) || row.ttlMs <= 0) return null;
      const expiresAt = now() + row.ttlMs;
      rows.set(row.id, { tenantId: row.tenantId, userId: row.userId, decisionDigest: row.decisionDigest, expiresAt, consumed: false });
      return { expiresAt: new Date(expiresAt) };
    },
    async consume(q) {
      const r = rows.get(q.id);
      if (
        !r ||
        r.consumed ||
        r.tenantId !== q.tenantId ||
        r.userId !== q.userId ||
        r.decisionDigest !== q.decisionDigest ||
        r.expiresAt <= now()
      )
        return false;
      r.consumed = true;
      store.onConsume?.();
      return true;
    },
  };
  return { store, rows };
}

export const actor: Actor = { tenantId: "tenant-a", userId: "user-a" };

export function world() {
  const reg = syntheticRegistry();
  const state = {
    clock: Date.parse("2026-12-21T08:00:00.000Z"),
    role: "ADMIN" as string,
    roleRevision: "r1",
    version: signedVersion(reg.key) as RegistryVersion | null,
    revocations: signedRevocations(reg.key),
    spki: reg.spki as string | null,
  };
  const mem = memoryStore(() => state.clock);
  const deps: SkillInstallDeps = {
    store: mem.store,
    publicKey: () => state.spki,
    revocations: async () => state.revocations,
    readAuthority: async (a) =>
      a.tenantId === actor.tenantId && a.userId === actor.userId ? { role: state.role, revision: state.roleRevision } : null,
    readVersion: async (name, version) =>
      state.version && state.version.name === name && state.version.version === version ? state.version : null,
  };
  const request = (over: Record<string, unknown> = {}) => ({
    operation: "install",
    target: "weekly-report",
    version: "1.2.0",
    sha256: state.version!.sha256,
    manifestHash: sha256(state.version!.signedManifest!),
    permissions: ["web.read", "files.write"],
    ...over,
  });
  return { reg, state, mem, deps, request };
}
