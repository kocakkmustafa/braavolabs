import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { canonicalAction, computeActionHash } from "../../approval/exact-action";
import vectors from "./fixtures/dispatch-proof.v2.json";

// Pure unit scope. execution-gate.db.test.ts runs the same check on Postgres.
const effects = vi.hoisted(() => vi.fn());
vi.mock("../execution-assignment", () => ({
  scoped: (_tenant: string, work: (tx: unknown) => unknown) => work({ $queryRaw: effects }),
}));
vi.mock("../../../lib/paired-outbox", () => ({ issuePairedGrant: vi.fn() }));
const { computerAction } = await import("../../agent/computer-step");
const { effectInputRefused, effectInputSchema, effectReviewed, effectReviewedIn } = await import("../effect-input");
const { canonical, dispatchStatement, dispatchVersion, stepDigest, verifyStatement } = await import("../executor-contract");

type Work = (typeof vectors)["accepted"][number]["work"];

// What executor-contract.md asks of every executor, so both sides are held to the same file.
async function executes(raw: unknown): Promise<boolean> {
  const w = raw as Work & { proof?: Work["proof"]; grant?: Work["grant"] };
  const { proof: p, grant: g } = w;
  if (!p || !g || p.version !== dispatchVersion || p.kid !== vectors.kid || g.startWithinMs <= 0) return false;
  const text = dispatchStatement(vectors.actor, { ...w, ...p, grantApprovalId: g.approvalId, startWithinMs: g.startWithinMs });
  const window = p.expiresAtMs - p.issuedAtMs;
  return await verifyStatement(vectors.publicKey, p.signature, text) && p.stepDigest === stepDigest(w.step) &&
    window > 0 && window <= 60_000 && effectInputSchema.safeParse(w.step.input).success;
}

describe("dispatch proof v2 vectors", () => {
  it("accepts every good work and rebuilds its exact bytes", async () => {
    expect(vectors.dispatchVersion).toBe(dispatchVersion);
    expect(vectors.accepted).toHaveLength(4);
    for (const { name, work, statement, canonical: text } of vectors.accepted) {
      const { proof: p, grant: g } = work;
      expect(canonical(work.step), name).toBe(text);
      expect(dispatchStatement(vectors.actor, { ...work, ...p, grantApprovalId: g.approvalId, startWithinMs: g.startWithinMs }),
        name).toBe(statement);
      expect(JSON.parse(statement).slice(0, 3)).toEqual(["braavo.executor-dispatch", 2, "ES256"]);
      expect(await executes(work), name).toBe(true);
    }
  });

  it("refuses every bad work, the old form included", async () => {
    expect(vectors.refused).toHaveLength(27);
    for (const { name, work } of vectors.refused) expect(await executes(work), name).toBe(false);
  });
});

const tenantId = "t1";
const actor = { tenantId, userId: "u1" };
const computerId = randomUUID();
const effectId = randomUUID();
const now = 1_766_361_600_000;
const preview = {
  op: "click", relaySessionId: "relay-1", localTaskId: "task-1", localActionId: "act-1", computerSessionId: "control-1",
  bundleId: "com.apple.Notes", windowId: 2, revision: 7,
  assignment: { computerId, connectionId: randomUUID(), sessionId: randomUUID(), runId: "run-1", stepId: "step-1", attemptMs: 1, revision: 1 },
  pngSha256: "c".repeat(64), pointsWidth: 200, pointsHeight: 100, x: 3, y: 4, capturedAtMs: now - 1_000, expiresAtMs: now + 50_000,
};
const row = (over: Record<string, unknown> = {}, input: unknown = preview) => {
  const action = computerAction(tenantId, "approval-run", input);
  return { review: canonicalAction(action), actionHash: computeActionHash(action), runId: "approval-run",
    expiresAt: new Date(now + 40_000), now: new Date(now), ...over };
};
const step = (over: Record<string, unknown> = {}) => ({ kind: "computer.effect", v: 2, approvalId: "p16_1", actionHash: row().actionHash,
  app: "com.apple.Notes", op: "click", x: 3, y: 4, value: "7", pngSha256: "c".repeat(64), ...over });
const asked = vi.fn();
const spent = vi.fn();
const tx = { $queryRaw: asked, pairedApproval: { findFirst: spent } } as never;
const transaction = ((work: (tx: never) => unknown) => work(tx)) as never;
const reviewed = (input: unknown, computer = computerId) => effectReviewed(transaction, actor, computer, effectId, input);

beforeEach(() => {
  asked.mockReset().mockResolvedValue([row()]);
  effects.mockReset().mockResolvedValue([{ id: effectId, assignmentId: "a1" }]);
  spent.mockReset().mockResolvedValue(null);
});

