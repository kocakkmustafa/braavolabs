import { describe, it, expect, vi } from "vitest";
import {
  MERGE_LOOKBACK_MS,
  POST_MERGE_WINDOW_MS,
  correlate,
  healthOfState,
  readHealthDelivery,
  recordDeployHealth,
  type DeployHealthDb,
  type DeploymentObservation,
} from "../deploy-health";

const SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);

const merged = (over: Record<string, unknown> = {}) => ({
  action: "closed",
  number: 42,
  pull_request: { merged: true, merge_commit_sha: SHA, merged_at: new Date(4000).toISOString(), base: { ref: "main" }, ...over },
  repository: { full_name: "Acme/AI-Platform" },
});

const deployStatus = (state = "success", simulated: unknown = true, sha = SHA) => ({
  deployment: { id: 7, sha, environment: "staging", payload: { braavo_simulation: simulated } },
  deployment_status: { state },
  repository: { full_name: "acme/ai-platform" },
});

describe("readHealthDelivery", () => {
  it("reads a merged pull_request as a merge record (repo lowercased)", () => {
    expect(readHealthDelivery("pull_request", merged())).toEqual({
      kind: "merge",
      repository: "acme/ai-platform",
      mergeCommitSha: SHA,
      prNumber: 42,
      baseRef: "main",
      mergedAtMs: 4000,
    });
  });

  it("ignores opened, closed-unmerged and malformed pull requests", () => {
    expect(readHealthDelivery("pull_request", { ...merged(), action: "opened" })).toBeNull();
    expect(readHealthDelivery("pull_request", merged({ merged: false }))).toBeNull();
    expect(readHealthDelivery("pull_request", merged({ merge_commit_sha: "not-a-sha" }))).toBeNull();
    expect(readHealthDelivery("pull_request", { ...merged(), repository: { full_name: "no-slash" } })).toBeNull();
    expect(readHealthDelivery("pull_request", { ...merged(), number: -1 })).toBeNull();
    expect(readHealthDelivery("pull_request", merged({ merged_at: null }))).toBeNull();
    expect(readHealthDelivery("pull_request", merged({ merged_at: "yesterday" }))).toBeNull();
    expect(readHealthDelivery("pull_request", null)).toBeNull();
    expect(readHealthDelivery("pull_request", [merged()])).toBeNull();
  });

  it("reads a deployment_status with the simulation marker", () => {
    expect(readHealthDelivery("deployment_status", deployStatus("SUCCESS"))).toEqual({
      kind: "deployment",
      repository: "acme/ai-platform",
      sha: SHA,
      deploymentId: "7",
      environment: "staging",
      state: "success",
      simulated: true,
    });
  });

  it("marks a deployment without the exact boolean marker as not simulated", () => {
    expect((readHealthDelivery("deployment_status", deployStatus("success", "true")) as DeploymentObservation).simulated).toBe(false);
    const noPayload = { ...deployStatus(), deployment: { id: 7, sha: SHA } };
    expect((readHealthDelivery("deployment_status", noPayload) as DeploymentObservation).simulated).toBe(false);
  });

  it("ignores other events and incomplete deployment payloads", () => {
    expect(readHealthDelivery("push", merged())).toBeNull();
    expect(readHealthDelivery("deployment_status", { deployment: { id: 7, sha: SHA } })).toBeNull();
    expect(readHealthDelivery("deployment_status", deployStatus("success", true, "short"))).toBeNull();
  });
});

describe("healthOfState", () => {
  it("maps GitHub states and never treats an unknown state as healthy", () => {
    expect(healthOfState("success")).toBe("healthy");
    expect(healthOfState("failure")).toBe("unhealthy");
    expect(healthOfState("error")).toBe("unhealthy");
    expect(healthOfState("in_progress")).toBe("pending");
    expect(healthOfState("inactive")).toBe("unknown");
    expect(healthOfState("whatever")).toBe("unknown");
  });
});

