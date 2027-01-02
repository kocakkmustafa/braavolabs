/**
 * Community skill registry (2026-11-02). Design: local maintainer notes.
 *
 * Public:
 *   GET  /skills?q=&trust=                        approved packages (latest approved version)
 *   GET  /skills/revocations                      signed revocation list
 *   GET  /skills/catalog                          signed curated catalog (404 while SKILL_STORE is off)
 *   GET  /skills/key-rotation                     signed change of the registry key (404 when none)
 *   GET  /skills/:name                            detail: SKILL.md, files, versions, trust, reports
 *   GET  /skills/:name/versions/:version          bundle + signed manifest (APPROVED only)
 * Signed in:
 *   POST /skills/publisher                        { handle } — become a publisher
 *   POST /skills/publish                          { name, version, repo, ref, path? }
 *   POST /skills/:name/report                     { version?, severity, reason, details? }
 *   GET  /skills/publisher/versions?after=        the caller's own versions in every state (only with SKILL_STORE)
 * Admin (MARKETPLACE_ADMIN_EMAILS, same moderators as connectors):
 *   GET  /skills/admin/queue
 *   GET  /skills/admin/catalog                    what is in the catalog and what stays out, with the reason
 *   GET  /skills/admin/skills/:name/versions/:version   files, state, digest and findings of one version (only with SKILL_STORE)
 *   POST /skills/:name/versions/:version/approve | reject | revoke
 *   POST /skills/publisher/:handle/verify | suspend
 *
 * A version is immutable once published. The source comes only from codeload.github.com
 * (fixed host, size-capped). The publisher proves control of the repository with a
 * `.braavo-publisher` file holding their handle at the tagged ref.
 */
import { createHash } from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import { authMiddleware } from "../../middleware/auth";
import { systemScope } from "../../middleware/system-scope";
import { prisma } from "../../lib/db";
import { isPlatformAdmin } from "../../lib/platform-admin";
import { AppError } from "../../middleware/error";
import { logger } from "../../lib/logger";
import { rateLimit } from "../../middleware/rateLimit";
import { BundleError, buildBundle, bundleBytes, bundleDigest, frontmatter, LIMITS, NAME_RE, readTarGz, SEMVER_RE, selectFiles, type Bundle, type FileInfo } from "./bundle";
import { catalogEntry, reviewFacts, skillStoreEnabled, type CatalogSkill } from "./catalog";
import { scanBundle, worst, type Finding } from "./scan";
import { activeRotation, maySign, servedSignature, signCanonical, signingConfigured } from "./signing";

export const skillsRegistryRouter = Router();

const MAX_VERSIONS_PER_DAY = 20;
const MAX_REPORTS_PER_DAY = 10;
/** Signed revocation list ceiling. Past it the endpoint refuses (503) instead of silently dropping the newest revocations. */
export const MAX_REVOCATIONS = 5000;
/** Counts every publish attempt (including ones that later fail), per user: each attempt can cost a 5 MB download + gunzip. */
export const publishLimiter = rateLimit({ windowMs: 3_600_000, maxRequests: 30, keyPrefix: "rl:skills:publish", identify: req => req.auth?.userId });
const isStale = (err: unknown) => (err as { code?: string } | null)?.code === "P2025";
const REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

type Trust = "OFFICIAL" | "VERIFIED" | "COMMUNITY";
const trustOf = (p: { official: boolean; verified: boolean }): Trust => (p.official ? "OFFICIAL" : p.verified ? "VERIFIED" : "COMMUNITY");

/** The manifest the registry signs for an approved version. */
export function manifestFor(v: { name: string; version: string; sha256: string; publisher: string; trust: Trust; approvedAt: string; files: FileInfo[] }) {
  return signCanonical({ name: v.name, version: v.version, sha256: v.sha256, publisher: v.publisher, trust: v.trust, approvedAt: v.approvedAt, files: v.files });
}

/** No key, no signature: approval and the revocation list refuse rather than emit anything unsigned. */
function requireSigning(): void {
  if (!signingConfigured()) throw new AppError(503, "skill registry signing is not configured");
  // A key change that does not lead to this key: signing on with the retired key would hide it.
  rotationOr503(activeRotation);
}

