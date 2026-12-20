/**
 * AJS-09 (BRA-416): stage progress needs independent milestone evidence.
 *
 * A pipeline step whose `config.milestone` is set closes a stage. No step of a
 * LATER stage (a higher `order`) runs until an independent verifier has
 * published a pass record for that milestone. The record is bound to tenant,
 * company, run, step index, plan version and the SHA-256 of the milestone
 * step's latest COMPLETED output, and it must be issued after that output was
 * written. A rerun of the milestone step changes its output or completion time
 * and therefore needs new evidence. The worker and the run owner can never be
 * the verifier.
 *
 * Trust boundary (same as goal verification, EK2-02): the verifier publishes
 * with scripts/milestone-verification.mjs on its own host into a directory the
 * API sees read-only. The API has no write path for these records; the run
 * owner, the agent and the client cannot create one.
 *
 * MILESTONE_EVIDENCE_GATE (default OFF, only the literal "true", read at call
 * time). OFF: nothing is read and behaviour is unchanged. The gate sits in
 * `executeStep`, which every path (sequential and parallel runner, /resume,
 * /continue, retry, /steps/:id/rerun) passes. Hierarchical runs do not use it.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { tenantTx } from "../../lib/db";
import { canonicalize } from "../approval/exact-action";

export const MILESTONE_DIR = "/run/braavolabs/milestone-verification";
/** Longest validity of one pass record. Revocation is the verifier deleting it (read on every gate). */
export const MAX_EVIDENCE_MS = 7 * 24 * 60 * 60 * 1000;

export function isMilestoneEvidenceGateEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MILESTONE_EVIDENCE_GATE === "true";
}

/** Fail closed: anything but an explicit "no" marks the step as a milestone. */
export function isMilestoneStep(config: unknown): boolean {
  if (config === undefined || config === null) return false;
  if (typeof config !== "object" || Array.isArray(config)) return false;
  const v = (config as Record<string, unknown>).milestone;
  if (v === undefined || v === null || v === false || v === 0) return false;
  if (typeof v === "string") {
    const t = v.trim().toLowerCase();
    return !(t === "" || t === "false" || t === "0" || t === "no");
  }
  return true;
}

/** The output binding. scripts/milestone-verification.mjs computes the same value. */
export function milestoneOutputSha256(output: unknown): string {
  return createHash("sha256")
    .update("milestone-output.v1\n")
    .update(canonicalize(output ?? null))
    .digest("hex");
}

export function milestoneKey(tenantId: string, companyId: string, runId: string, stepIndex: number): string {
  return createHash("sha256")
    .update(JSON.stringify(["milestone-v1", tenantId, companyId, runId, stepIndex]))
    .digest("hex");
}

const id = z.string().regex(/^[\w-]{1,128}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const record = z.strictObject({
  tenantId: id,
  companyId: id,
  runId: id,
  stepIndex: z.number().int().nonnegative(),
  planVersion: z.number().int().positive(),
  outputSha256: digest,
  evidenceSha256: digest,
  verifierId: id,
  verdict: z.literal("pass"),
  issuedAt: z.number().int().safe().positive(),
  expiresAt: z.number().int().safe().positive(),
});

export interface MilestoneRow {
  status: string;
  output: unknown;
  completedAt: Date | null;
  agentId: string | null;
}

export interface MilestoneGateInput {
  tenantId: string;
  companyId: string;
  runId: string;
  ownerUserId: string | null;
  planVersion: number;
  /** The STORED pipeline definition (never the caller's step), ordered like the runner. */
  steps: unknown;
  stepIndex: number;
  stepName: string;
}

export interface MilestoneGateDeps {
  latestRow: (runId: string, stepIndex: number, tenantId: string) => Promise<MilestoneRow | null>;
  read: (path: string) => Promise<string>;
  now: () => number;
}

export type MilestoneGateResult = { proceed: true } | { proceed: false; message: string };

async function latestRunStep(runId: string, stepIndex: number, tenantId: string): Promise<MilestoneRow | null> {
  return tenantTx((tx) =>
    tx.runStep.findFirst({
      where: { runId, stepIndex, run: { pipeline: { company: { tenantId } } } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { status: true, output: true, completedAt: true, agentId: true },
    }),
  );
}

export const defaultMilestoneDeps: MilestoneGateDeps = {
  latestRow: latestRunStep,
  read: (path) => readFile(path, "utf8"),
  now: () => Date.now(),
};

/** Reads and checks one record; null when it does not prove this exact output. */
export async function readMilestoneEvidence(
  scope: Omit<MilestoneGateInput, "steps" | "stepName"> & { milestoneIndex: number },
  row: MilestoneRow,
  deps: Pick<MilestoneGateDeps, "read" | "now">,
) {
  if (row.status !== "COMPLETED" || !row.completedAt) return null;
  const { tenantId, companyId, runId, planVersion, ownerUserId, milestoneIndex } = scope;
  try {
    const raw = await deps.read(`${MILESTONE_DIR}/${milestoneKey(tenantId, companyId, runId, milestoneIndex)}.json`);
    const r = record.parse(JSON.parse(raw));
    const now = deps.now();
    if (
      r.tenantId !== tenantId ||
      r.companyId !== companyId ||
      r.runId !== runId ||
      r.stepIndex !== milestoneIndex ||
      r.planVersion !== planVersion ||
      r.outputSha256 !== milestoneOutputSha256(row.output) ||
      r.verifierId === ownerUserId ||
      r.verifierId === row.agentId ||
      r.issuedAt < row.completedAt.getTime() ||
      r.issuedAt > now ||
      r.expiresAt <= now ||
      r.expiresAt - r.issuedAt > MAX_EVIDENCE_MS
    )
      return null;
    return r;
  } catch {
    return null;
  }
}

export async function requireMilestoneEvidence(
  input: MilestoneGateInput,
  deps: MilestoneGateDeps = defaultMilestoneDeps,
  env: NodeJS.ProcessEnv = process.env,
): Promise<MilestoneGateResult> {
  if (!isMilestoneEvidenceGateEnabled(env)) return { proceed: true };
  const deny = (message: string): MilestoneGateResult => ({ proceed: false, message });
  if (!Array.isArray(input.steps)) return deny("Milestone check could not read this pipeline; nothing was run.");
  const sorted = (input.steps as Array<{ name?: unknown; order?: unknown; config?: unknown } | null>)
    .map((s, idx) => ({ name: s?.name, config: s?.config, order: typeof s?.order === "number" ? s.order : idx }))
    .sort((a, b) => a.order - b.order);
  const current = sorted[input.stepIndex];
  // The stored definition decides; a caller's step that does not sit at this position is refused.
  if (!current || current.name !== input.stepName) {
    return deny("Milestone check could not place this step in its pipeline; nothing was run.");
  }
  for (let i = 0; i < sorted.length; i++) {
    const s = sorted[i]!;
    if (s.order >= current.order || !isMilestoneStep(s.config)) continue;
    const label = typeof s.name === "string" ? s.name : `step ${i + 1}`;
    const row = await deps.latestRow(input.runId, i, input.tenantId);
    const proof = row && (await readMilestoneEvidence({ ...input, milestoneIndex: i }, row, deps));
    if (!proof) {
      return deny(
        `Milestone "${label}" has no independent evidence for its current result; later stages wait until a separate verifier confirms it.`,
      );
    }
  }
  return { proceed: true };
}
