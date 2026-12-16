import { describe, expect, it, vi } from "vitest";
import { createResumeGuard, drainDispatches, ResumeClaimError } from "../resume-claim";

describe("BRA-316 resume ownership", () => {
  it("retries a failed read once and keeps checking after recovery", async () => {
    const read = vi.fn().mockRejectedValueOnce(new Error()).mockResolvedValueOnce(true).mockResolvedValue(false);
    const check = createResumeGuard(read);
    await check();
    await expect(check()).rejects.toMatchObject({ lost: true });
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("does not equate a database error with a successful takeover", async () => {
    const read = vi.fn().mockRejectedValue(new Error("synthetic outage"));
    const check = createResumeGuard(read);
    await expect(check()).rejects.toMatchObject({ lost: false });
    await expect(check()).rejects.toMatchObject({ lost: false });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("stops pending siblings even when their earlier reads resolve true", async () => {
    let complete!: (value: boolean) => void;
    const slow = new Promise<boolean>((resolve) => { complete = resolve; });
    const check = createResumeGuard(vi.fn().mockReturnValueOnce(slow).mockResolvedValue(false));
    const first = check();
    await expect(check()).rejects.toMatchObject({ lost: true });
    complete(true);
    await expect(first).rejects.toMatchObject({ lost: true });
  });

  it("drains started calls before reporting a lost claim, even with another tool failure", async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    const lost = new ResumeClaimError(true);
    const ended = vi.fn();
    const group = drainDispatches([Promise.reject(new Error("tool")), Promise.reject(lost), pending], true)
      .catch(ended);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(ended).not.toHaveBeenCalled();
    finish();
    await group;
    expect(ended).toHaveBeenCalledExactlyOnceWith(lost);
  });
});