/** Reads the key change, or answers a plain 503: a wrong one is an operator mistake that must not stay unnoticed. */
function rotationOr503<T>(read: () => T): T {
  try { return read(); } catch (err) {
    logger.error({ err }, "skill registry key change is misconfigured");
    throw new AppError(503, "the registry key change is not configured correctly");
  }
}

async function assertAdmin(auth: { userId: string; tenantId: string }): Promise<void> {
  if (!(await isPlatformAdmin(auth))) throw new AppError(403, "Skill moderation is restricted to platform admins");
}
async function audit(req: { auth?: { tenantId: string; userId: string } }, action: string, resourceId: string, details: Record<string, unknown>) {
  try {
    await prisma.activityLog.create({ data: { tenantId: req.auth!.tenantId, actor: req.auth!.userId, action, resource: "skill", resourceId, details: details as object } });
  } catch (err) {
    // The action has already happened, so failing the request would misreport it; log at error level so the gap is alertable.
    logger.error({ err, action, resourceId }, "skill audit log failed");
  }
}

/** A GitHub tag's tarball, at most 5 MB, from the one host the registry reads. */
export async function fetchTagTarball(repo: string, ref: string, fetchImpl: typeof fetch = fetch): Promise<Buffer> {
  const res = await fetchImpl(`https://codeload.github.com/${repo}/tar.gz/refs/tags/${encodeURIComponent(ref)}`, { redirect: "error", signal: AbortSignal.timeout(20_000) });
  if (res.status === 404) throw new AppError(404, `tag ${ref} not found in ${repo} (public repositories only)`);
  if (!res.ok || !res.body) throw new AppError(502, `GitHub answered ${res.status}`);
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (declared > LIMITS.tarballBytes) throw new AppError(413, "source archive is larger than 5 MB");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > LIMITS.tarballBytes) throw new AppError(413, "source archive is larger than 5 MB");
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

let fetchSource = fetchTagTarball;
/** Tests swap the GitHub fetch. */
export function setSourceFetcher(f: typeof fetchTagTarball): void { fetchSource = f; }

// ── public ──────────────────────────────────────────────────────────────────

skillsRegistryRouter.get("/", systemScope("route:skills-public"), async (req, res, next) => {
  try {
    const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 100) : "";
    const trust = typeof req.query.trust === "string" && ["OFFICIAL", "VERIFIED", "COMMUNITY"].includes(req.query.trust) ? req.query.trust as Trust : undefined;
    const packages = await prisma.skillPackage.findMany({
      where: {
        versions: { some: { state: "APPROVED" } },
        ...(trust ? { trust } : {}),
        ...(q ? { OR: [{ name: { contains: q.toLowerCase() } }, { description: { contains: q, mode: "insensitive" as const } }] } : {}),
      },
      include: { publisher: { select: { handle: true, verified: true } }, versions: { where: { state: "APPROVED" }, orderBy: { createdAt: "desc" }, take: 1, select: { version: true, createdAt: true } } },
      orderBy: { downloads: "desc" },
      take: 50,
    });
    res.json({ skills: packages.map(p => ({ name: p.name, description: p.description, trust: p.trust, downloads: p.downloads, publisher: p.publisher.handle, latest: p.versions[0]?.version ?? null })) });
  } catch (err) { next(err); }
});

export interface SignedRevocations { issuedAt: string; entries: Array<{ name: string; version: string; sha256: string; reason: string; revokedAt: string }>; signedList: string; signature: string }
let revocationCache: { at: number; body: SignedRevocations } | null = null;
/** The current signed revocation list (cached five minutes). Also read by the ENT-03 install issuer. */
export async function currentRevocations(): Promise<SignedRevocations> {
  requireSigning();
  if (!revocationCache || Date.now() - revocationCache.at > 5 * 60_000) {
    const rows = await prisma.skillRevocation.findMany({ orderBy: { createdAt: "asc" }, take: MAX_REVOCATIONS + 1 });
    if (rows.length > MAX_REVOCATIONS) {
      logger.error({ limit: MAX_REVOCATIONS }, "skill revocation list exceeds the signed-list ceiling; refusing to sign a truncated list");
      throw new AppError(503, "revocation list is temporarily unavailable");
    }
    const entries = rows.map(r => ({ name: r.name, version: r.version, sha256: r.sha256, reason: r.reason, revokedAt: r.createdAt.toISOString() }));
    const issuedAt = new Date().toISOString();
    const { text, signature } = signCanonical({ version: 1, issuedAt, count: entries.length, entries });
    revocationCache = { at: Date.now(), body: { issuedAt, entries, signedList: text, signature } };
  }
  return revocationCache.body;
}
skillsRegistryRouter.get("/revocations", systemScope("route:skills-public"), async (_req, res, next) => {
  try {
    res.json(await currentRevocations());
  } catch (err) { next(err); }
});
export const _resetRevocationCache = () => { revocationCache = null; catalogCache = null; };

