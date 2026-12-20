// AJS-09 (BRA-416). Run ONLY on the independent verifier's host. The API sees
// this directory read-only (MILESTONE_EVIDENCE_GATE). Never give the API, the
// run owner or an agent write access. One serialized writer per milestone;
// all replicas must see atomic rename/unlink.
// Review the full GET /runs/:id JSON and the independent evidence first.
// Confirm tenant and company from trusted records, never from the run itself.
// node scripts/milestone-verification.mjs pass TENANT COMPANY RUN STEP_INDEX run.json evidence
// node scripts/milestone-verification.mjs revoke TENANT COMPANY RUN STEP_INDEX
import { createHash, randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { pathToFileURL } from "node:url";

const sha = data => createHash("sha256").update(data).digest("hex");
const MAX_MS = 7 * 24 * 60 * 60 * 1000;

// Same as canonicalize in packages/api/src/modules/approval/exact-action.ts.
export function canonicalize(value) {
  if (value === null) return "null";
  switch (typeof value) {
    case "string": return JSON.stringify(value);
    case "boolean": return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value)) throw new TypeError("canonicalize: non-finite number");
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) return `[${value.map(v => canonicalize(v)).join(",")}]`;
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) throw new TypeError("canonicalize: only plain objects are hashable");
      const keys = Object.keys(value).filter(k => value[k] !== undefined).sort();
      return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalize(value[k])}`).join(",")}}`;
    }
    default: throw new TypeError(`canonicalize: unsupported ${typeof value}`);
  }
}

export const outputSha256 = output => sha("milestone-output.v1\n" + canonicalize(output ?? null));
export const milestoneKey = (tenantId, companyId, runId, stepIndex) =>
  sha(JSON.stringify(["milestone-v1", tenantId, companyId, runId, stepIndex]));

function isMilestone(config) {
  if (!config || typeof config !== "object" || Array.isArray(config)) return false;
  const v = config.milestone;
  if (v === undefined || v === null || v === false || v === 0) return false;
  if (typeof v === "string") return !["", "false", "0", "no"].includes(v.trim().toLowerCase());
  return true;
}

export async function publish(directory, args, verifierId, now = Date.now) {
  const [action, tenantId, companyId, runId, indexArg, snapshot, evidence] = args;
  const stepIndex = Number(indexArg);
  if (![tenantId, companyId, runId, verifierId].every(id => typeof id === "string" && /^[\w-]{1,128}$/.test(id))
      || !/^\d{1,6}$/.test(indexArg ?? "")) throw Error("Invalid milestone binding");
  const target = `${directory}/${milestoneKey(tenantId, companyId, runId, stepIndex)}.json`;
  if (action === "revoke" && args.length === 5) {
    await rm(target, { force: true });
    return;
  }
  if (action !== "pass" || args.length !== 7) throw Error("Usage: pass TENANT COMPANY RUN STEP_INDEX run.json evidence");
  const run = JSON.parse(await readFile(snapshot, "utf8"));
  const proof = await readFile(evidence);
  const defs = Array.isArray(run?.pipeline?.steps) ? run.pipeline.steps : [];
  const def = defs.map((s, idx) => ({ ...s, order: typeof s?.order === "number" ? s.order : idx }))
    .sort((a, b) => a.order - b.order)[stepIndex];
  // The newest row of this position, ordered like the API (createdAt, then id).
  const row = (Array.isArray(run?.steps) ? run.steps : []).filter(s => s?.stepIndex === stepIndex)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))[0];
  const completedAt = Date.parse(row?.completedAt ?? "");
  if (run?.id !== runId || run?.pipeline?.companyId !== companyId || !Number.isInteger(run?.planVersion) ||
      !isMilestone(def?.config) || row?.status !== "COMPLETED" || !Number.isFinite(completedAt) || !proof.length)
    throw Error("Missing evidence or mismatched run snapshot");
  if (verifierId === run.ownerUserId || verifierId === row.agentId) throw Error("Independent review required");
  const issuedAt = now();
  if (issuedAt < completedAt) throw Error("Clock is behind the milestone result");
  const record = { tenantId, companyId, runId, stepIndex, planVersion: run.planVersion,
    outputSha256: outputSha256(row.output), evidenceSha256: sha(proof), verifierId,
    verdict: "pass", issuedAt, expiresAt: issuedAt + MAX_MS };
  const temp = target + "." + randomUUID();
  await writeFile(temp, JSON.stringify(record), { flag: "wx", mode: 0o640 });
  try { await rename(temp, target); }
  finally { await rm(temp, { force: true }); }
  return record.outputSha256;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  console.log(await publish("/run/braavolabs/milestone-verification", process.argv.slice(2), userInfo().username) ?? "revoked");
}
