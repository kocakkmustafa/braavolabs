import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { canonicalAction, computeActionHash } from "../../approval/exact-action";
import vectors from "./fixtures/dispatch-proof.v2.json";

// Pure unit scope. execution-gate.db.test.ts runs the same check on Postgres.
const effects = vi.hoisted(() => vi.fn());
vi.mock("../execution-assignment", () => ({
  scoped: (_tenant: string, work: (tx: unknown) => unknown) => work({ $queryRaw: effects }),
}));
vi.mock("../../../lib/paired-outbox", () => ({ issuePairedGrant: vi.fn() }));
const { computerAction } = await import("../../agent/computer-step");
const { effectInputRefused, effectInputSchema, effectReviewed, effectReviewedIn, grantShows } = await import("../effect-input");
const { inputReview, needsReadableScreen, readableTextBytes, screenShows } = await import("../effect-review");
const { commandReview, remoteStep } = await import("../remote-input");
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
    expect(vectors.refused).toHaveLength(29);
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

afterEach(() => vi.unstubAllEnvs());
beforeEach(() => {
  asked.mockReset().mockResolvedValue([row()]);
  effects.mockReset().mockResolvedValue([{ id: effectId, assignmentId: "a1" }]);
  spent.mockReset().mockResolvedValue(null);
});

describe("supervised effect input v2", () => {
  it("BIL-05, BIL-07: a click review carries the window title and the background, also an older one without them", async () => {
    for (const more of [{}, { windowTitle: "" }, { windowTitle: "Shopping list", background: true }]) {
      const at = row({}, { ...preview, ...more });
      asked.mockResolvedValue([at]);
      expect(await reviewed(step({ actionHash: at.actionHash })), JSON.stringify(more)).toBe(true);
    }
    for (const bad of [{ windowTitle: "a".repeat(501) }, { windowTitle: "\ud83d" }, { windowTitle: null }, { background: false }, { background: "yes" }])
      expect(() => row({}, { ...preview, ...bad }), JSON.stringify(bad)).toThrow();
  });
  it("refuses every form but the exact one and leaves other steps alone", () => {
    expect(effectInputRefused(step())).toBe(false);
    for (const other of [null, undefined, "x", 3, [], {}, { path: "notes.md" }, { kind: "shell" }, { task: "t", v: 1 }])
      expect(effectInputRefused(other)).toBe(false);
    const typed = { op: "type", x: null, y: null, value: "hi", pngSha256: null, approvalId: null, actionHash: null };
    const scrolled = { op: "scroll", value: "0,-120", pngSha256: null, approvalId: null, actionHash: null };
    // Shown in the execution grant: without grants a yes would cover a text nobody read.
    for (const formed of [step(typed), step(scrolled), step({ ...scrolled, value: "5000,-5000" }), step({ ...typed, value: "hi \ud83d\ude00" }),
      ...["cmd+s", "return", "cmd+ctrl+alt+shift+f8", "cmd+-", "\\", "cmd+]"].map(value => step({ ...typed, op: "key", value }))]) {
      expect(effectInputSchema.safeParse(formed).success, JSON.stringify(formed)).toBe(true);
      expect(effectInputRefused(formed), JSON.stringify(formed)).toBe(true);
      for (const flag of ["false", "1", "TRUE"]) {
        vi.stubEnv("EXECUTION_GRANTS", flag);
        expect(effectInputRefused(formed), flag).toBe(true);
      }
      vi.stubEnv("EXECUTION_GRANTS", "true");
      expect(effectInputRefused(formed), JSON.stringify(formed)).toBe(false);
      vi.unstubAllEnvs();
    }
    vi.stubEnv("EXECUTION_GRANTS", "true");
    // Longer than one person can be shown: refused before the phone is asked, never cut.
    expect(effectInputRefused(step({ ...typed, value: "a".repeat(readableTextBytes - 2) }))).toBe(false);
    expect(effectInputRefused(step({ ...typed, value: "a".repeat(readableTextBytes - 1) }))).toBe(true);
    expect(effectInputRefused(step({ ...typed, value: "\u0001".repeat(readableTextBytes / 6 + 1) }))).toBe(true);
    const { v: _v, ...unversioned } = step();
    const { pngSha256: _p, ...unpictured } = step();
    for (const bad of [unversioned, unpictured, step({ v: 1 }), step({ v: "2" }), step({ v: 3 }), step({ pngSha256: null }),
      step({ pngSha256: "C".repeat(64) }), step({ pngSha256: "c".repeat(63) }), step({ x: null }), step({ y: null }), step({ x: -1 }),
      step({ x: 1.5 }), step({ value: null }), step({ value: "0" }), step({ value: "07" }), step({ op: "drag" }), step({ app: "" }),
      step({ approvalId: "" }), step({ approvalId: null }), step({ actionHash: null }), step({ ...typed, approvalId: "p16_1" }), step({ ...scrolled, actionHash: "v1:" + "a".repeat(64) }), step({ actionHash: "a".repeat(64) }), step({ selector: "x" }), step({ ...typed, pngSha256: "c".repeat(64) }),
      step({ ...typed, value: null }), step({ ...typed, value: "" }), step({ ...typed, value: "hi \ud83d" }), step({ approvalId: "\udc00" }), step({ ...typed, x: 1, y: 2 }), step({ ...scrolled, x: null }), step({ ...scrolled, y: null }),
      ...["down", "3", "1,2,3", "1.5,0", "01,0", "-0,1", " 1,0", "5001,0", "0,-5001", "10000,0", "1,0\n", "0,0"].map(value => step({ ...scrolled, value })),
      ...["s+cmd", "shift+cmd+s", "Cmd+s", "cmd+", "cmd", "cmd+a+b", "ab", "cmd+space", "cmd+alt+escape", "cmd+alt+shift+q", "cmd+s\n"]
        .map(value => step({ ...typed, op: "key", value }))])
      expect([effectInputSchema.safeParse(bad).success, effectInputRefused(bad)], JSON.stringify(bad)).toEqual([false, true]);
  });
});

