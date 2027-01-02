/**
 * BRA-222 — a dimension mismatch in the fire-and-forget embedding
 * must be logged under its own code and message (findable), not as a generic transient failure.
 * No DB / network: the memory package, tenantTx and the logger are mocked.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const embedMock = vi.hoisted(() => vi.fn());
const logError = vi.hoisted(() => vi.fn());

vi.mock("@ai-company-os/memory", () => ({
  embedMemoryItemOutsideTx: (...a: unknown[]) => embedMock(...a),
}));
vi.mock("../../../lib/db", () => ({ tenantTx: vi.fn() }));
vi.mock("../../../lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: (...a: unknown[]) => logError(...a) },
}));

import { embedInBackground } from "../embed-background";

const flush = () => new Promise((r) => setImmediate(r));

beforeEach(() => {
  embedMock.mockReset();
  logError.mockReset();
});

describe("embedInBackground failure logging", () => {
  it("a dimension mismatch is logged with its code, sizes and a dedicated message", async () => {
    embedMock.mockRejectedValueOnce(
      Object.assign(new Error("Embedding dimension mismatch (voyage-3): got 1536, expected 1024"), {
        code: "EMBEDDING_DIM_MISMATCH",
        actual: 1536,
        source: "voyage-3",
      }),
    );
    embedInBackground("tenant-1", "mem-1", { userId: "u", companyId: "co-1" });
    await flush();

    expect(logError).toHaveBeenCalledTimes(1);
    const [fields, message] = logError.mock.calls[0] as [Record<string, unknown>, string];
    expect(fields).toMatchObject({
      memoryId: "mem-1",
      tenantId: "tenant-1",
      code: "EMBEDDING_DIM_MISMATCH",
      actual: 1536,
      source: "voyage-3",
    });
    expect(message).toMatch(/NOT embedded: embedding dimension/);
  });

  it("BRA-222: a disabled memory search is a warning, not an error", async () => {
    embedMock.mockRejectedValueOnce(Object.assign(new Error("disabled"), { code: "MEMORY_SEARCH_DISABLED" }));
    embedInBackground("tenant-1", "mem-3", { userId: "u", companyId: "co-1" });
    await flush();
    expect(logError).not.toHaveBeenCalled();
  });

  it("any other failure keeps the generic log line and is still never thrown", async () => {
    embedMock.mockRejectedValueOnce(new Error("Voyage API timeout after 10000ms"));
    expect(() => embedInBackground("tenant-1", "mem-2", { userId: "u", companyId: "co-1" })).not.toThrow();
    await flush();

    expect(logError).toHaveBeenCalledTimes(1);
    const [fields, message] = logError.mock.calls[0] as [Record<string, unknown>, string];
    expect(fields).toMatchObject({ memoryId: "mem-2", error: "Voyage API timeout after 10000ms" });
    expect(fields.code).toBeUndefined();
    expect(message).toBe("Failed to embed memory after store");
  });

  it("success logs nothing", async () => {
    embedMock.mockResolvedValueOnce(undefined);
    embedInBackground("tenant-1", "mem-3", { userId: "u", companyId: "co-1" });
    await flush();
    expect(logError).not.toHaveBeenCalled();
  });
});
