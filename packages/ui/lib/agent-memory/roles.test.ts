/** SOH-08: an owner chooses which agent roles read one entry. */
import { expect, it, vi } from "vitest";
import { parseRoles, roleSetting, undecided, type RolePort, type Roles, type RoleView } from "./roles";
import { companyId } from "./testing";

const version = "memory-roles.v1", id = "m1";
const companyRoles = ["analyst", "writer"];
const answer = (roles: Roles, more: object = {}) => ({ version, id, roles, companyRoles, ...more });

async function setup(roles: Roles = null) {
  const here = { now: true };
  /** What the server holds. */
  const held = { roles };
  const read = vi.fn<RolePort["read"]>(async () => answer(held.roles));
  const change = vi.fn<RolePort["change"]>(async (_id, { to }) => { held.roles = to; return { version, id, roles: to }; });
  let view: RoleView = { state: "loading" };
  const setting = roleSetting({ companyId, id, port: { read, change }, valid: () => here.now, publish: next => { view = next; } });
  await setting.load();
  function at<K extends RoleView["state"]>(state: K) {
    if (view.state !== state) throw new Error(`Expected ${state}, got ${view.state}`);
    return view as Extract<RoleView, { state: K }>;
  }
  const choosing = () => { at("shown").choose(); return at("choosing"); };
  const settled = () => vi.waitFor(() => { if (view.state === "loading") throw new Error("busy"); });
  return { here, held, read, change, setting, at, choosing, settled, view: () => view };
}

it("shows the choice, sends a new one once with what was seen, and says what the server holds then", async () => {
  const h = await setup();
  expect(h.at("shown")).toMatchObject({ roles: null });
  const choosing = h.choosing();
  expect(choosing.choices).toEqual([{ role: "analyst", gone: false }, { role: "writer", gone: false }]);
  expect(h.change).not.toHaveBeenCalled();
  choosing.save(["writer", "analyst"]);
  choosing.save([]);
  await h.settled();
  expect(h.change.mock.calls.map(call => call.slice(0, 2))).toEqual([[id, { version, companyId, confirmed: true, from: null, to: ["analyst", "writer"] }]]);
  expect(h.at("shown")).toMatchObject({ roles: ["analyst", "writer"], outcome: "done" });
  h.choosing().save([]);
  await h.settled();
  expect(h.at("shown")).toMatchObject({ roles: [], outcome: "done" });
  h.choosing().save(null);
  await h.settled();
  expect(h.at("shown")).toMatchObject({ roles: null, outcome: "done" });
});

it("sends nothing for the same choice, a cancel, or a role that was not offered", async () => {
  const h = await setup(["gone", "writer"]);
  const choosing = h.choosing();
  expect(choosing.choices.at(-1)).toEqual({ role: "gone", gone: true });
  choosing.save(["writer", "gone"]);
  choosing.save(["writer", "gone", "stranger"]);
  expect(h.change).not.toHaveBeenCalled();
  choosing.cancel();
  choosing.save([]);
  expect(h.at("shown")).not.toHaveProperty("outcome");
  expect(h.change).not.toHaveBeenCalled();
});

it.each([[409, "changed"], [500, "failed"], [undefined, "failed"]] as const)("tells why it was refused (%s) and shows what stands there", async (status, outcome) => {
  const h = await setup();
  h.change.mockImplementationOnce(async () => { if (status === 409) h.held.roles = ["analyst"]; throw { status }; });
  h.choosing().save(["writer"]);
  await h.settled();
  expect(h.at("shown")).toMatchObject({ roles: status === 409 ? ["analyst"] : null, outcome });
  expect(h.change).toHaveBeenCalledOnce();
});

it("knows a choice that went through although its answer was lost, and one that did not in spite of its answer", async () => {
  const h = await setup();
  h.change.mockImplementationOnce(async (_id, { to }) => { h.held.roles = to; throw new Error("lost"); });
  h.choosing().save(["writer"]);
  await h.settled();
  expect(h.at("shown")).toMatchObject({ roles: ["writer"], outcome: "done" });
  h.change.mockImplementationOnce(async (_id, { to }) => ({ version, id, roles: to }));
  h.choosing().save(null);
  await h.settled();
  expect(h.at("shown")).toMatchObject({ roles: ["writer"], outcome: "changed" });
});

it("offers a new look after an error, and nothing after leaving or another sign-in", async () => {
  const h = await setup();
  h.read.mockRejectedValueOnce(new Error("offline"));
  h.choosing().save(["writer"]);
  await h.settled();
  h.at("error").retry();
  await h.settled();
  expect(h.at("shown")).toMatchObject({ roles: ["writer"] });
  for (const leave of [() => { h.here.now = false; }, () => { h.here.now = true; h.setting.dispose(); }]) {
    const before = h.at("shown");
    leave();
    before.choose();
    await h.setting.load();
    expect(h.view()).toBe(before);
  }
  const late = await setup();
  let finish!: (value: unknown) => void;
  late.change.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  late.choosing().save(["writer"]);
  late.setting.dispose();
  finish({ version, id, roles: ["writer"] });
  await new Promise(resolve => setTimeout(resolve));
  expect(late.view()).toEqual({ state: "loading", open: true });
  expect(late.read).toHaveBeenCalledOnce();
});

it("is undecided from the choice until it is known what the server holds, also over an error", async () => {
  const h = await setup();
  expect(undecided({ state: "loading" })).toBe(false);
  expect(undecided(h.view())).toBe(false);
  h.choosing().cancel();
  expect(undecided(h.view())).toBe(false);
  const choosing = h.choosing();
  expect(undecided(h.view())).toBe(true);
  h.read.mockRejectedValueOnce(new Error("offline"));
  choosing.save(["writer"]);
  expect([h.view().state, undecided(h.view())]).toEqual(["loading", true]);
  await h.settled();
  const failed = h.at("error");
  expect(undecided(failed)).toBe(true);
  failed.retry();
  expect([h.view().state, undecided(h.view())]).toEqual(["loading", true]);
  await h.settled();
  expect([h.view().state, undecided(h.view())]).toEqual(["shown", false]);
  // An entry that could not be read at first holds nobody up: nothing was chosen.
  h.read.mockRejectedValueOnce(new Error("offline"));
  await h.setting.load();
  expect(undecided(h.at("error"))).toBe(false);
});

it("refuses a strange answer", () => {
  expect(parseRoles(answer([]), id).roles).toEqual([]);
  for (const more of [{ id: "m2" }, { version: "v0" }, { roles: "writer" }, { roles: undefined }, { roles: [""] }, { roles: ["b", "a"] }, { roles: ["a", "a"] }, { companyRoles: null }, { more: 1 }]) {
    expect(() => parseRoles(answer(null, more), id)).toThrow();
  }
});
