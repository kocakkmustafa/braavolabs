import { describe, expect, it } from "vitest";
import { assertMemberPayerConfig, currentMemberPayer, currentRunRequester, releaseMemberConfig, withMemberPayer, withRunRequester } from "../../lib/member-key-scope";
import { withRunOwnerActor } from "../team-model-policy";

describe("EKP-03 c member payer scope", () => {
  it("lets every config through outside a member-key loop", () => {
    expect(() => assertMemberPayerConfig({ provider: "OPENAI" })).not.toThrow();
  });

  it("refuses every config that was not released, also a copy, across awaits", async () => {
    await withMemberPayer({ runId: "r", userId: "u" }, async () => {
      await new Promise(resolve => setTimeout(resolve, 1));
      expect(currentMemberPayer()).toEqual({ runId: "r", userId: "u" });
      const released = releaseMemberConfig({ provider: "OPENAI" });
      expect(() => assertMemberPayerConfig(released)).not.toThrow();
      expect(() => assertMemberPayerConfig({ ...released })).toThrow("Provider spend blocked: member-key-only");
    });
    expect(currentMemberPayer()).toBeUndefined();
  });

  it("keeps the requester of a rerun, and none for a worker job", async () => {
    await withRunOwnerActor("r", undefined, async () => expect(currentRunRequester()).toBeUndefined());
    await withRunOwnerActor("r", undefined, async () => expect(currentRunRequester()).toBe("bob"), "bob");
    await withRunRequester("alice", async () => expect(currentRunRequester()).toBe("alice"));
    expect(currentRunRequester()).toBeUndefined();
  });
});