/** Signed catalog ceiling: past it the endpoint refuses instead of leaving skills out in silence. Skills that stay out do not count. */
export const MAX_CATALOG = 500;
const MAX_CATALOG_READ = 5000;
interface Catalog { skills: CatalogSkill[]; excluded: Array<{ name: string; version: string; reason: string }> }
async function readCatalog(): Promise<Catalog> {
  requireSigning();
  const revoked = (await currentRevocations()).entries;
  const catalog: Catalog = { skills: [], excluded: [] };
  // In small pages: a package holds up to 256 KB.
  for (let after = "", seen = 0; ;) {
    const page = await prisma.skillPackage.findMany({
      where: { name: { gt: after }, trust: { in: ["OFFICIAL", "VERIFIED"] }, versions: { some: { state: { in: ["APPROVED", "REVOKED"] } } } },
      orderBy: { name: "asc" }, take: 20,
      select: { name: true, publisher: { select: { status: true } }, versions: { where: { state: { in: ["APPROVED", "REVOKED"] } }, orderBy: { createdAt: "desc" }, take: 1, select: { state: true, reviewedBy: true, sourceRepo: true, version: true, bundle: true, sha256: true, signedManifest: true, signature: true } } },
    });
    for (const { versions: [version], ...pkg } of page) {
      if (!version) continue; // pulled between the two reads
      const entry = rotationOr503(() => catalogEntry({ ...version, package: pkg }, revoked));
      if ("reason" in entry) catalog.excluded.push({ name: pkg.name, version: version.version, reason: entry.reason });
      else catalog.skills.push(entry);
    }
    seen += page.length;
    if (catalog.skills.length > MAX_CATALOG || seen > MAX_CATALOG_READ) {
      logger.error({ limit: MAX_CATALOG, seen }, "skill catalog exceeds the signed-list ceiling; refusing to sign a truncated one");
      throw new AppError(503, "the catalog is temporarily unavailable");
    }
    if (page.length < 20) return catalog;
    after = page[page.length - 1]!.name;
  }
}
/** `kind` and `skills` keep this text from ever being read as a revocation list or a manifest, which the same key signs. */
let catalogCache: { at: number; body: Promise<{ signedCatalog: string; signature: string }> } | null = null;
skillsRegistryRouter.get("/catalog", systemScope("route:skills-public"), async (_req, res, next) => {
  try {
    if (!skillStoreEnabled()) throw new AppError(404, "not found");
    requireSigning();
    if (!catalogCache || Date.now() - catalogCache.at > 5 * 60_000) {
      const body = readCatalog().then(({ skills }) => {
        const { text, signature } = signCanonical({ version: 1, kind: "skill-catalog", issuedAt: new Date().toISOString(), count: skills.length, skills });
        return { signedCatalog: text, signature };
      });
      const mine = catalogCache = { at: Date.now(), body };
      // A failure is kept for a minute, so repeated requests cannot make the server read everything each time.
      body.catch(() => { mine.at = Date.now() - 4 * 60_000; });
    }
    res.json(await catalogCache.body);
  } catch (err) { next(err); }
});

// Before "/:name". Public like the revocation list: clients need it to keep trusting the registry.
skillsRegistryRouter.get("/key-rotation", systemScope("route:skills-public"), (_req, res, next) => {
  try {
    const rotation = rotationOr503(activeRotation);
    if (!rotation) throw new AppError(404, "no key change");
    res.json(rotation.statement);
  } catch (err) { next(err); }
});

