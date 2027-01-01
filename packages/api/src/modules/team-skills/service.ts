import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { env } from "../../config/env";
import { tenantTx } from "../../lib/db";
import { maskText } from "../../lib/export-mask";
import { AppError } from "../../middleware/error";
import { lockMembership } from "../memory/access";
import { frontmatter, LIMITS, NAME_RE } from "../skills-registry/bundle";
import { type Finding, scanBundle } from "../skills-registry/scan";

/**
 * EKP-12: skill texts a company shares with its members. A text is one SKILL.md; its name is the one it gives itself.
 * Every member of the company reads; who shares, replaces or removes is a member who is an owner or administrator of the
 * workspace. Sharing takes two steps: `previewSkill` shows what would stand there and what it would replace, and only the
 * `confirmation` it answers with, which is bound to that person, text and predecessor, stores anything.
 * A text is stored and given out as it is. Nothing here installs or runs it.
 */
const version = "team-skills.v1";
/** So that one list stays one answer. */
export const MOST_PER_COMPANY = 200;
const CONFIRM_MS = 10 * 60_000;

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const hash = z.string().regex(/^[a-f0-9]{64}$/);
/** What PostgreSQL or UTF-8 cannot hold (a zero sign, half a character) would not come back as the same text. */
const isText = (text: string) => !text.includes("\0") && Buffer.from(text).toString() === text;
const companyId = z.string().min(1).max(200).refine(isText, "Must be a company id");
const scope = z.strictObject({ companyId });
/** As sent: never trimmed or cut. */
const content = z.string().min(1).refine(isText, "Must be plain text")
  .refine((text) => Buffer.byteLength(text) <= LIMITS.fileBytes, "Must be 64 KB at most");
const draft = z.strictObject({ version: z.literal(version), companyId, content });
const yes = draft.extend({ confirmed: z.literal(true), confirmation: z.string().regex(/^\d{13}\.[a-f0-9]{64}$/), replaces: hash.nullable() });
// `sha256` is the text the person saw: another one in its place is not removed.
const removal = z.strictObject({ version: z.literal(version), companyId, confirmed: z.literal(true), sha256: hash });

type Actor = { tenantId: string; userId: string };
type Tx = Prisma.TransactionClient;

const listed = { name: true, version: true, description: true, sha256: true, sharedAt: true, author: { select: { name: true } } } satisfies Prisma.TeamSkillSelect;
type Listed = Prisma.TeamSkillGetPayload<{ select: typeof listed }>;
/** The author by name only, and not at all once the account is gone. */
const shown = ({ author, version, ...row }: Listed) => ({ ...row, version: Number(version), author: author?.name ?? null });

/** Only a name that a stored text can have is looked for. */
const named = (name: string) => { if (!NAME_RE.test(name)) throw notFound(); return name; };
const notFound = () => new AppError(404, "Skill not found");
const changed = () => new AppError(409, "The shared skill has changed. Look at it again.", undefined, "TEAM_SKILL_CHANGED");

/** Holds the membership and the role until the transaction ends. Who is no member hears the same as of a company that is none. */
async function member(tx: Tx, actor: Actor, company: string) {
  const row = await lockMembership(tx, actor, company).catch((err: unknown) => {
    throw err instanceof AppError && err.statusCode === 404 ? new AppError(404, "Company not found") : err;
  });
  return { canShare: row.tenantRole === "OWNER" || row.tenantRole === "ADMIN", membershipId: row.membershipId, now: row.now.getTime() };
}
async function sharer(tx: Tx, actor: Actor, company: string) {
  const who = await member(tx, actor, company);
  if (!who.canShare) throw new AppError(403, "Only an owner or administrator can share a skill");
  return who;
}