describe("readable review in the grant", () => {
  const target = { appName: "Notes", windowId: 7, windowTitle: "Shopping", field: { role: "text field", label: "Body" } };
  const form = { approvalId: null, actionHash: null, pngSha256: null };
  const typed = step({ ...form, op: "type", x: null, y: null, value: "rm -rf x\n\u200b" });
  const pressed = step({ ...form, op: "key", x: null, y: null, value: "cmd+s" });
  const scrolled = step({ ...form, op: "scroll", value: "0,-120" });
  const review = (s: unknown, t: typeof target | object = target) => inputReview(effectInputSchema.parse(s), t as never);
  beforeEach(() => vi.stubEnv("EXECUTION_GRANTS", "true"));

  it("shows the app, the exact text and where it goes, and needs all of them", () => {
    expect(review(typed)).toEqual({ kind: "computer.input.v1", app: "com.apple.Notes", op: "type", value: "rm -rf x\n\u200b", x: null, y: null, target });
    expect(review(scrolled, { ...target, field: null })).toMatchObject({ op: "scroll", value: "0,-120", x: 3, y: 4 });
    expect(review(pressed, { ...target, field: null })).not.toBeNull(); // the screen says that the field has no name
    expect(review(typed, { ...target, field: null })).toBeNull();
    expect(review(scrolled)).toBeNull();
    expect(review(step())).toBeNull(); // a click has its picture
    expect(review({ ...typed, value: "a".repeat(8_000) }, { ...target, windowTitle: "\u0001".repeat(500), field: { role: "r", label: "\u0001".repeat(500) } })).toBe("too_long");
  });

  it("lets a grant serve only the step it shows", () => {
    for (const s of [typed, pressed]) expect(grantShows(s, review(s))).toBe(true);
    expect(grantShows(scrolled, review(scrolled, { ...target, field: null }))).toBe(true);
    const shown = review(typed)!;
    for (const over of [{ value: "rm -rf x\n" }, { value: "rm -rf x\r\n\u200b" }, { app: "com.apple.Mail" }])
      expect(grantShows({ ...typed, ...over }, shown), JSON.stringify(over)).toBe(false);
    for (const [name, other] of Object.entries({ missing: undefined, "null": null, text: "x", "other kind": { ...shown, kind: "computer.input.v2" },
      "a part too many": { ...shown, note: "x" }, "no target": { ...shown, target: undefined }, "other operation": review(pressed),
      "no field": { ...shown, target: { ...target, field: null } } })) expect(grantShows(typed, other), name).toBe(false);
    vi.stubEnv("EXECUTION_GRANTS", "false");
    expect(grantShows(typed, shown)).toBe(false);
  });

  it("takes no such review for a click, another step or an unknown operation", () => {
    const shown = review(typed);
    expect([grantShows(step(), undefined), grantShows(step(), shown)]).toEqual([true, false]);
    expect([grantShows({ path: "notes.md" }, undefined), grantShows({ path: "notes.md" }, shown)]).toEqual([true, false]);
    for (const review of [undefined, shown]) expect(grantShows({ ...typed, op: "drag" }, review)).toBe(false);
  });

  it("asks no click approval for them", async () => {
    asked.mockClear();
    expect(await reviewed(typed)).toBe(true);
    expect(asked).not.toHaveBeenCalled();
    expect(await reviewed({ ...typed, op: "drag" })).toBe(false);
  });
});

