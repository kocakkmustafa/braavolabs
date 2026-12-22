// Run ONLY on the independent reviewer's host. The API receives a read-only
// mount of this directory. Never grant the daemon, submitter or API write access.
// One serialized writer per goal. All replicas must see atomic rename/unlink.
// Review the full GET /goals/:id JSON and independent evidence first. Confirm
// tenant, platform user and platform company (the one whose budget and reports
// this work belongs to) from trusted records, never from the submission.
// node scripts/goal-verification.mjs pass TENANT USER COMPANY GOAL PLATFORM_COMPANY snapshot.json evidence
// node scripts/goal-verification.mjs revoke TENANT USER COMPANY GOAL
import { createHash, randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { pathToFileURL } from "node:url";

const sha = data => createHash("sha256").update(data).digest("hex");

export async function publish(directory, args, verifierId) {
  const [action, tenantId, userId, companyId, goalId, platformCompanyId, snapshot, evidence] = args;
  if (![tenantId, userId, companyId, verifierId].every(id => typeof id === "string" && /^[\w-]{1,128}$/.test(id))
      || !/^gl_[a-f0-9-]{36}$/.test(goalId)) throw Error("Invalid goal binding");
  const key = sha(JSON.stringify([tenantId, userId, companyId, goalId]));
  const target = `${directory}/${key}.json`;
  if (action === "revoke" && args.length === 5) {
    await rm(target, { force: true });
    return;
  }
  if (action !== "pass" || args.length !== 8 || verifierId === userId) throw Error("Independent review required");
  const { goal, tasks } = JSON.parse(await readFile(snapshot, "utf8"));
  const proof = await readFile(evidence);
  if (goal.id !== goalId || goal.company_id !== companyId || goal.status !== "WAITING" ||
      goal.ledger?.awaitingVerification !== true || !Array.isArray(tasks) ||
      tasks.some(t => t.company_id !== companyId || t.goal_id !== goalId) || !proof.length)
    throw Error("Missing evidence or mismatched snapshot");
  // The posture is hashed again here, never copied. The API then checks its content
  // against the server's own ledger (packages/api/src/modules/jobs/goal-verification.md).
  const { reviewBudget, reviewBudgetHash } = goal;
  if (typeof reviewBudget !== "string" || sha(reviewBudget) !== reviewBudgetHash ||
      JSON.parse(reviewBudget).version !== "budget-posture-v2") throw Error("Missing or mismatched budget posture");
  // The daemon names the platform company itself; the reviewer must know it from elsewhere.
  if (JSON.parse(reviewBudget).companyId !== platformCompanyId) throw Error("Budget posture is for another platform company");
  const revision = sha(JSON.stringify(["goal-v1", tenantId, companyId, goalId, goal, tasks]));
  const issuedAt = Date.now();
  const row = { version: "goal-verification.v2", budgetSha256: reviewBudgetHash, tenantId, userId, companyId, goalId, revision, verifierId, evidenceSha256: sha(proof),
    verdict: "pass", issuedAt, expiresAt: issuedAt + 300000 };
  const temp = target + "." + randomUUID();
  await writeFile(temp, JSON.stringify(row), { flag: "wx", mode: 0o640 });
  try { await rename(temp, target); }
  finally { await rm(temp, { force: true }); }
  return revision;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  console.log(await publish("/run/braavolabs/goal-verification", process.argv.slice(2), userInfo().username) ?? "revoked");
}