describe("supervised effect input v2", () => {
  it("refuses every form but the exact one and leaves other steps alone", () => {
    expect(effectInputRefused(step())).toBe(false);
    for (const other of [null, undefined, "x", 3, [], {}, { path: "notes.md" }, { kind: "shell" }, { task: "t", v: 1 }])
      expect(effectInputRefused(other)).toBe(false);
    const typed = { op: "type", x: null, y: null, value: "hi", pngSha256: null };
    const scrolled = { op: "scroll", value: "0,-120", pngSha256: null };
    // Their form is part of the contract, but no phone can show them yet: a yes would cover a text nobody read.
    for (const formed of [step(typed), step(scrolled), step({ ...scrolled, value: "5000,-5000" }), step({ ...typed, value: "hi \ud83d\ude00" }),
      ...["cmd+s", "return", "cmd+ctrl+alt+shift+f8", "cmd+-", "\\", "cmd+]"].map(value => step({ ...typed, op: "key", value }))]) {
      expect(effectInputSchema.safeParse(formed).success, JSON.stringify(formed)).toBe(true);
      expect(effectInputRefused(formed), JSON.stringify(formed)).toBe(true);
    }
    const { v: _v, ...unversioned } = step();
    const { pngSha256: _p, ...unpictured } = step();
    for (const bad of [unversioned, unpictured, step({ v: 1 }), step({ v: "2" }), step({ v: 3 }), step({ pngSha256: null }),
      step({ pngSha256: "C".repeat(64) }), step({ pngSha256: "c".repeat(63) }), step({ x: null }), step({ y: null }), step({ x: -1 }),
      step({ x: 1.5 }), step({ value: null }), step({ value: "0" }), step({ value: "07" }), step({ op: "drag" }), step({ app: "" }),
      step({ approvalId: "" }), step({ actionHash: "a".repeat(64) }), step({ selector: "x" }), step({ ...typed, pngSha256: "c".repeat(64) }),
      step({ ...typed, value: null }), step({ ...typed, value: "" }), step({ ...typed, value: "hi \ud83d" }), step({ approvalId: "\udc00" }), step({ ...typed, x: 1, y: 2 }), step({ ...scrolled, x: null }), step({ ...scrolled, y: null }),
      ...["down", "3", "1,2,3", "1.5,0", "01,0", "-0,1", " 1,0", "5001,0", "0,-5001", "10000,0", "1,0\n"].map(value => step({ ...scrolled, value })),
      ...["s+cmd", "shift+cmd+s", "Cmd+s", "cmd+", "cmd", "cmd+a+b", "ab", "cmd+space", "cmd+alt+escape", "cmd+alt+shift+q", "cmd+s\n"]
        .map(value => step({ ...typed, op: "key", value }))])
      expect([effectInputSchema.safeParse(bad).success, effectInputRefused(bad)], JSON.stringify(bad)).toEqual([false, true]);
  });
});

describe("click review", () => {
  it("passes the exact click the phone approved, and steps that are no supervised effect", async () => {
    expect(await reviewed(step())).toBe(true);
    asked.mockClear();
    expect(await reviewed({ path: "notes.md" })).toBe(true);
    expect(asked).not.toHaveBeenCalled();
  });

  it("refuses another point, picture, preview, app, hash or computer than the approved one", async () => {
    for (const over of [{ x: 4 }, { y: 5 }, { pngSha256: "d".repeat(64) }, { value: "8" }, { app: "com.apple.Mail" },
      { actionHash: "v1:" + "0".repeat(64) }, { v: 1 }]) expect(await reviewed(step(over)), JSON.stringify(over)).toBe(false);
    expect(await reviewed(step(), randomUUID())).toBe(false);
  });

  it("refuses a missing, expired, altered or foreign review and one without an assignment", async () => {
    const other = { ...computerAction(tenantId, "approval-run", preview), toolName: "run.executor.effect.v1" };
    const { assignment: _a, ...unassigned } = preview;
    const loose = row({}, unassigned);
    for (const [name, r] of Object.entries({
      missing: undefined, "no review": row({ review: null }), "grant expired": row({ expiresAt: new Date(now) }),
      "preview expired": row({ now: new Date(now + 50_000), expiresAt: new Date(now + 90_000) }),
      "other run": row({ runId: "other" }), "not canonical": row({ review: row().review + " " }), "not json": row({ review: "{" }),
      "other tool": row({ review: canonicalAction(other), actionHash: computeActionHash(other) }),
    })) {
      asked.mockResolvedValueOnce(r ? [r] : []);
      expect(await reviewed(step(r ? { actionHash: r.actionHash } : {})), name).toBe(false);
    }
    asked.mockResolvedValueOnce([loose]);
    expect(await reviewed(step({ actionHash: loose.actionHash }))).toBe(false);
  });

  it("never passes a text, keys or a scroll: the phone cannot show them", async () => {
    for (const input of [step({ op: "type", x: null, y: null, value: "a shell command\n", pngSha256: null }),
      step({ op: "key", x: null, y: null, value: "cmd+s", pngSha256: null }), step({ op: "scroll", value: "0,-120", pngSha256: null })]) {
      expect(await reviewed(input), JSON.stringify(input)).toBe(false);
      for (const hold of [false, true])
        expect(await effectReviewedIn(tx, actor, computerId, effectId, input, hold), JSON.stringify(input)).toBe(false);
    }
    expect(asked).not.toHaveBeenCalled();
  });

  it("lets one approval serve only one effect with a consumed grant, in whatever order they were dispatched", async () => {
    const other = { id: randomUUID(), assignmentId: "a2" };
    for (const named of [[], [other]]) { // the effect itself does not name this approval
      effects.mockResolvedValueOnce(named);
      expect(await reviewed(step())).toBe(false);
    }
    effects.mockResolvedValue([other, { id: effectId, assignmentId: "a1" }]);
    expect(await reviewed(step())).toBe(true);
    expect(spent.mock.calls[0][0].where).toMatchObject({ tenantId, localTaskId: { in: ["a2"] },
      approval: { tenantId, consumedAt: { not: null } } });
    spent.mockResolvedValue({ approvalId: "p16_9" });
    expect(await reviewed(step())).toBe(false);
  });

  it("locks the approval before it reads it, only in the consuming transaction", async () => {
    const sql = () => asked.mock.calls.map(([text]) => (text as string[]).join("?"));
    expect(await reviewed(step())).toBe(true);
    expect(sql().join()).not.toContain("FOR UPDATE");
    asked.mockClear();
    expect(await effectReviewedIn(tx, actor, computerId, effectId, step(), true)).toBe(true);
    expect(sql()[0]).toContain("FOR UPDATE");
  });
});
