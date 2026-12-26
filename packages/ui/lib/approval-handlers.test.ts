import { beforeEach, describe, expect, it } from "vitest";
import { resolve } from "node:path";
import { screenHarness } from "./approval-handler-harness";

/** A yes asks the server for the card first (404 on an older server); the decision goes out after that. */
const opening = () => new Promise((done) => setTimeout(done, 0));

const targets = [["web approvals", "components/approvals/ApprovalsLegacy.tsx", "web", "queue"]] as const;
for (const [name, relative, surface, screen] of targets) {
  describe(name + " actual source decision handler", () => {
    let h: ReturnType<typeof screenHarness>;
    beforeEach(async () => { h = screenHarness(resolve(process.cwd(), relative), surface, screen); await h.mount(); });
    it("removes the committed approval but reports handoff failure without success feedback or retry", async () => {
      h.response = { success: true, decision: "APPROVED", claimFailed: true, error: "not frozen" };
      await h.decide();
      expect(h.rows()).toHaveLength(0); expect(h.postCount()).toBe(1);
      expect(h.feedback).not.toContain("success"); expect(h.feedback).toContain("error");
      expect(h.text()).toContain("handoff"); expect(h.text()).toContain("not frozen");
    });
    it.each(["APPROVED", "REJECTED"])("retains ordinary %s behavior", async decision => {
      h.response = { success: true, decision }; await h.decide(decision);
      expect(h.rows()).toHaveLength(0); expect(h.postCount()).toBe(1); expect(h.text()).not.toContain("handoff");
    });
    it("a second in-flight action and a repeated committed action never re-POST", async () => {
      let finish!: (x: unknown) => void; h.pending = new Promise(resolve => { finish = resolve; });
      const first = h.decide(); const second = h.decide(); await opening();
      expect(h.postCount()).toBe(1);
      finish({ success: true, decision: "APPROVED", claimFailed: true, error: "not frozen" });
      await Promise.all([first, second]); await h.decide(); expect(h.postCount()).toBe(1);
    });
    it.each(["unmounted", "new session"])("late result from %s cannot mutate state or give feedback", async scenario => {
      let finish!: (x: unknown) => void; h.pending = new Promise(resolve => { finish = resolve; });
      const action = h.decide(); await opening();
      if (scenario === "unmounted") h.unmount(); else { h.session.revision++; h.session.generation++; }
      h.calls = []; h.feedback = []; h.alerts = [];
      finish({ success: true, decision: "APPROVED", claimFailed: true, error: "not frozen" }); await action;
      expect(h.calls).toEqual([]); expect(h.feedback).toEqual([]); expect(h.alerts).toEqual([]);
    });
    it("validation failure keeps pending row, reports failure, and does not retry automatically", async () => {
      h.reject = new Error("Validation error"); await h.decide();
      expect(h.rows()).toHaveLength(1); expect(h.postCount()).toBe(1);
      expect(h.feedback).not.toContain("success"); expect(h.text()).toContain("generic"); expect(h.text()).not.toContain("Validation error");
    });
    it("a takeover without a Team seat (EK4-04): says so, and the card stays for somebody with a seat", async () => {
      h.reject = { status: 403, code: "SEAT_REQUIRED" }; await h.decide();
      expect(h.rows()).toHaveLength(1); expect(h.postCount()).toBe(1); expect(h.feedback).not.toContain("success");
      expect(h.text()).toContain("surface.error.seat"); expect(h.text()).not.toContain("approvalForbidden");
    });
    describe("pinned n8n or Make control (ENT-10)", () => {
      const review = (action: string) => ({ approvalId: "synthetic-approval", runId: "synthetic-run", userId: "synthetic-user", connectionId: "c", targetId: "t", action, revision: "v" });
      const pin = async (action: string) => { Object.assign(h.row, { type: "EXTERNAL_CONTROL", controlReview: review(action) }); await h.mount(); };
      const sent = () => h.calls.find((c: any[]) => c[0] === "post");
      it("an approval carries the review", async () => {
        await pin("PAUSE"); await h.decide();
        expect(sent().slice(2)).toEqual(["synthetic-approval", "APPROVED", undefined, review("PAUSE")]);
      });
      it("a rejection does not carry it", async () => {
        await pin("PAUSE"); h.response = { success: true, decision: "REJECTED" }; await h.decide("REJECTED");
        expect(sent().slice(2)).toEqual(["synthetic-approval", "REJECTED", undefined, undefined]);
      });
      it("a refused control says so and reloads the list", async () => {
        await pin("RESUME"); h.reject = { status: 409, code: "CONTROL_REFUSED" };
        const before = h.listCalls; await h.decide();
        expect(h.text()).toContain("app.inbox.controlRefused"); expect(h.listCalls).toBe(before + 1);
        expect(h.feedback).not.toContain("success");
      });
      it("a run that is not waiting yet: not saved, try again", async () => {
        await pin("RESUME"); h.reject = { status: 409, code: "RUN_NOT_READY" }; await h.decide();
        expect(h.text()).toContain("app.inbox.approvalFailed"); expect(h.text()).not.toContain("controlRefused");
        expect(h.rows()).toHaveLength(1);
      });
      it("a control somebody else decided keeps the old sentence", async () => {
        await pin("RESUME"); h.reject = { status: 409, serverError: "Approval already decided" }; await h.decide();
        expect(h.text()).toContain("app.inbox.approvalConflict"); expect(h.text()).not.toContain("controlRefused");
      });
    });
    it("malformed successful outcome is never treated as success", async () => {
      h.response = { success: true, decision: "APPROVED", claimFailed: "true" }; await h.decide();
      expect(h.rows()).toHaveLength(1); expect(h.feedback).not.toContain("success"); expect(h.postCount()).toBe(1);
    });
  });
}
