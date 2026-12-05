import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { planLimitHint, SUBSCRIBE_IN_APP_COPY } from "./subscription-copy";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");

// BRA-269: pipeline/router.ts is in open PR #380 (Onay); its two-line change follows after that merges.
// This list may only shrink.
const PENDING_FILES = new Set(["modules/pipeline/router.ts"]);

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      if (entry !== "__tests__" && entry !== "node_modules") sourceFiles(path, out);
    } else if (path.endsWith(".ts") && !path.endsWith(".test.ts") && !path.endsWith(".spec.ts")) out.push(path);
  }
  return out;
}

describe("plan-limit copy (BRA-269)", () => {
  it("points an account without a subscription (limit 0) at the iOS app", () => {
    expect(planLimitHint(0)).toBe(` ${SUBSCRIBE_IN_APP_COPY}`);
  });

  it("gives no purchase hint for a real cap on a subscribed plan or an unlimited one", () => {
    for (const limit of [1, 3, 5, 20, -1]) expect(planLimitHint(limit)).toBe("");
  });

  it("no API message tells the user to 'Upgrade' without a channel", () => {
    const offenders = sourceFiles(SRC)
      .filter((file) => !PENDING_FILES.has(relative(SRC, file)))
      .filter((file) => /\bUpgrade (to |your plan|or )/.test(readFileSync(file, "utf8")))
      .map((file) => relative(SRC, file));
    expect(offenders).toEqual([]);
  });

  it("the pending-file allowlist is still needed (shrink it when the file is fixed)", () => {
    for (const file of PENDING_FILES) {
      expect(/\bUpgrade (to |your plan|or )/.test(readFileSync(join(SRC, file), "utf8")), file).toBe(true);
    }
  });
});
