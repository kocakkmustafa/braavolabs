import { expect, it, vi } from "vitest";
import { getTool } from "../registry";

const updateMany = vi.hoisted(() => vi.fn().mockResolvedValue({ count: 2 }));
vi.mock("../../../lib/db", () => ({ prisma: { memoryItem: { updateMany } } }));

it("consolidate_memories cannot grant consent even with agent-supplied approval fields", async () => {
  const result = await getTool("consolidate_memories")!.handler({
    companyId: "example", approved: true, status: "APPROVED",
  });
  expect(result).toEqual({ companyId: "example", promoted: 0, deprecated: 2 });
  expect(updateMany).toHaveBeenCalledTimes(1);
  expect(updateMany).toHaveBeenCalledWith({
    where: { companyId: "example", status: "APPROVED", lastUsedAt: { lt: expect.any(Date) } },
    data: { status: "DEPRECATED" },
  });
});
