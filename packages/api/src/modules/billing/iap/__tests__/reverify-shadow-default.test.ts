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
    // same parsing as config/env.ts: ENABLED and SHADOW are true only for "true"; DRY_RUN is closed unless exactly "false"
    const enabled = composeDefault("IAP_REVERIFY_ENABLED") === "true";
    const shadow = composeDefault("IAP_REVERIFY_SHADOW") === "true";
    const dryRun = composeDefault("IAP_REVERIFY_DRY_RUN") !== "false";
    const r = await sweepIapReverify({ enabled, dryRun, shadow, configured: false });
    expect(r.mode).toBe("shadow");
    expect(r.dryRun).toBe(true);
  });
});
