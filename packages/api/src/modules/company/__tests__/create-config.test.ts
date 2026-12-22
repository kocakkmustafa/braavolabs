import { describe, expect, it } from "vitest";
import { companyCreateConfig } from "../create-config";

describe("ENT-07 c · config of a new company", () => {
  it("drops server-owned authority and unknown keys, keeps user settings", () => {
    const kept = { niche: "saas", channels: ["email"], modelMode: "DIRECT", autoSelection: { enabled: true }, monthlyBudgetUsd: 5 };
    expect(companyCreateConfig({
      ...kept, webhookSecret: "seeded", intakeSources: { github: { secret: "a".repeat(64) } }, providerSignatures: { stripe: {} }, _internal: false,
    })).toEqual(kept);
  });

  it("anything that is not an object becomes an empty config", () => {
    for (const v of [undefined, null, "x", ["webhookSecret"]]) expect(companyCreateConfig(v)).toEqual({});
  });
});
