import { expect, it, vi } from "vitest";
import { getTool } from "../registry";

const updateMany = vi.hoisted(() => vi.fn().mockResolvedValue({ count: 2 }));
vi.mock("../../../lib/db", () => ({ prisma: { memoryItem: { updateMany } } }));

it("consolidate_memories cannot grant consent even with agent-supplied approval fields", async () => {
  await expect(getTool("consolidate_memories")!.handler({
    companyId: "example", approved: true, status: "APPROVED",
  })).rejects.toThrow();
  expect(updateMany).not.toHaveBeenCalled();
});
