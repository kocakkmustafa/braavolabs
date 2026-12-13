/**
 * BRA-297b — the production compose defaults of the Apple re-verification sweeper pin SHADOW mode:
 * ENABLED=true, SHADOW=true, DRY_RUN=true (write stays closed). The sweeper then runs in mode "shadow":
 * it reads Apple and decides, logs buckets, writes no right and no subscription row (only a Redis claim key).
 * Code-level defaults (config/env.ts) stay on the safe side (off); the default is set by the compose file only.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

const envMock = vi.hoisted(() => ({
  IAP_REVERIFY_ENABLED: false,
  IAP_REVERIFY_DRY_RUN: true,
  IAP_REVERIFY_SHADOW: false,
  IAP_REVERIFY_BATCH: 50,
  IAP_REVERIFY_INTERVAL_MIN: 60,
  APPLE_ISSUER_ID: "",
  APPLE_KEY_ID: "",
  APPLE_PRIVATE_KEY: "",
  APPLE_BUNDLE_ID: "",
}));
vi.mock("../../../../lib/db", () => ({ prisma: {} }));
vi.mock("../../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../../../config/env", () => ({ env: envMock }));
vi.mock("../../../../lib/redis", () => ({ redis: { set: vi.fn() } }));
vi.mock("../../../../lib/tenant-context", () => ({ runWithoutTenant: (_n: string, fn: () => unknown) => fn(), runWithTenant: (_t: string, fn: () => unknown) => fn() }));
vi.mock("../../entitlement-ledger.service", () => ({ recordEntitlementEvent: vi.fn(), reprojectEntitlement: vi.fn() }));
vi.mock("../apple", () => ({ verifyAppleReceipt: vi.fn() }));

import { sweepIapReverify } from "../reverify-sweeper";

const compose = readFileSync(
  resolve(dirname(fileURLToPath(import.meta.url)), "../../../../../../../ENV/compose.prod.yaml"),
  "utf8",
);
// Loads the REAL config/env.ts (bypassing the mock above) with exactly the given IAP_REVERIFY_* values in process.env.
const readRealEnv = async (vars: Record<string, string | undefined>) => {
  const saved: Record<string, string | undefined> = {};
  // placeholders only so the parser accepts the required fields (no real value is read or written)
  const filler = ["pad", "pad", "pad", "pad", "pad", "pad", "pad", "pad", "pad", "pad", "pad"].join("-"); // >= 32 chars, built from parts
  const required = {
    DATABASE_URL: ["postgresql", "://", "localhost", "/unused"].join(""),
    JWT_SECRET: filler,
    ENCRYPTION_KEY: filler,
  };
  for (const [k, v] of Object.entries({ ...required, ...vars })) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    vi.resetModules();
    const mod = await vi.importActual<typeof import("../../../../config/env")>("../../../../config/env");
    return mod.env;
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
};
const composeDefault = (name: string): string | undefined =>
  new RegExp(`^\\s+${name}: \\$\\{${name}:-([^}]*)\\}\\s*$`, "m").exec(compose)?.[1];

describe("BRA-297b — production compose defaults of the re-verification sweeper", () => {
  it("ENABLED=true, SHADOW=true, DRY_RUN=true (write stays closed)", () => {
    expect(composeDefault("IAP_REVERIFY_ENABLED")).toBe("true");
    expect(composeDefault("IAP_REVERIFY_SHADOW")).toBe("true");
    expect(composeDefault("IAP_REVERIFY_DRY_RUN")).toBe("true");
  });

  it("batch and interval stay at 50 rows per tick and one tick per hour", () => {
    expect(composeDefault("IAP_REVERIFY_BATCH")).toBe("50");
    expect(composeDefault("IAP_REVERIFY_INTERVAL_MIN")).toBe("60");
  });

  it("these three values run the sweeper in mode 'shadow' with writing closed", async () => {
    // the flags are read by the REAL config/env.ts parser (no copied parsing), fed with the compose defaults
    const real = await readRealEnv({
      IAP_REVERIFY_ENABLED: composeDefault("IAP_REVERIFY_ENABLED"),
      IAP_REVERIFY_SHADOW: composeDefault("IAP_REVERIFY_SHADOW"),
      IAP_REVERIFY_DRY_RUN: composeDefault("IAP_REVERIFY_DRY_RUN"),
    });
    const r = await sweepIapReverify({
      enabled: real.IAP_REVERIFY_ENABLED,
      dryRun: real.IAP_REVERIFY_DRY_RUN,
      shadow: real.IAP_REVERIFY_SHADOW,
      configured: false,
    });
    expect(r.mode).toBe("shadow");
    expect(r.dryRun).toBe(true);
  });
});

// The single write lock is IAP_REVERIFY_DRY_RUN. Rule: ONLY the exact string "false" opens write mode; every other value
// (unset, empty, any case/space variant, 0/1/yes/no, typos) stays a dry run. Fed to the real config/env.ts parser.
describe("BRA-297b — IAP_REVERIFY_DRY_RUN parsing (real config/env.ts reader, table)", () => {
  const cases: Array<[string, string | undefined, boolean]> = [
    ["undefined", undefined, true],
    ["empty string", "", true],
    ["true", "true", true],
    ["TRUE", "TRUE", true],
    [" true ", " true ", true],
    ["1", "1", true],
    ["0", "0", true],
    ["yes", "yes", true],
    ["no", "no", true],
    ["False", "False", true],
    ["FALSE", "FALSE", true],
    ["false + trailing space", "false ", true],
    ["leading space + false", " false", true],
    ["exact false", "false", false],
  ];
  it.each(cases)("DRY_RUN=%s → dry run %s", async (_label, raw, expectedDryRun) => {
    const real = await readRealEnv({ IAP_REVERIFY_DRY_RUN: raw });
    expect(real.IAP_REVERIFY_DRY_RUN).toBe(expectedDryRun);
  });
});
