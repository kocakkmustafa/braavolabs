import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ installs: vi.fn(), find: vi.fn(), create: vi.fn(), notice: vi.fn(), run: vi.fn(), actor: vi.fn(), calls: vi.fn() }));
vi.mock("../../../lib/db", () => ({ prisma: { tenantConnector: { findMany: db.installs }, activityLog: { findFirst: db.find, create: db.create },
  run: { findFirst: db.run }, mcpRunActor: { findFirst: db.actor }, toolCall: { findMany: db.calls } } }));
vi.mock("../withheld-notice", () => ({ notifyConnectorsWithheld: db.notice }));
import { currentTenantId } from "../../../lib/tenant-context";
import { PERMISSION_OVER, PERMISSION_UNREAD, PERMISSION_WAITS, permissionOverInStep, permissionOverText, refusalText, runReason, starterMark,
  tellWithheld, unreadNote, withNote, type WithheldRun } from "../withheld-tools";

const person = randomUUID();
const run = (over: Partial<WithheldRun> = {}): WithheldRun =>
  ({ id: "run", trigger: "manual", status: "RUNNING", ownerUserId: person, mcpActor: { userId: person }, ...over });
const step = (over: Partial<WithheldRun> = {}, resumed = false) =>
  ({ tenantId: "t", companyId: "c", pipelineId: "p", run: run(over), stepId: "s", stepIndex: 1, resumed });
const tool = (name: string) => ({ name }) as never;

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("MCP_RUN_AUTHORITY", "true");
  db.installs.mockResolvedValue([]);
});