/** A description written as a block (`>` or `|` with the text on the indented lines below) as one line; else as the registry reads it. */
function inOneLine(text: string, description: string) {
  if (!/^[|>][-+\d]{0,2}$/.test(description)) return description;
  const head = text.split(/\r?\n---/, 1)[0].split(/\r?\n/);
  const below = head.slice(head.reduce((at, line, i) => (line.startsWith("description:") ? i : at), 0) + 1);
  const next = below.findIndex((line) => /^\S/.test(line));
  return (next < 0 ? below : below.slice(0, next)).map((line) => line.trim()).filter(Boolean).join(" ");
}

/** What the automatic look finds, as for the public registry. `block` is refused; the rest is for the person who reads it. */
function read(text: string): { name: string; description: string; findings: Finding[] } {
  const { name = "", description: written = "" } = frontmatter(text);
  const description = inOneLine(text, written);
  const findings = scanBundle({ format: 1, files: [{ path: "SKILL.md", content: text }] }, name);
  if (name && !NAME_RE.test(name)) findings.push({ level: "block", code: "frontmatter.name", path: "SKILL.md", detail: "`name` has lower case letters, digits and hyphens only, 64 at most" });
  if (written && !description) findings.push({ level: "block", code: "frontmatter.description", path: "SKILL.md", detail: "SKILL.md frontmatter needs `description`" });
  if (maskText(text) !== text) findings.push({ level: "review", code: "secret-text", path: "SKILL.md", detail: "something in it looks like a key or a password" });
  return { name, description: [...description].slice(0, 500).join(""), findings };
}

function accept(text: string) {
  const skill = read(text);
  const blocked = skill.findings.filter((f) => f.level === "block");
  if (blocked.length) throw new AppError(422, "This is no skill text that can be shared", { findings: blocked }, "TEAM_SKILL_INVALID");
  return skill;
}

/** A membership is one person in one company, and a new one after somebody was removed. */
const sign = (membershipId: string, text: string, replaces: string | null, until: number) =>
  `${until}.${createHmac("sha256", env.JWT_SECRET).update(JSON.stringify([version, membershipId, sha256(text), replaces, until])).digest("hex")}`;

const present = (tx: Tx, tenantId: string, company: string, name: string) =>
  tx.teamSkill.findFirst({ where: { tenantId, companyId: company, name }, select: listed });

/** The same question before the preview and before the write, so that nobody confirms what cannot be stored. */
async function roomFor(tx: Tx, tenantId: string, company: string, before: Listed | null, text: string) {
  if (before?.sha256 === sha256(text)) throw new AppError(409, "Exactly this text is shared already", undefined, "TEAM_SKILL_UNCHANGED");
  if (!before && await tx.teamSkill.count({ where: { tenantId, companyId: company } }) >= MOST_PER_COMPANY) {
    throw new AppError(409, `A company shares ${MOST_PER_COMPANY} skills at most`, undefined, "TEAM_SKILLS_FULL");
  }
}