describe("correlate", () => {
  const deploy = readHealthDelivery("deployment_status", deployStatus()) as DeploymentObservation;
  const merge = { id: "m1", prNumber: 42, startedAtMs: 1_000_000 };

  it("refuses a non-simulated deployment even with a matching merge", () => {
    expect(correlate({ ...deploy, simulated: false }, merge, 1_000_500)).toBe("live_deployment_not_accepted");
  });
  it("needs a merge record", () => {
    expect(correlate(deploy, null, 1_000_500)).toBe("no_merge_record");
  });
  it("is not post-merge when delivered before the merge", () => {
    expect(correlate(deploy, merge, 999_999)).toBe("deploy_before_merge");
  });
  it("is stale beyond the window and in range at its edge", () => {
    expect(correlate(deploy, merge, 1_000_000 + POST_MERGE_WINDOW_MS + 1)).toBe("stale");
    expect(correlate(deploy, merge, 1_000_000 + POST_MERGE_WINDOW_MS)).toBe("healthy");
  });
  it("reports the deployment health inside the window", () => {
    expect(correlate({ ...deploy, state: "failure" }, merge, 1_000_500)).toBe("unhealthy");
    expect(correlate({ ...deploy, state: "pending" }, merge, 1_000_500)).toBe("pending");
  });
});

function fakeDb(mergeRow: { id: string; details: unknown } | null = null) {
  const create = vi.fn().mockResolvedValue({});
  const findFirst = vi.fn().mockResolvedValue(mergeRow);
  const db = { activityLog: { create, findFirst } } as unknown as DeployHealthDb;
  return { db, create, findFirst };
}

const CTX = { tenantId: "tenant-1", companyId: "company-1", proof: "company_signature" as const, runIds: ["run-1"] };