skillsRegistryRouter.get("/:name", systemScope("route:skills-public"), async (req, res, next) => {
  try {
    const pkg = await prisma.skillPackage.findUnique({
      where: { name: req.params.name },
      include: { publisher: { select: { handle: true, verified: true, official: true } }, versions: { where: { state: "APPROVED" }, orderBy: { createdAt: "desc" }, select: { id: true, version: true, sha256: true, size: true, files: true, skillMd: true, createdAt: true } } },
    });
    if (!pkg || !pkg.versions.length) throw new AppError(404, "skill not found");
    const openReports = await prisma.skillReport.count({ where: { status: "OPEN", version: { packageId: pkg.id } } });
    const latest = pkg.versions[0];
    res.json({
      name: pkg.name, description: pkg.description, trust: pkg.trust, downloads: pkg.downloads, publisher: pkg.publisher, openReports,
      latest: { version: latest.version, sha256: latest.sha256, size: latest.size, files: latest.files, skillMd: latest.skillMd },
      versions: pkg.versions.map(v => ({ version: v.version, sha256: v.sha256, publishedAt: v.createdAt.toISOString() })),
    });
  } catch (err) { next(err); }
});

skillsRegistryRouter.get("/:name/versions/:version", systemScope("route:skills-public"), async (req, res, next) => {
  try {
    const v = await prisma.skillVersion.findFirst({ where: { version: req.params.version, state: "APPROVED", package: { name: req.params.name } }, select: { id: true, packageId: true, bundle: true, sha256: true, signedManifest: true, signature: true } });
    if (!v || !v.signature) throw new AppError(404, "version not found or not approved");
    const signature = rotationOr503(() => servedSignature({ ...v, name: req.params.name, version: req.params.version }));
    // Known limit: unauthenticated GET, so the counter can be inflated; it only orders the catalog and is not a trust signal.
    await prisma.skillPackage.update({ where: { id: v.packageId }, data: { downloads: { increment: 1 } } }).catch(() => undefined);
    res.json({ name: req.params.name, version: req.params.version, sha256: v.sha256, bundle: v.bundle, signedManifest: v.signedManifest, signature });
  } catch (err) { next(err); }
});

/**
 * Why a version is not offered. A scan that refused it has no reviewer, so its findings are the reason. What a person wrote
 * when rejecting stands only in the activity log of that person's workspace, which is not read for anybody else.
 */
function outcome(v: { state: string; reviewedBy: string | null; findings: unknown }, revocation?: { reason: string } | null): { reasonFrom: "scan" | "reviewer" | "revocation" | null; reason: string | null } {
  if (v.state === "REVOKED") return { reasonFrom: "revocation", reason: revocation?.reason ?? null };
  if (v.state !== "REJECTED") return { reasonFrom: null, reason: null };
  if (v.reviewedBy) return { reasonFrom: "reviewer", reason: "reason not kept" };
  return { reasonFrom: "scan", reason: (v.findings as Finding[]).filter(f => f.level === "block").map(f => f.detail).join("; ") };
}

// ── signed in ───────────────────────────────────────────────────────────────

const authed = Router();
authed.use(authMiddleware);

authed.post("/publisher", async (req, res, next) => {
  try {
    const { handle } = z.object({ handle: z.string().regex(NAME_RE) }).parse(req.body);
    const existing = await prisma.skillPublisher.findUnique({ where: { userId: req.auth!.userId } });
    if (existing) return void res.json({ publisher: existing });
    if (await prisma.skillPublisher.findUnique({ where: { handle } })) throw new AppError(409, "handle is taken");
    res.status(201).json({ publisher: await prisma.skillPublisher.create({ data: { userId: req.auth!.userId, handle } }) });
  } catch (err) { next(err); }
});

