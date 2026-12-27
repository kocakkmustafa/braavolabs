import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { teamDispatch, withTeamActor } from "../team-model-policy";
const findFirst = vi.hoisted(() => vi.fn());
vi.mock("../../lib/db", () => ({ prisma: { companyMember: { findFirst } } }));
const actor = { tenantId: "a", userId: "u", role: "ADMIN" };
const model = { provider: "CEREBRAS" as const, model: "gpt-oss-120b" };
const rule = { tenantId: "a", companyId: "c", allowed: [model], maxEffort: "medium" };
const dispatch = () => teamDispatch("a")!({ ...model, apiKey: "" }, "high");
beforeEach(() => {
  vi.stubEnv("TEAM_MODEL_POLICIES", JSON.stringify([rule]));
  findFirst.mockReset().mockResolvedValue({ user: { role: "ADMIN" } });
});
afterEach(() => vi.unstubAllEnvs());
it("caps a request and checks current role and membership at each attempt", async () => {
  await withTeamActor(actor, "c", async () => {
    expect(await dispatch()).toBe("medium");
    expect(findFirst.mock.calls[0][0].where).toEqual({
      tenantId: "a", companyId: "c", userId: "u", company: { tenantId: "a" }, user: { tenantId: "a" },
    });
    findFirst.mockResolvedValueOnce({ user: { role: "MEMBER" } }).mockResolvedValueOnce(null);
    await expect(dispatch()).rejects.toThrow("Team model");
    await expect(dispatch()).rejects.toThrow("Team model");
  });
});
it("says apart whether a rule refused or the rules could not be read; the text is one", async () => {
  await withTeamActor(actor, "c", async () => {
    findFirst.mockRejectedValueOnce(new Error("db")).mockResolvedValueOnce(null);
    const unread = await dispatch().then(() => null, (e: unknown) => e as Error & { rulesUnreadable: boolean });
    const refused = await dispatch().then(() => null, (e: unknown) => e as Error & { rulesUnreadable: boolean });
    expect([unread!.rulesUnreadable, refused!.rulesUnreadable]).toEqual([true, false]);
    expect(unread!.message).toBe(refused!.message);
  });
});
it("does not borrow another company or tenant or trust missing attribution", async () => {
  expect(() => teamDispatch("a")).toThrow();
  expect(() => withTeamActor(actor, "other", () => teamDispatch("a"))).toThrow();
  expect(() => withTeamActor(actor, "c", () => teamDispatch("b"))).toThrow();
  expect(() => withTeamActor(actor, "c", () => teamDispatch("a", {tenantId:"a",companyId:"other"}))).toThrow();
});
it("fails closed on ambiguous or malformed policy", () => {
  for (const raw of ["", "{}", JSON.stringify([rule,rule]), JSON.stringify([{...rule,maxEffort:"max"}])]) {
    vi.stubEnv("TEAM_MODEL_POLICIES",raw);
    expect(() => withTeamActor(actor, "c", () => teamDispatch("a"))).toThrow();
  }
});
it("leaves unconfigured installations untouched", () => {
  vi.stubEnv("TEAM_MODEL_POLICIES", undefined);
  expect(teamDispatch("a")).toBeUndefined();
  expect(findFirst).not.toHaveBeenCalled();
});
it("isolates concurrent company decisions for the same user and model", async () => {
  vi.stubEnv("TEAM_MODEL_POLICIES", JSON.stringify([rule, { ...rule, companyId:"d", maxEffort:"low" }]));
  const results = await Promise.all(["c","d"].map(companyId => withTeamActor(actor, companyId, async () => {
    await Promise.resolve();
    return dispatch();
  })));
  expect(results).toEqual(["medium","low"]);
});
it("rejects an unverified endpoint, a provider alias and unsupported implicit effort", async () => {
  await withTeamActor(actor, "c", async () => {
    const authorize = teamDispatch("a")!;
    await expect(authorize({...model, apiKey:"",baseUrl:"https://proxy.invalid"})).rejects.toThrow("Team model");
    await expect(authorize({...model, apiKey:"",provider:"OPENAI"})).rejects.toThrow("Team model");
    vi.stubEnv("TEAM_MODEL_POLICIES", JSON.stringify([{...rule,allowed:[{provider:"OPENAI",model:"gpt-4o"}]}]));
    await expect(teamDispatch("a")!({provider:"OPENAI",model:"gpt-4o",apiKey:""})).rejects.toThrow("Team model");
    // the caller's own unsupported effort is still named as such
    await expect(teamDispatch("a")!({provider:"OPENAI",model:"gpt-4o",apiKey:""}, "low")).rejects.toThrow("effort");
  });
});
