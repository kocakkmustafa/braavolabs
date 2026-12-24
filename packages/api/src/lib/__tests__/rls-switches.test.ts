import { describe, expect, it } from "vitest";
import { assertRlsSwitchesAgree } from "../rls-switches";

describe("assertRlsSwitchesAgree", () => {
  it.each(["on", "ON", "true", "1"])("database %s: only with the API side on", (failClosed) => {
    expect(() => assertRlsSwitchesAgree([{ failClosed }], false)).toThrow(/RLS_BIND_SYSTEM_SCOPE/);
    expect(() => assertRlsSwitchesAgree([{ failClosed }], true)).not.toThrow();
  });
  it.each([null, "", "off", "false", "0"])("database %s: either", (failClosed) => {
    expect(() => assertRlsSwitchesAgree([{ failClosed }], false)).not.toThrow();
    expect(() => assertRlsSwitchesAgree([{ failClosed }], true)).not.toThrow();
  });
  it("an answer it does not know is no proof of a wrong pair", () => {
    expect(() => assertRlsSwitchesAgree([], false)).not.toThrow();
    expect(() => assertRlsSwitchesAgree(undefined, false)).not.toThrow();
  });
});
