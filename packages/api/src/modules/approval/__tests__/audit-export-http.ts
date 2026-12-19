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
  return async () => {
    expect((await request(path, "", input)).status).toBe(404);
    expect((await verify(proof)).status).toBe(404);
  };
}