// EK2-04: one ssh or docker command on the owner's computer.
describe("remote command", () => {
  const ssh = { kind: "computer.remote-exec", remote: "ssh", target: "deploy@build.example", operations: ["uptime -p"], command: "ssh deploy@build.example uptime -p" };
  const docker = { kind: "computer.remote-exec", remote: "docker", target: "web", operations: ["docker exec web ls"], command: "docker exec web ls" };
  const shown = { kind: "computer.command.v1", remote: "ssh", target: "deploy@build.example", command: "ssh deploy@build.example uptime -p" };
  beforeEach(() => vi.stubEnv("EXECUTION_GRANTS", "true"));

  it("takes the exact form only", () => {
    for (const good of [ssh, docker, { ...docker, command: "docker run web ls", operations: ["docker run web ls"] },
      { ...ssh, target: "-p 2222 deploy@build.example", command: "ssh  -p 2222 deploy@build.example uptime -p" }])
      expect(effectInputRefused(good), JSON.stringify(good)).toBe(false);
    for (const over of [{ remote: "podman" }, { target: "" }, { target: "root@build.example" }, { target: "a".repeat(301) }, { operations: [] }, { operations: "uptime" },
      { operations: Array(21).fill("x") }, { command: "" }, { command: "uptime" }, { command: "ssh deploy@build.example" }, { command: "ssh deploy@build.example2 id" },
      { command: "sudo ssh deploy@build.example id" }, { command: `ssh deploy@build.example ${"a".repeat(4_000)}` }, { extra: 1 },
      // What a screen could draw as something else.
      { command: "ssh deploy@build.example id\n" }, { command: "ssh deploy@build.example\tid" }, { command: "ssh deploy@build.example \u202edi" }, { command: "ssh deploy@build.example \u0456d" },
      { target: "deploy@build.example\u200b" }, { operations: ["uptime\u0000"] }]) expect(effectInputRefused({ ...ssh, ...over }), JSON.stringify(over)).toBe(true);
    expect(effectInputRefused({ ...docker, command: "docker rm web -f" })).toBe(true);
    expect(effectInputRefused({ ...docker, remote: "ssh" })).toBe(true);
  });

  // The CLI's gate runs the same file: what one side refuses, the other never asks a person for.
  it("takes and refuses the same commands as the computer's own check", () => {
    const examples = JSON.parse(readFileSync(new URL("./fixtures/remote-command.v1.json", import.meta.url), "utf8")) as { accepted: object[]; refused: Record<string, object> };
    expect(examples.accepted.length).toBeGreaterThan(5);
    for (const good of examples.accepted) expect(effectInputRefused(good), JSON.stringify(good)).toBe(false);
    for (const [name, bad] of Object.entries(examples.refused)) expect(effectInputRefused(bad), name).toBe(true);
  });

  it("refuses the text of a remote command, as a model's step hands it on, and leaves other texts alone", async () => {
    expect(effectInputRefused(JSON.stringify(ssh))).toBe(true);
    expect(grantShows(JSON.stringify(ssh), undefined)).toBe(false);
    expect(await reviewed(JSON.stringify(ssh))).toBe(false);
    for (const text of ["", "uptime", "{", "about computer.remote-exec", JSON.stringify({ note: "computer.remote-exec" })]) expect(effectInputRefused(text), text).toBe(false);
  });

  it("is refused while no grant can show it", async () => {
    for (const flag of [undefined, "false", "1"]) {
      vi.stubEnv("EXECUTION_GRANTS", flag);
      expect(effectInputRefused(ssh)).toBe(true);
      expect(grantShows(ssh, shown)).toBe(false);
      expect(await reviewed(ssh)).toBe(false);
    }
  });

  it("lets a grant serve only the command and the target it shows", async () => {
    expect(commandReview(remoteStep(ssh)!)).toEqual(shown);
    expect(grantShows(ssh, shown)).toBe(true);
    for (const [name, other] of Object.entries({ missing: undefined, "null": null, "other command": { ...shown, command: shown.command + " -a" },
      "other target": { ...shown, target: "root@build.example" }, "other program": { ...shown, remote: "docker" }, "a part too many": { ...shown, note: "x" },
      "the form without review": ssh })) expect(grantShows(ssh, other), name).toBe(false);
    expect(grantShows({ ...ssh, command: "ssh deploy@build.example reboot" }, shown)).toBe(false);
    expect(grantShows({ path: "notes.md" }, shown)).toBe(false);
    expect(grantShows(step(), shown)).toBe(false);
    asked.mockClear();
    expect(await reviewed(ssh)).toBe(true); // it needs no click approval
    expect(asked).not.toHaveBeenCalled();
  });

  it("needs a client that names this review, also in a list", () => {
    const action = { toolName: "run.executor.effect.v1", input: { op: "execute", review: shown } };
    expect(needsReadableScreen(action)).toBe(true);
    for (const header of [undefined, "", "computer.input.v1", "computer.command.v10", "computer.command"]) expect(screenShows(header, action), header).toBe(false);
    for (const header of ["computer.command.v1", "computer.input.v1,computer.command.v1", "computer.input.v1, computer.command.v1"]) expect(screenShows(header, action), header).toBe(true);
    expect(screenShows("computer.command.v1", { input: { review: { kind: "computer.input.v1" } } })).toBe(false);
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

  it("passes no text, keys or scroll that names a click approval, and none without grants", async () => {
    for (const input of [step({ op: "type", x: null, y: null, value: "a shell command\n", pngSha256: null }),
      step({ op: "key", x: null, y: null, value: "cmd+s", pngSha256: null }), step({ op: "scroll", value: "0,-120", pngSha256: null })]) {
      expect(await reviewed(input), JSON.stringify(input)).toBe(false);
      for (const hold of [false, true])
        expect(await effectReviewedIn(tx, actor, computerId, effectId, input, hold), JSON.stringify(input)).toBe(false);
      expect(await reviewed({ ...input, approvalId: null, actionHash: null }), JSON.stringify(input)).toBe(false);
      vi.stubEnv("EXECUTION_GRANTS", "true");
      expect(await reviewed(input), JSON.stringify(input)).toBe(false);
      vi.unstubAllEnvs();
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