/** One change of a company's texts after the other: what is counted and looked up below holds until the transaction ends. */
const oneByOne = (tx: Tx, tenantId: string, company: string) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`team-skills:${tenantId}:${company}`}, 0))`;

/** Was this name shared, replaced or removed after the preview? Then its confirmation is used up, also when the same text stands there again. */
const touchedSince = (tx: Tx, tenantId: string, company: string, name: string, preview: Date) =>
  tx.activityLog.findFirst({
    where: { tenantId, createdAt: { gt: preview }, resource: "team_skill", AND: [{ details: { path: ["companyId"], equals: company } }, { details: { path: ["name"], equals: name } }] },
    select: { id: true },
  });

/** `at` is the clock of the database, the one a confirmation is dated with. */
const audit = (tx: Tx, actor: Actor, at: number, action: "shared" | "replaced" | "removed", id: string, details: { companyId: string; name: string; version: number; sha256: string }) =>
  tx.activityLog.create({ data: { createdAt: new Date(at), tenantId: actor.tenantId, actor: actor.userId, resource: "team_skill", resourceId: id, action: `team_skill.${action}`, details } });

export async function listSkills(actor: Actor, query: unknown) {
  const { companyId } = scope.parse(query);
  return tenantTx(async (tx) => {
    const { canShare } = await member(tx, actor, companyId);
    const skills = await tx.teamSkill.findMany({ where: { tenantId: actor.tenantId, companyId }, select: listed, orderBy: { name: "asc" } });
    return { version, companyId, canShare, skills: skills.map(shown) };
  });
}

export async function readSkill(actor: Actor, name: string, query: unknown) {
  const { companyId } = scope.parse(query);
  return tenantTx(async (tx) => {
    const { canShare } = await member(tx, actor, companyId);
    const row = await tx.teamSkill.findFirst({ where: { tenantId: actor.tenantId, companyId, name: named(name) }, select: { ...listed, content: true } });
    if (!row) throw notFound();
    const { content, ...rest } = row;
    return { version, companyId, canShare, skill: { ...shown(rest), content, findings: read(content).findings } };
  });
}

export async function previewSkill(actor: Actor, body: unknown) {
  const { companyId, content: text } = draft.parse(body);
  return tenantTx(async (tx) => {
    const { membershipId, now } = await sharer(tx, actor, companyId);
    const skill = accept(text);
    const before = await present(tx, actor.tenantId, companyId, skill.name);
    await roomFor(tx, actor.tenantId, companyId, before, text);
    const until = now + CONFIRM_MS;
    return {
      version, companyId, ...skill, content: text, sha256: sha256(text), replaces: before && shown(before),
      confirmation: sign(membershipId, text, before?.sha256 ?? null, until), expiresAt: new Date(until),
    };
  });
}

export async function shareSkill(actor: Actor, body: unknown) {
  const { companyId, content: text, confirmation, replaces } = yes.parse(body);
  const { tenantId, userId } = actor;
  return tenantTx(async (tx) => {
    await oneByOne(tx, tenantId, companyId);
    const { membershipId, now } = await sharer(tx, actor, companyId);
    const until = Number(confirmation.split(".")[0]);
    const expected = sign(membershipId, text, replaces, until);
    if (until <= now || !timingSafeEqual(Buffer.from(expected), Buffer.from(confirmation))) {
      throw new AppError(409, "Look at the preview again and confirm it", undefined, "TEAM_SKILL_CONFIRM_AGAIN");
    }
    const { name, description } = accept(text);
    const before = await present(tx, tenantId, companyId, name);
    if ((before?.sha256 ?? null) !== replaces || await touchedSince(tx, tenantId, companyId, name, new Date(until - CONFIRM_MS))) throw changed();
    await roomFor(tx, tenantId, companyId, before, text);
    const data = { description, content: text, sha256: sha256(text), authorId: userId, sharedAt: new Date(now) };
    const { id, ...row } = before
      ? await tx.teamSkill.update({ where: { companyId_name: { companyId, name }, tenantId }, data: { ...data, version: { increment: 1 } }, select: { id: true, ...listed } })
      : await tx.teamSkill.create({ data: { tenantId, companyId, name, ...data }, select: { id: true, ...listed } });
    await audit(tx, actor, now, before ? "replaced" : "shared", id, { companyId, name, version: Number(row.version), sha256: row.sha256 });
    return { version, companyId, skill: shown(row) };
  });
}

export async function removeSkill(actor: Actor, name: string, body: unknown) {
  const { companyId, sha256: seen } = removal.parse(body);
  const { tenantId } = actor;
  return tenantTx(async (tx) => {
    await oneByOne(tx, tenantId, companyId);
    const { now } = await sharer(tx, actor, companyId);
    const row = await tx.teamSkill.findFirst({ where: { tenantId, companyId, name: named(name) }, select: { id: true, version: true, sha256: true } });
    if (!row) throw notFound();
    if ((await tx.teamSkill.deleteMany({ where: { id: row.id, tenantId, companyId, sha256: seen } })).count !== 1) throw changed();
    await audit(tx, actor, now, "removed", row.id, { companyId, name, version: Number(row.version), sha256: seen });
    return { version, companyId, name, removed: true as const };
  });
}
