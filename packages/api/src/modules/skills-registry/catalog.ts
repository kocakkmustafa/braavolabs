/**
 * The curated skill catalog (EK3-03, ENT-02): the newest approved version of every skill of an
 * official or verified publisher, after the same checks for each one. What fails a check is left
 * out and reported to the administrators with the reason; it never enters quietly.
 *
 * Behind SKILL_STORE (OFF): the public address answers 404. The administrators' report works
 * without the switch, so the catalog can be looked at before it is opened.
 */
import { createHash } from "node:crypto";
import { frontmatter, NAME_RE, type Bundle } from "./bundle";
import { scanBundle, worst } from "./scan";
import { publicKeyB64, registryKey, servedSignature, verifyCanonical } from "./signing";

export const skillStoreEnabled = () => process.env.SKILL_STORE === "true";

/** Licences that allow passing a skill on. Anything else, or none, keeps it out until a person decides. */
export const CATALOG_LICENSES = ["Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "CC-BY-4.0", "CC0-1.0", "ISC", "MIT"] as const;

export interface CatalogSkill {
  name: string; publisher: string; version: string; sha256: string;
  sourceRepo: string; sourceRef: string; access: "free"; license: string;
}
export interface CatalogRow {
  state: string; reviewedBy: string | null; version: string; bundle: string; sha256: string; signedManifest: string | null; signature: string | null;
  package: { name: string; publisher: { status: string } };
}

const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const REPO = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const COMMIT = /^(?!0+$)[0-9a-f]{40}$/;

/** The catalog line of one stored version, or the reason it stays out. Same input, same answer. */
export function catalogEntry(row: CatalogRow, revoked: Array<{ name: string; version: string; sha256: string }>): CatalogSkill | { reason: string } {
  const { name } = row.package;
  if (!NAME_RE.test(name) || !VERSION.test(row.version)) return { reason: "name or version is not a plain release" };
  if (row.package.publisher.status !== "ACTIVE") return { reason: "the publisher is suspended" };
  if (revoked.some(r => r.name === name && (r.version === row.version || r.sha256 === row.sha256))) return { reason: "revoked" };
  // An older version does not step in: it may have the same fault.
  if (row.state !== "APPROVED") return { reason: "the newest version was revoked" };
  // The source and the licence are the publisher's own words, so a person has to have read them.
  if (!row.reviewedBy || row.reviewedBy === "auto") return { reason: "approved automatically; a person has not looked at this version" };
  const signature = servedSignature({ ...row, name });
  if (!row.signedManifest || !signature || !verifyCanonical(row.signedManifest, signature, publicKeyB64(registryKey()))) return { reason: "the registry's signature is missing or does not verify" };
  try {
    const manifest = JSON.parse(row.signedManifest) as { name: string; version: string; sha256: string; publisher: string; trust: string };
    const bundle = JSON.parse(row.bundle) as Bundle;
    if (manifest.name !== name || manifest.version !== row.version || manifest.sha256 !== row.sha256 || createHash("sha256").update(row.bundle).digest("hex") !== manifest.sha256) return { reason: "the package is not what was signed" };
    if (!["OFFICIAL", "VERIFIED"].includes(manifest.trust)) return { reason: "signed for a publisher that is not verified" };
    // The rules may be stricter today than on the day of the approval.
    if (worst(scanBundle(bundle, name)) === "block") return { reason: "today's security scan refuses it" };
    const license = frontmatter(bundle.files.find(f => f.path === "SKILL.md")?.content ?? "").license ?? "";
    if (!(CATALOG_LICENSES as readonly string[]).includes(license)) return { reason: license ? "the licence is not on the list" : "SKILL.md names no licence" };
    // The exact spelling the command line asks for, so one declaration has one reading.
    const declared = bundle.files.filter(f => f.path.toLowerCase() === "catalog.json");
    const noSource = { reason: "catalog.json does not name the source repository and commit" };
    if (declared.length !== 1 || declared[0]!.path !== "catalog.json") return noSource;
    const { sourceRepo, sourceRef } = JSON.parse(declared[0]!.content) as Record<string, unknown>;
    if (typeof sourceRepo !== "string" || typeof sourceRef !== "string" || !REPO.test(sourceRepo) || !COMMIT.test(sourceRef) || declared[0]!.content !== JSON.stringify({ access: "free", sourceRef, sourceRepo })) return noSource;
    return { name, publisher: manifest.publisher, version: row.version, sha256: row.sha256, sourceRepo, sourceRef, access: "free", license };
  } catch { return { reason: "the package cannot be read" }; }
}