const OWN_VERSIONS_PAGE = 100;
// Two parts, so it is never the address of a skill ("/:name", "/:name/versions/:version"). Switch off: as if it were not here.
authed.get("/publisher/versions", async (req, res, next) => {
  if (!skillStoreEnabled()) return void next();
  try {
    const { after } = z.object({ after: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional() }).parse(req.query);
    const publisher = await prisma.skillPublisher.findUnique({ where: { userId: req.auth!.userId }, select: { id: true, handle: true, verified: true, status: true } });
    if (!publisher) return void res.json({ publisher: null, versions: [], next: null });
    const rows = await prisma.skillVersion.findMany({
      where: { package: { publisherId: publisher.id } }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: OWN_VERSIONS_PAGE + 1, ...(after ? { cursor: { id: after }, skip: 1 } : {}),
      select: { id: true, version: true, state: true, sha256: true, findings: true, reviewedBy: true, createdAt: true, package: { select: { name: true } } },
    });
    const page = rows.slice(0, OWN_VERSIONS_PAGE);
    const revoked = page.filter(v => v.state === "REVOKED").map(v => ({ name: v.package.name, version: v.version }));
    const revocations = revoked.length ? await prisma.skillRevocation.findMany({ where: { OR: revoked }, select: { name: true, version: true, reason: true } }) : [];
    res.json({
      publisher: { handle: publisher.handle, verified: publisher.verified, status: publisher.status },
      versions: page.map(v => ({
        name: v.package.name, version: v.version, state: v.state, sha256: v.sha256, publishedAt: v.createdAt.toISOString(), findings: v.findings,
        ...outcome(v, revocations.find(r => r.name === v.package.name && r.version === v.version)),
      })),
      next: rows.length > OWN_VERSIONS_PAGE ? page[page.length - 1]!.id : null,
    });
  } catch (err) { next(err); }
});

const publishSchema = z.object({
  name: z.string().regex(NAME_RE),
  version: z.string().regex(SEMVER_RE),
  repo: z.string().regex(REPO_RE),
  ref: z.string().regex(REF_RE),
  path: z.string().max(200).regex(/^[A-Za-z0-9._/-]*$/).optional(),
});

authed.post("/publish", publishLimiter, async (req, res, next) => {
  try {
    const body = publishSchema.parse(req.body);
    // These names are fixed addresses of the registry itself, so a skill with such a name could never be read.
    if (["revocations", "key-rotation", "catalog"].includes(body.name)) throw new AppError(422, "this name is reserved");
    const publisher = await prisma.skillPublisher.findUnique({ where: { userId: req.auth!.userId } });
    if (!publisher) throw new AppError(403, "register a publisher handle first (POST /skills/publisher)");
    if (publisher.status !== "ACTIVE") throw new AppError(403, "this publisher is suspended");
    const pkg = await prisma.skillPackage.findUnique({ where: { name: body.name } });
    if (pkg && pkg.publisherId !== publisher.id) throw new AppError(403, "this skill name belongs to another publisher");
    if (pkg && await prisma.skillVersion.findUnique({ where: { packageId_version: { packageId: pkg.id, version: body.version } } })) throw new AppError(409, "this version exists; versions cannot be replaced");
    const today = await prisma.skillVersion.count({ where: { package: { publisherId: publisher.id }, createdAt: { gte: new Date(Date.now() - 86_400_000) } } });
    if (today >= MAX_VERSIONS_PER_DAY) throw new AppError(429, `at most ${MAX_VERSIONS_PER_DAY} versions a day`);

    let entries: Map<string, Buffer>;
    let bundle;
    try {
      entries = readTarGz(await fetchSource(body.repo, body.ref));
      const proof = [...entries].find(([p]) => p.split("/").length === 2 && p.endsWith("/.braavo-publisher"))?.[1]?.toString("utf8").trim();
      if (proof !== publisher.handle) throw new AppError(403, `add a .braavo-publisher file containing "${publisher.handle}" at the root of ${body.repo} for ${body.ref}`);
      bundle = buildBundle(selectFiles(entries, body.path));
    } catch (err) {
      if (err instanceof BundleError) throw new AppError(422, err.message);
      throw err;
    }
    const digest = bundleDigest(bundle);
    const findings: Finding[] = scanBundle(bundle, body.name);
    const level = worst(findings);
    const releasedBefore = await prisma.skillVersion.count({ where: { state: "APPROVED", package: { publisherId: publisher.id } } });
    const trusted = publisher.official || publisher.verified;
    const state = level === "block" ? "REJECTED" : trusted && level === null && releasedBefore > 0 && maySign() ? "APPROVED" : "NEEDS_REVIEW";
    const skillMd = bundle.files.find(f => f.path === "SKILL.md")!.content;
    const description = (frontmatter(skillMd).description ?? "").slice(0, 500);
    const approvedAt = new Date().toISOString();
    const signed = state === "APPROVED" ? manifestFor({ name: body.name, version: body.version, sha256: digest.sha256, publisher: publisher.handle, trust: trustOf(publisher), approvedAt, files: digest.files }) : null;

    const version = await prisma.$transaction(async tx => {
      const p = pkg ?? await tx.skillPackage.create({ data: { name: body.name, publisherId: publisher.id, description } });
      if (state === "APPROVED") await tx.skillPackage.update({ where: { id: p.id }, data: { trust: trustOf(publisher), description } });
      return tx.skillVersion.create({
        data: {
          packageId: p.id, version: body.version, sourceRepo: body.repo, sourceRef: body.ref,
          bundle: bundleBytes(bundle), sha256: digest.sha256, size: digest.size, skillMd, files: digest.files as object[], findings: findings as object[],
          state, ...(signed ? { signedManifest: signed.text, signature: signed.signature, reviewedBy: "auto", reviewedAt: new Date(approvedAt) } : {}),
        },
      });
    });
    if (state === "APPROVED") catalogCache = null;
    await audit(req, "skill.publish", version.id, { name: body.name, version: body.version, state, findings: findings.filter(f => f.level !== "info").length });
    res.status(201).json({ name: body.name, version: body.version, state, sha256: digest.sha256, findings });
  } catch (err) { next(err); }
});