describe("recordDeployHealth", () => {
  it("writes a merge record with the signed delivery time", async () => {
    const { db, create, findFirst } = fakeDb();
    const r = await recordDeployHealth(db, { ...CTX, event: "pull_request", payload: merged(), signedAtMs: 5000 });
    expect(r).toEqual({ recorded: "merge", repository: "acme/ai-platform", mergeCommitSha: SHA });
    expect(findFirst).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        tenantId: "tenant-1",
        action: "deploy_health.merge_record",
        resourceId: "company-1",
        details: { repository: "acme/ai-platform", mergeCommitSha: SHA, prNumber: 42, baseRef: "main", mergedAtMs: 4000, signedAtMs: 5000, proof: "company_signature", runIds: ["run-1"] },
      }),
    });
  });

  it("does not write a second merge record for the same repository and SHA (window not restarted)", async () => {
    const { db, create } = fakeDb({ id: "m1", details: { signedAtMs: 1000, prNumber: 42 } });
    const r = await recordDeployHealth(db, { ...CTX, event: "pull_request", payload: merged(), signedAtMs: 9000 });
    expect(r).toEqual({ recorded: "merge_duplicate", repository: "acme/ai-platform", mergeCommitSha: SHA });
    expect(create).not.toHaveBeenCalled();
  });

  it("looks the merge up by tenant, company, SHA and repository and writes a healthy record", async () => {
    const { db, create, findFirst } = fakeDb({ id: "m1", details: { signedAtMs: 5000, prNumber: 42 } });
    const r = await recordDeployHealth(db, { ...CTX, event: "deployment_status", payload: deployStatus(), signedAtMs: 6000 });
    expect(r).toEqual({ recorded: "health", outcome: "healthy", mergeRecordId: "m1" });
    const where = findFirst.mock.calls[0][0].where;
    expect(where).toMatchObject({ tenantId: "tenant-1", resourceId: "company-1", action: "deploy_health.merge_record" });
    expect(where.createdAt).toEqual({ gte: new Date(6000 - MERGE_LOOKBACK_MS) });
    expect(findFirst.mock.calls[0][0].orderBy).toEqual([{ createdAt: "asc" }, { id: "asc" }]);
    expect(where.AND).toEqual([
      { details: { path: ["mergeCommitSha"], equals: SHA } },
      { details: { path: ["repository"], equals: "acme/ai-platform" } },
    ]);
    expect(create.mock.calls[0][0].data).toMatchObject({
      action: "deploy_health.record",
      details: expect.objectContaining({
        outcome: "healthy",
        liveDeployment: false,
        simulated: true,
        prNumber: 42,
        mergedAtMs: 5000,
        deliveredAtMs: 6000,
        proof: "company_signature",
        runIds: ["run-1"],
      }),
    });
  });

  it("a provider-native deployment that is sent again is recorded once", async () => {
    const { db, create, findFirst } = fakeDb();
    const ctx = { ...CTX, event: "deployment_status", payload: deployStatus(), signedAtMs: 6000, deliveryId: "github:abc" };
    expect((await recordDeployHealth(db, ctx)).recorded).toBe("health");
    expect(create.mock.calls[0][0].data.details.deliveryId).toBe("github:abc");
    findFirst.mockResolvedValue({ id: "h1" });
    expect(await recordDeployHealth(db, ctx)).toEqual({ recorded: "health_duplicate" });
    expect(create).toHaveBeenCalledTimes(1);
    expect(findFirst.mock.lastCall![0].where).toMatchObject({
      tenantId: "tenant-1", resourceId: "company-1", action: "deploy_health.record", details: { path: ["deliveryId"], equals: "github:abc" },
    });
  });

  it("a redelivery after the lookback writes nothing: merged_at is too old (window not restarted)", async () => {
    const { db, create, findFirst } = fakeDb(null); // the first record is out of the lookup range
    const at = 4000 + MERGE_LOOKBACK_MS + 1;
    const r = await recordDeployHealth(db, { ...CTX, event: "pull_request", payload: merged(), signedAtMs: at });
    expect(r).toEqual({ recorded: "merge_too_old", repository: "acme/ai-platform", mergeCommitSha: SHA });
    expect(findFirst).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    // At the edge it is still recorded, and its window started at merged_at, not at the delivery.
    expect((await recordDeployHealth(db, { ...CTX, event: "pull_request", payload: merged(), signedAtMs: at - 1 })).recorded).toBe("merge");
  });

  it("the window starts at merged_at when the merge was delivered late; a future merged_at does not move it forward", async () => {
    const late = { signedAtMs: 4000 + 20 * 3_600_000, mergedAtMs: 4000, prNumber: 42 };
    const deployAt = 4000 + POST_MERGE_WINDOW_MS + 1;
    const a = await recordDeployHealth(fakeDb({ id: "m1", details: late }).db, { ...CTX, event: "deployment_status", payload: deployStatus(), signedAtMs: deployAt });
    expect(a).toMatchObject({ outcome: "stale" });
    const future = { signedAtMs: 4000, mergedAtMs: 4000 + 20 * 3_600_000, prNumber: 42 };
    const b = await recordDeployHealth(fakeDb({ id: "m1", details: future }).db, { ...CTX, event: "deployment_status", payload: deployStatus(), signedAtMs: deployAt });
    expect(b).toMatchObject({ outcome: "stale" });
  });

  it("records no_merge_record when nothing matches", async () => {
    const { db } = fakeDb(null);
    const r = await recordDeployHealth(db, {
      ...CTX,
      event: "deployment_status",
      payload: deployStatus("success", true, OTHER_SHA),
      signedAtMs: 6000,
    });
    expect(r).toEqual({ recorded: "health", outcome: "no_merge_record", mergeRecordId: null });
  });

  it.each([
    ["a non-numeric time", { signedAtMs: "soon", prNumber: 42 }],
    ["a missing PR number", { signedAtMs: 5000 }],
  ])("treats a merge row with %s as missing", async (_label, details) => {
    const { db } = fakeDb({ id: "m1", details });
    const r = await recordDeployHealth(db, { ...CTX, event: "deployment_status", payload: deployStatus(), signedAtMs: 6000 });
    expect(r).toMatchObject({ outcome: "no_merge_record", mergeRecordId: null });
  });

  it("refuses a live deployment without reading merge records", async () => {
    const { db, create, findFirst } = fakeDb({ id: "m1", details: { signedAtMs: 5000, prNumber: 42 } });
    const r = await recordDeployHealth(db, {
      ...CTX,
      event: "deployment_status",
      payload: deployStatus("success", false),
      signedAtMs: 6000,
    });
    expect(r).toEqual({ recorded: "health", outcome: "live_deployment_not_accepted", mergeRecordId: null });
    expect(findFirst).not.toHaveBeenCalled();
    expect(create.mock.calls[0][0].data.details).toMatchObject({ simulated: false, liveDeployment: false });
  });

  it("writes nothing for unrelated deliveries", async () => {
    const { db, create, findFirst } = fakeDb();
    expect(await recordDeployHealth(db, { ...CTX, event: "order.created", payload: { a: 1 }, signedAtMs: 1 })).toEqual({
      recorded: "none",
    });
    expect(create).not.toHaveBeenCalled();
    expect(findFirst).not.toHaveBeenCalled();
  });
});