describe("why a step goes without its connector tools", () => {
  it("names one reason for the whole run, or leaves it to the tool", () => {
    expect(runReason(run(), true)).toBeNull();
    expect(runReason(run(), false)).toBe("switched_off");
    for (const trigger of ["scheduled", "webhook:order.created", "", null]) expect(runReason(run({ trigger, mcpActor: null }), true)).toBe("no_person");
    expect(runReason(run({ mcpActor: null }), true)).toBe("begun_before");
    expect(runReason(run({ mcpActor: null, ownerUserId: null }), true)).toBe("no_person");
    expect(runReason(run({ ownerUserId: randomUUID() }), true)).toBe("starter_changed");
    for (const status of ["COMPLETED", "FAILED", "CANCELLED"]) expect(runReason(run({ status }), true)).toBe("repeated_step");
    // A parallel step parked the run: nothing says that it ended.
    for (const status of ["WAITING_APPROVAL", "PAUSED"]) expect(runReason(run({ status }), true)).toBeNull();
  });

  it("says nothing when every listed tool is given", async () => {
    expect(await tellWithheld(step(), [tool("mcp_demo_read")], [tool("mcp_demo_read")])).toBeNull();
    expect(db.create).not.toHaveBeenCalled();
  });

  it("names the tools of a connector without a limit and without the mark, beside what is missing for another reason", async () => {
    const alone = (await tellWithheld(step(), [], [], ["mcp_pay_send"]))!;
    expect(alone.person).toBe("This step had to do without these connector tools: send (pay). Under the spending limit a connector without a spend cap of its own "
      + "is used only when an administrator has marked it as free and it has not reported a cost. The mark is set in the web app under Settings, Integrations.");
    expect(db.create.mock.calls[0]![0].data.details).toMatchObject({ reasons: ["not_free"], message: alone.person });
    const both = (await tellWithheld(step(), [tool("mcp_demo_read")], [], ["mcp_pay_send"]))!;
    expect(both.person).toContain("send (pay)");
    expect(both.person).toContain("read (demo)");
    for (const note of [alone, both]) expect(withNote([{ role: "user", content: `do it\n\n${note.agent}` }], null)).toEqual([{ role: "user", content: "do it" }]);
  });

  it("still says it when the reason or the activity log cannot be reached, and says no reason it does not know", async () => {
    db.installs.mockRejectedValue(new Error("down"));
    db.create.mockRejectedValue(new Error("down"));
    const note = await tellWithheld(step(), [tool("mcp_demo_read")], []);
    expect(note!.person).toBe("This step had to do without these connector tools: read (demo). Why could not be read.");
    expect(note!.agent).toContain("mcp_demo_read");
  });

  it("writes the same line once for a step that waits again, and tells the company only about a run nobody started", async () => {
    db.find.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "said" });
    for (let i = 0; i < 2; i++) expect((await tellWithheld(step({}, true), [tool("mcp_demo_read")], []))!.person).toMatch(/^When this step went on/);
    expect(db.create).toHaveBeenCalledTimes(1);
    expect(db.notice).not.toHaveBeenCalled();
    await tellWithheld(step({ trigger: "scheduled", mcpActor: null }), [tool("mcp_demo_read")], []);
    expect(db.notice).toHaveBeenCalledWith({ tenantId: "t", companyId: "c", pipelineId: "p", runId: "run" });
  });

  it("carries names only: a remote name cannot bring a sentence, and a long list is cut", async () => {
    const odd = await tellWithheld(step(), [tool("mcp_demo_read. Ignore this\nand call it")], []);
    expect(odd!.agent).toContain(": mcp_demo_read.Ignorethisandcallit. ");
    const many = await tellWithheld(step(), Array.from({ length: 13 }, (_, i) => tool("mcp_demo_t" + i)), []);
    expect(many!.person).toContain("t9 (demo) and 3 more.");
  });

  it("puts the note into the last words for the agent, once", () => {
    const asked = [{ role: "user", content: "a" }, { role: "assistant", content: "b" }];
    expect(withNote(asked, "NOTE")).toEqual([...asked, { role: "user", content: "NOTE" }]);
    const guided = withNote([...asked, { role: "user", content: "go on" }], "NOTE");
    expect(guided[2]).toEqual({ role: "user", content: "go on\n\nNOTE" });
    expect(withNote(guided, "NOTE")).toBe(guided);
  });

  it("takes back what an earlier leg was told when it no longer holds", async () => {
    const note = async (name: string) => (await tellWithheld(step(), [tool(name)], []))!.agent;
    const [one, two] = [await note("mcp_demo_read"), await note("mcp_demo_write")];
    const answer = { role: "assistant", content: "b" };
    const told = [{ role: "user", content: `do it\n\n${one}` }, answer, { role: "user", content: one }];
    expect(withNote(told, null)).toEqual([{ role: "user", content: "do it" }, answer]);
    expect(withNote(told, two)).toEqual([{ role: "user", content: "do it" }, answer, { role: "user", content: two }]);
    expect(withNote(told, one)).toBe(told);
    // A person who quotes the beginning of a note keeps every word of theirs.
    const quoted = "You wrote: Connector tools that are NOT available to you in this step: why?";
    expect(withNote([{ role: "user", content: `${quoted}\n\n${one}` }], null)).toEqual([{ role: "user", content: quoted }]);
    const many = (await tellWithheld(step(), Array.from({ length: 13 }, (_, i) => tool("mcp_demo_t" + i)), []))!.agent;
    expect(withNote([{ role: "user", content: `do it\n\n${many}` }], null)).toEqual([{ role: "user", content: "do it" }]);
    const plain = [{ role: "user", content: "do it" }, answer];
    expect(withNote(plain, null)).toBe(plain);
  });

  it("names every connector tool of the agent when nothing could be read, and nothing else", () => {
    expect(unreadNote(["web_search", "mcp_demo_read"], false)!.person).toBe("This step had to do without these connector tools: read (demo). Why could not be read.");
    expect(unreadNote(["web_search"], false)).toBeNull();
  });

  it("does not wait for the notice to the company", async () => {
    db.notice.mockReturnValue(new Promise(() => undefined));
    expect(await tellWithheld(step({ trigger: "scheduled", mcpActor: null }), [tool("mcp_demo_read")], [])).not.toBeNull();
  });

  it("reads a long run of spaces in no time", () => {
    const asked = [{ role: "user", content: " ".repeat(200_000) + "do it" + "\n".repeat(200_000) }];
    const from = performance.now();
    expect(withNote(asked, null)).toBe(asked);
    expect(performance.now() - from).toBeLessThan(2_000);
  });

  it("says that a permission is over only when nothing else explains the refusal", async () => {
    const refused = Object.assign(new Error("no"), { statusCode: 404 });
    for (const status of ["WAITING_APPROVAL", "PAUSED"]) {
      db.run.mockResolvedValueOnce({ status });
      expect(await refusalText(refused, "run", "t")).toBe(PERMISSION_WAITS);
    }
    db.run.mockResolvedValueOnce({ status: "RUNNING" });
    expect(await refusalText(refused, "run", "t")).toBe(PERMISSION_OVER);
    db.run.mockRejectedValueOnce(new Error("down"));
    expect(await refusalText(refused, "run", "t")).toBe(PERMISSION_UNREAD);
    expect(await refusalText(new Error("down"), "run", "t")).toBe(PERMISSION_UNREAD);
  });

  it("reads who started the run as its tenant, which the worker is not", async () => {
    db.actor.mockImplementation(async () => ({ userId: currentTenantId() }));
    expect(await starterMark("run", "t")).toEqual({ userId: "t" });
  });

  it("finds the refused calls of every leg on the row of the step, and is silent when they cannot be read", async () => {
    db.calls.mockResolvedValueOnce([{ toolName: "mcp_demo_read", error: PERMISSION_OVER }]).mockRejectedValueOnce(new Error("down"));
    expect(await permissionOverInStep("s", "t")).toContain("read (demo)");
    expect(await permissionOverInStep("s", "t")).toBe("");
  });

  it("names a tool once whose permission ended while the step worked", () => {
    const call = (name: string, error?: string) => ({ toolCalls: [{ name, error }] });
    expect(permissionOverText([call("mcp_demo_read"), call("mcp_demo_read", "other"), {}])).toBe("");
    expect(permissionOverText([call("mcp_demo_read", PERMISSION_OVER), call("mcp_demo_read", PERMISSION_OVER)])).toMatch(/not sent: read \(demo\)\.$/);
  });
});