authed.post("/:name/report", async (req, res, next) => {
  try {
    const body = z.object({ version: z.string().regex(SEMVER_RE).optional(), severity: z.enum(["LOW", "HIGH"]).default("LOW"), reason: z.string().min(3).max(200), details: z.string().max(4000).default("") }).parse(req.body);
    const since = new Date(Date.now() - 86_400_000);
    if (await prisma.skillReport.count({ where: { reporterUserId: req.auth!.userId, createdAt: { gte: since } } }) >= MAX_REPORTS_PER_DAY) throw new AppError(429, `at most ${MAX_REPORTS_PER_DAY} reports a day`);
    const v = await prisma.skillVersion.findFirst({
      where: { package: { name: req.params.name }, state: "APPROVED", ...(body.version ? { version: body.version } : {}) },
      orderBy: { createdAt: "desc" }, include: { package: { include: { publisher: true } } },
    });
    if (!v) throw new AppError(404, "skill version not found");
    const report = await prisma.skillReport.create({ data: { versionId: v.id, reporterUserId: req.auth!.userId, severity: body.severity, reason: body.reason, details: body.details } });
    // A serious report pulls a community skill from the catalog until a person looks at it.
    // Installed copies keep working: only a revocation disables them.
    const pulled = body.severity === "HIGH" && !v.package.publisher.verified && !v.package.publisher.official;
    // Conditional: a version revoked or re-reviewed meanwhile must not be flipped back to NEEDS_REVIEW.
    if (pulled) await prisma.skillVersion.update({ where: { id: v.id, state: "APPROVED" }, data: { state: "NEEDS_REVIEW" } }).catch(err => { if (!isStale(err)) throw err; });
    await audit(req, "skill.report", v.id, { name: req.params.name, version: v.version, severity: body.severity, pulled });
    res.status(201).json({ id: report.id, pulled });
  } catch (err) { next(err); }
});

// ── admin ───────────────────────────────────────────────────────────────────

