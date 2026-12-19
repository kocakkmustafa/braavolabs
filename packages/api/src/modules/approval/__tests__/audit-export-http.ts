import { makeClient } from "../../../__tests__/db/db-harness";
import { checkChain } from "./paired-chain-db";
import { createHash, randomBytes } from "node:crypto";
import { expect } from "vitest";

export async function checkAuditExport<Actor extends string>(
  request: (path: string, handle: string, body: unknown, actor?: Actor) => Promise<Response>,
  approvalId: string, other: string, peer: Actor,
) {
  await checkChain(approvalId, peer);
  const path = "/approvals/paired/audit-export";
  const input = { approvalId, challenge: randomBytes(32).toString("hex") };
  const response = await request(path, "", input);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(response.headers.get("content-disposition")).toContain("decision.csv");
  expect(response.headers.get("content-type")).toContain("text/csv");
  const csv = await response.text();
  expect(csv).toContain(",REJECTED,");
  expect(csv).not.toContain(approvalId);
  const digest = (data: string) => createHash("sha256").update(data).digest("hex");
  const proof = { ...input, sha256: digest(csv) };
  const verify = (body: unknown, actor?: Actor) => request(path + "/verify", "", body, actor);
  expect(await (await verify(proof)).json()).toEqual({ matches: true });
  for (const change of [{ challenge: "0".repeat(64) }, { approvalId: other },
    ...[csv + csv, csv.trim(), csv.replace("REJECTED", "APPROVED")].map(data => ({ sha256: digest(data) }))]) {
    expect(await (await verify({ ...proof, ...change })).json()).toEqual({ matches: false });
  }
  expect((await request(path, "", input, peer)).status).toBe(404);
  expect((await verify(proof, peer)).status).toBe(404);
  expect((await request(path + "?tenant=x", "", input)).status).toBe(404);
  expect((await request(path, "", { ...input, actor: peer })).status).toBe(404);
  // Only the fixture owner can recover the middle ID from the test setup.
  const owner = makeClient();
  const middle = await owner.$queryRaw<{ approval_id: string }[]>`
    SELECT d.approval_id FROM paired_audit.decisions d JOIN paired_audit.links l USING(receipt_id)
    WHERE l.position=2 AND l.stream=(SELECT stream FROM paired_audit.links
      JOIN paired_audit.decisions USING(receipt_id) WHERE approval_id=${approvalId})`
    .finally(() => owner.$disconnect());
  const second = middle[0]!.approval_id;
  const approvalIds = [other, second, approvalId];
  const chain = { approvalIds, challenge: input.challenge };
  const download = await request(path, "", chain);
  expect(download.status).toBe(200);
  expect(download.headers.get("content-disposition")).toContain("decisions.csv");
  const bytes = await download.text();
  expect(bytes.split("\r\n")).toHaveLength(5);
  for (const id of approvalIds) expect(bytes).not.toContain(id);
  const checked = { ...chain, sha256: digest(bytes) };
  expect(await (await verify(checked)).json()).toEqual({ matches: true });
  expect(await (await verify({ ...checked, sha256: digest(bytes.replace("APPROVED", "REJECTED")) })).json())
    .toEqual({ matches: false });
  for (const ids of [[other, approvalId], [other, second], [second, other, approvalId],
    [other, other, approvalId], Array(65).fill(other)]) {
    expect((await request(path, "", { ...chain, approvalIds: ids })).status).toBe(404);
    expect((await verify({ ...checked, approvalIds: ids })).status).toBe(404);
  }
  expect((await verify({ ...checked, head: {} })).status).toBe(404);
  expect((await request(path, "", chain, peer)).status).toBe(404);
  expect((await verify(checked, peer)).status).toBe(404);
  return async () => {
    expect((await request(path, "", chain)).status).toBe(404);
    expect((await verify(checked)).status).toBe(404);
    expect((await request(path, "", input)).status).toBe(404);
    expect((await verify(proof)).status).toBe(404);
  };
}
