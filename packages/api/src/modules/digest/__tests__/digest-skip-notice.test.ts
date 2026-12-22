import { beforeEach, describe, expect, it, vi } from "vitest";

const set = vi.hoisted(() => vi.fn());
const findMany = vi.hoisted(() => vi.fn());
const notifyUser = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/redis", () => ({ redis: { set } }));
vi.mock("../../../lib/db", () => ({ prisma: { user: { findMany } } }));
vi.mock("../../../lib/logger", () => ({ logger: { warn: vi.fn() } }));
vi.mock("../../../services/push", () => ({ notifyUser }));
import { currentTenantId } from "../../../lib/tenant-context";
import { DIGEST_MIN_GAP_MS } from "../digest-limit";
import { notifyDigestSkipped } from "../digest-skip-notice";

const scope = { tenantId: "t", companyId: "c", pipelineId: "p" };

describe("digest skip notice", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    set.mockResolvedValue("OK");
    findMany.mockResolvedValue([{ id: "u1" }, { id: "u2" }]);
  });

  it("sends one localized notice per member of the company, bound to the tenant, without amounts or names", async () => {
    let bound: string | undefined;
    notifyUser.mockImplementation(async () => { bound = currentTenantId(); });
    await notifyDigestSkipped(scope, "digest_budget_exhausted");
    expect(set).toHaveBeenCalledWith("digest:skip-notice:p", "digest_budget_exhausted", "PX", DIGEST_MIN_GAP_MS, "NX");
    expect(findMany.mock.calls[0][0].where).toEqual({ tenantId: "t", companyMemberships: { some: { tenantId: "t", companyId: "c" } } });
    expect(notifyUser.mock.calls.map(c => c[0])).toEqual(["u1", "u2"]);
    expect(notifyUser).toHaveBeenCalledWith("u1", "risk", {
      title: "Scheduled digest skipped", body: "A spending limit has no room left for it.", data: { kind: "company", id: "c", pipelineId: "p" },
      localized: { title: "push.digestSkippedTitle", body: "push.digestSkippedBudget" },
    });
    expect(bound).toBe("t");
  });
  it("stays silent for a second skip in the same gap, whatever its reason", async () => {
    set.mockResolvedValue(null);
    await notifyDigestSkipped(scope, "digest_frequency");
    expect(notifyUser).not.toHaveBeenCalled();
  });
  it("sends nothing without Redis and never throws", async () => {
    set.mockRejectedValue(new Error("down"));
    await expect(notifyDigestSkipped(scope, "digest_invalid")).resolves.toBeUndefined();
    expect(notifyUser).not.toHaveBeenCalled();
    set.mockResolvedValue("OK");
    findMany.mockRejectedValue(new Error("down"));
    await expect(notifyDigestSkipped(scope, "digest_invalid")).resolves.toBeUndefined();
  });
});