authed.get("/admin/queue", async (req, res, next) => {
  try {
    await assertAdmin(req.auth!);
    const select = { id: true, version: true, sha256: true, sourceRepo: true, sourceRef: true, findings: true, skillMd: true, files: true, bundle: true, createdAt: true, package: { select: { name: true, publisher: { select: { handle: true, verified: true } } } } } as const;
    // The bundle is read for the licence and the declared source only. In small pages: it holds up to 256 KB.
    const shown = <T extends { bundle: string; sourceRepo: string }>({ bundle, ...row }: T) => ({ ...row, ...reviewFacts({ bundle, sourceRepo: row.sourceRepo }) });
    const waiting = async () => {
      const rows = [];
      for (let skip = 0; skip < 100; skip += 20) {
        const page = await prisma.skillVersion.findMany({ where: { state: "NEEDS_REVIEW" }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], skip, take: 20, select });
        rows.push(...page.map(shown));
        if (page.length < 20) break;
      }
      return rows;
    };
    // Released without a person: they can be installed, but enter the catalog only after an approval.
    // Only the newest release of a skill, the one the catalog looks at; an approval of an older one changes nothing.
    const released = async () => {
      const rows = [];
      for (let after = ""; ;) {
        const page = await prisma.skillPackage.findMany({
          where: { name: { gt: after }, versions: { some: { state: "APPROVED", reviewedBy: "auto" } } }, orderBy: { name: "asc" }, take: 20,
          select: { name: true, versions: { where: { state: { in: ["APPROVED", "REVOKED"] } }, orderBy: { createdAt: "desc" }, take: 1, select: { ...select, state: true, reviewedBy: true } } },
        });
        for (const { versions: [v] } of page) {
          if (v?.state !== "APPROVED" || v.reviewedBy !== "auto") continue;
          if (rows.length === 100) return { rows, more: true };
          const { state: _state, reviewedBy: _reviewedBy, ...row } = v;
          rows.push(shown(row));
        }
        if (page.length < 20) return { rows, more: false };
        after = page[page.length - 1]!.name;
      }
    };
    const [pending, { rows: unconfirmed, more: moreUnconfirmed }, reports] = await Promise.all([
      waiting(),
      released(),
      prisma.skillReport.findMany({ where: { status: "OPEN" }, orderBy: { createdAt: "asc" }, take: 100, include: { version: { select: { version: true, package: { select: { name: true } } } } } }),
    ]);
    res.json({ pending, unconfirmed, moreUnconfirmed, reports });
  } catch (err) { next(err); }
});

authed.get("/admin/catalog", async (req, res, next) => {
  try {
    await assertAdmin(req.auth!);
    res.json(await readCatalog());
  } catch (err) { next(err); }
});

// One version in any state, for the person who decides about it. Nothing is changed and no download is counted.
authed.get("/admin/skills/:name/versions/:version", async (req, res, next) => {
  if (!skillStoreEnabled()) return void next();
  try {
    await assertAdmin(req.auth!);
    const { name, version } = req.params;
    const v = NAME_RE.test(name) && SEMVER_RE.test(version) ? await prisma.skillVersion.findFirst({
      where: { version, package: { name } },
      select: { state: true, sha256: true, size: true, bundle: true, findings: true, reviewedBy: true, sourceRepo: true, sourceRef: true, createdAt: true, package: { select: { publisher: { select: { handle: true, verified: true, status: true } } } } },
    }) : null;
    if (!v) throw new AppError(404, "skill version not found");
    // Nobody decides on files that are not the ones the digest names.
    if (createHash("sha256").update(v.bundle).digest("hex") !== v.sha256) throw new AppError(409, "the stored files do not match the digest of this version");
    const revocation = v.state === "REVOKED" ? await prisma.skillRevocation.findUnique({ where: { name_version: { name, version } }, select: { reason: true } }) : null;
    res.json({
      name, version, state: v.state, sha256: v.sha256, size: v.size, publishedAt: v.createdAt.toISOString(), publisher: v.package.publisher,
      sourceRepo: v.sourceRepo, sourceRef: v.sourceRef, ...reviewFacts(v), findings: v.findings, ...outcome(v, revocation),
      files: (JSON.parse(v.bundle) as Bundle).files.map(f => ({ path: f.path, content: f.content })),
    });
  } catch (err) { next(err); }
});

async function versionFor(name: string, version: string) {
  const v = await prisma.skillVersion.findFirst({ where: { version, package: { name } }, include: { package: { include: { publisher: true } } } });
  if (!v) throw new AppError(404, "skill version not found");
  return v;
}

