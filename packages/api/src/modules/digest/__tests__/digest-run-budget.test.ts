import { beforeEach, describe, expect, it, vi } from "vitest";

const updateMany = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/db", () => ({ prisma: { run: { updateMany } } }));
import { admitDigestRun, bindDigestCeiling, digestRunBudget } from "../digest-run-budget";

const digest = { digest: { maxCostUsd: 0.5 } };

describe("digest ceiling on any run", () => {
  beforeEach(() => updateMany.mockReset().mockResolvedValue({ count: 1 }));

  it("leaves a non-digest and a digest without a ceiling alone", () => {
    for (const config of [null, {}, { digest: false }, { digest: true }, { digest: {} }]) {
      expect(digestRunBudget(config, null)).toEqual({ kind: "keep" });
    }
  });
  it("adds the ceiling, lowers a higher one and keeps every other limit", () => {
    expect(digestRunBudget(digest, null)).toEqual({ kind: "bound", jobBudget: { maxUsd: 0.5 } });
    expect(digestRunBudget(digest, { maxUsd: 9, maxSteps: 3, warnRatio: 0.5 }))
      .toEqual({ kind: "bound", jobBudget: { maxUsd: 0.5, maxSteps: 3, warnRatio: 0.5 } });
    expect(digestRunBudget({ digest: { maxCostUsd: 0 } }, null)).toEqual({ kind: "bound", jobBudget: { maxUsd: 0 } });
  });
  it("never raises a lower limit, and refuses a malformed job budget", () => {
    expect(digestRunBudget(digest, { maxUsd: 0.5 })).toEqual({ kind: "keep" });
    expect(digestRunBudget(digest, { maxUsd: 0.1 })).toEqual({ kind: "keep" });
    expect(digestRunBudget(digest, { maxUsd: "lots" })).toEqual({ kind: "refuse" });
  });
  it("refuses a malformed marker without writing", async () => {
    const run = { id: "r", jobBudget: null, pipeline: { config: { digest: "hourly" } } };
    expect(await bindDigestCeiling(run, "t")).toMatchObject({ reason: "digest_invalid" });
    expect(updateMany).not.toHaveBeenCalled();
  });
  it("stores the bounded budget for this tenant's run and on the loaded row", async () => {
    const run = { id: "r", jobBudget: null, pipeline: { config: digest } };
    expect(await bindDigestCeiling(run, "t")).toBeNull();
    expect(updateMany).toHaveBeenCalledWith({ where: { id: "r", pipeline: { company: { tenantId: "t" } } }, data: { jobBudget: { maxUsd: 0.5 } } });
    expect(run.jobBudget).toEqual({ maxUsd: 0.5 });
    // Redelivery: nothing left to do.
    expect(await bindDigestCeiling(run, "t")).toBeNull();
    expect(updateMany).toHaveBeenCalledTimes(1);
  });
  it("does not execute when the bound could not be stored", async () => {
    updateMany.mockResolvedValue({ count: 0 });
    const run = { id: "r", jobBudget: null, pipeline: { config: digest } };
    expect(await bindDigestCeiling(run, "t")).toMatchObject({ reason: "digest_ceiling_not_stored" });
    expect(run.jobBudget).toBeNull();
  });
  it("refuses a manager run with a ceiling unless the provider spend cap enforces it", async () => {
    const run = (config: unknown) => ({ id: "r", jobBudget: null, pipeline: { config, pipelineType: "HIERARCHICAL" } });
    vi.stubEnv("PROVIDER_SPEND_CAP", "false");
    expect(await admitDigestRun(run(digest), "t")).toMatchObject({ reason: "digest_ceiling_unenforced" });
    expect(updateMany).not.toHaveBeenCalled();
    expect(await admitDigestRun(run({ digest: true }), "t")).toBeNull();
    expect(await admitDigestRun(run({}), "t")).toBeNull();
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    expect(await admitDigestRun(run(digest), "t")).toBeNull();
    expect(updateMany).toHaveBeenCalledTimes(1);
    vi.unstubAllEnvs();
  });
});