authed.post("/:name/versions/:version/approve", async (req, res, next) => {
  try {
    await assertAdmin(req.auth!);
    requireSigning();
    const v = await versionFor(req.params.name, req.params.version);
    // A version that was released automatically gets its person here. Its signature stays: people have installed it.
    if (v.state === "APPROVED" && v.reviewedBy === "auto") {
      try { await prisma.skillVersion.update({ where: { id: v.id, state: "APPROVED", reviewedBy: "auto" }, data: { reviewedBy: req.auth!.userId, reviewedAt: new Date() } }); }
      catch (err) { if (isStale(err)) throw new AppError(409, "version changed state; reload and retry"); throw err; }
      catalogCache = null;
      await audit(req, "skill.confirm", v.id, { name: v.package.name, version: v.version });
      return void res.json({ state: "APPROVED" });
    }
    if (v.state !== "NEEDS_REVIEW") throw new AppError(409, `version is ${v.state}`);
    const publisher = v.package.publisher;
    const approvedAt = new Date().toISOString();
    const signed = manifestFor({ name: v.package.name, version: v.version, sha256: v.sha256, publisher: publisher.handle, trust: trustOf(publisher), approvedAt, files: v.files as unknown as FileInfo[] });
    try { await prisma.$transaction([
      prisma.skillVersion.update({ where: { id: v.id, state: "NEEDS_REVIEW" }, data: { state: "APPROVED", signedManifest: signed.text, signature: signed.signature, reviewedBy: req.auth!.userId, reviewedAt: new Date(approvedAt) } }),
      prisma.skillPackage.update({ where: { id: v.packageId }, data: { trust: trustOf(publisher) } }),
      prisma.skillReport.updateMany({ where: { versionId: v.id, status: "OPEN" }, data: { status: "DISMISSED" } }),
    ]); } catch (err) { if (isStale(err)) throw new AppError(409, "version changed state; reload and retry"); throw err; }
    catalogCache = null;
    await audit(req, "skill.approve", v.id, { name: v.package.name, version: v.version });
    res.json({ state: "APPROVED" });
  } catch (err) { next(err); }
});

authed.post("/:name/versions/:version/reject", async (req, res, next) => {
  try {
    await assertAdmin(req.auth!);
    const { reason, strike } = z.object({ reason: z.string().min(3).max(300), strike: z.boolean().default(false) }).parse(req.body);
    const v = await versionFor(req.params.name, req.params.version);
    if (v.state !== "NEEDS_REVIEW") throw new AppError(409, `version is ${v.state}`);
    await prisma.skillVersion.update({ where: { id: v.id }, data: { state: "REJECTED", reviewedBy: req.auth!.userId, reviewedAt: new Date() } });
    if (strike) await prisma.skillPublisher.update({ where: { id: v.package.publisherId }, data: { strikes: { increment: 1 } } });
    await audit(req, "skill.reject", v.id, { name: v.package.name, version: v.version, reason, strike });
    res.json({ state: "REJECTED" });
  } catch (err) { next(err); }
});

authed.post("/:name/versions/:version/revoke", async (req, res, next) => {
  try {
    await assertAdmin(req.auth!);
    const { reason } = z.object({ reason: z.string().min(3).max(300) }).parse(req.body);
    const v = await versionFor(req.params.name, req.params.version);
    if (v.state === "REVOKED") throw new AppError(409, "already revoked");
    try { await prisma.$transaction([
      prisma.skillVersion.update({ where: { id: v.id, state: { not: "REVOKED" } }, data: { state: "REVOKED", reviewedBy: req.auth!.userId, reviewedAt: new Date() } }),
      prisma.skillRevocation.create({ data: { name: v.package.name, version: v.version, sha256: v.sha256, reason } }),
      prisma.skillReport.updateMany({ where: { versionId: v.id, status: "OPEN" }, data: { status: "ACTIONED" } }),
    ]); } catch (err) { if (isStale(err)) throw new AppError(409, "already revoked"); throw err; }
    _resetRevocationCache();
    await audit(req, "skill.revoke", v.id, { name: v.package.name, version: v.version, reason });
    res.json({ state: "REVOKED" });
  } catch (err) { next(err); }
});

authed.post("/publisher/:handle/:action", async (req, res, next) => {
  try {
    await assertAdmin(req.auth!);
    const action = req.params.action;
    if (action !== "verify" && action !== "suspend") throw new AppError(404, "not found");
    const p = await prisma.skillPublisher.update({ where: { handle: req.params.handle }, data: action === "verify" ? { verified: true } : { status: "SUSPENDED" } }).catch(() => null);
    if (!p) throw new AppError(404, "publisher not found");
    catalogCache = null;
    await audit(req, `skill.publisher.${action}`, p.id, { handle: p.handle });
    res.json({ publisher: { handle: p.handle, verified: p.verified, status: p.status } });
  } catch (err) { next(err); }
});

skillsRegistryRouter.use(authed);
