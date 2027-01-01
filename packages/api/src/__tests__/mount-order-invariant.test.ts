import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Mount-order invariant (BR-P0-004).
 *
 * Express matches mounts in registration order. A router mounted at a GENERAL
 * prefix gets first refusal on every path beneath it — and several routers here
 * apply authMiddleware through a PATHLESS `router.use(subRouter)`, which then
 * shadows every sub-path, auth-gating routes that were never meant to be gated.
 *
 * That defect shipped TWICE in two consecutive commits:
 *   - /billing before /billing/iap silently 401'd Apple App Store Server
 *     Notifications V2 and Google Play RTDN for months — renewals,
 *     cancellations and refunds never reached MobileSubscription;
 *   - /marketplace before /marketplace/templates broke the template catalog
 *     the moment its public routes were marked system-scoped.
 *
 * A per-path regression test caught the first and missed the second, because
 * it was hard-coded to /billing/**. This checks the INVARIANT instead: when one
 * mount path is a prefix of another, the more specific one must be registered
 * first. That is order-independent of which routers happen to use auth today.
 */
const SRC = readFileSync(join(__dirname, "..", "index.ts"), "utf8");

/**
 * Every `app.use(<path>, …)` / `api.use(<path>, …)` in registration order.
 *
 * Scans for the call, then walks the balanced argument list — so a mount split
 * across lines (what Prettier produces once the line exceeds print width) is
 * still seen. A mount whose path is NOT a plain string literal (template
 * literal, variable) is returned with `path: null` and FAILS the suite rather
 * than being skipped: a check that silently stops seeing a mount is worse than
 * no check, which is the whole lesson of the two shadowing bugs below.
 */
function mounts(): Array<{ line: number; path: string | null; router: string; raw: string }> {
  const out: Array<{ line: number; path: string | null; router: string; raw: string }> = [];
  const call = /\b(?:app|api)\.use\(/g;
  let m: RegExpExecArray | null;
  while ((m = call.exec(SRC))) {
    // Walk to the matching close paren so multi-line calls are captured whole.
    let depth = 1;
    let i = m.index + m[0].length;
    for (; i < SRC.length && depth > 0; i++) {
      const ch = SRC[i];
      if (ch === "(") depth++;
      else if (ch === ")") depth--;
    }
    const raw = SRC.slice(m.index, i);
    const args = raw.slice(m[0].length, -1).trim();
    const line = SRC.slice(0, m.index).split("\n").length;

    // `app.use(router)` with no path — not a prefix mount, nothing to order.
    const firstArg = args.split(",")[0]?.trim() ?? "";
    if (!firstArg.startsWith('"') && !firstArg.startsWith("'") && !firstArg.startsWith("`")) continue;

    const lit = /^["']([^"']+)["']$/.exec(firstArg);
    const router = (args.split(",")[1] ?? "").trim().split(/[^A-Za-z0-9_]/)[0] || "<inline>";
    out.push({ line, path: lit ? lit[1]! : null, router, raw: raw.slice(0, 60) });
  }
  return out;
}

const isPrefixOf = (general: string, specific: string) =>
  specific !== general && specific.startsWith(general.replace(/\/$/, "") + "/");

describe("index.ts mount order", () => {
  it("sees every path mount (a parser that goes blind must fail, not pass)", () => {
    // Pinned exactly, not as a floor: if index.ts is reformatted and the parser
    // silently stops seeing mounts, every assertion below would pass vacuously.
    // Update this number deliberately when a mount is genuinely added/removed.
    // 45 → 46: BRA-P1-05-N1 added `/bench/compare` (benchCompareRouter).
    // 46 → 47: BRA-P1-03-N1 added `/tenant-repos` (tenantRepoRouter, behind TENANT_REPOS_ENABLED).
    // 47 → 48: community skill registry added `/skills` (skillsRegistryRouter).
    // 48 → 49: outbound legal guards added `/public/unsubscribe` (unsubscribeRouter, signed token, no auth).
    // 49 → 50: BRA-240 PR-B added `/inbox` (inboxRouter, tenant-wide waiting counts).
    // 50 → 52: BRA-235 bounded JSON parser and device pairing router.
    // 52 → 53: BRA-053 Slack customer OAuth.
    // 53 → 54: BRA-532 knowledge selection bridge at `/memory` (before memoryRouter, 404 while KNOWLEDGE_SELECTION is off).
    // 54 → 55: BRA-428 G21 executor transport `/executor/v1` (404 while EXECUTOR_CONTRACT is off).
    // 55 → 56: BRA-424 KOD-09 coding completion receipt `/coding-completions/v1` (404 while CODING_COMPLETION_RECEIPTS is off).
    // 56 → 57: BIL-05 approval frames `/approval-frames/v1` (404 while APPROVAL_FRAMES is off).
    // 57 → 58: AJS-03 b agent budget setter `/agents` (agentBudgetRouter, PATCH /:id/budget, ADMIN+).
    // 58 → 59: EKP-03 member's own provider keys `/member-provider-keys` (404 while MEMBER_PROVIDER_KEYS is off).
    // 59 → 60: BRA-483 ENT-03 skill install issuer `/skill-install/v1` (404 while SKILL_INSTALL_AUTHORITY is off).
    // 60 → 61: MAL-01 b client usage reports `/spend` (usageReportRouter, 404 while PROVIDER_SPEND_CAP is off, ADMIN).
    // 61 → 62: MOB-12 Watch decisions `/watch-decisions/v1` (404 while WATCH_DECISIONS is off).
    // 62 → 63: BRA-474 ONY-06 c site permissions `/site-permissions/v1` (404 while EXECUTOR_CONTRACT or EXACT_ACTION_APPROVAL is off).
    // 63 → 64: BRA-408 AJS-08 b signed phone Stop `/paired-stops/v1` (404 while PAIRED_PHONE_STOP is off).
    // 64 → 65: AJS-10 c Telegram channel `/telegram/v1` (404 while TELEGRAM_CHANNEL is off).
    // 65 → 66: support closes an account, `/ops/account-closures` (404 while ACCOUNT_CLOSURE is off).
    // 66 → 67: KOD-10 client session reservations `/spend/session-holds` (404 while PROVIDER_SPEND_CAP is off).
    // 67 → 68: KOD-13 deploy health and repair rounds `/companies` (deployHealthRouter, 404 while DEPLOY_HEALTH_CORRELATION is off).
    // 68 → 69: KOD-07 draft review (404 while ARTIFACT_REVIEW is off).
    // 69 → 70: EK4-06 measured use beside the quotas `/quotas` (404 while HOSTED_USAGE_METER is off).
    // 70 → 71: ONY-09 approved outbound destinations `/egress-rules` (404 while EGRESS_RULES_APPROVAL and EGRESS_RULES_ENFORCE are off).
    // 71 → 72: ENT-03 body parser of `/skill-install/v1/consume` (reads nothing while SKILL_INSTALL_AUTHORITY is off).
    // 72 → 73: OTO-02 an outside flow asks for an approval, `/hooks/outside/asks` (passes on while OUTSIDE_APPROVAL_ASKS is off).
    // 73 → 74: GUV-01 support removes a lost second step, `/ops/second-step` (404 while SECOND_STEP_SIGN_IN is off).
    // 74 → 75: EKP-12 skill texts a company shares, `/team-skills` (404 while TEAM_SKILLS is off).
    expect(mounts().length).toBe(75);
  });

  it("mounts /bench/compare before the public /bench router (BRA-P1-05-N1)", () => {
    // The ADMIN-gated compare router must win over the public leaderboard
    // router at `/bench`; the generic prefix check below covers it too, but
    // pin it by name so a removal of either mount cannot pass silently.
    const all = mounts();
    const compare = all.findIndex((m) => m.path === "/bench/compare");
    const bench = all.findIndex((m) => m.path === "/bench");
    expect(compare).toBeGreaterThanOrEqual(0);
    expect(bench).toBeGreaterThanOrEqual(0);
    expect(compare).toBeLessThan(bench);
  });

  it("refuses a mount path it cannot statically read", () => {
    // A template-literal or variable path would be invisible to the ordering
    // check. Fail loudly rather than skipping it.
    const opaque = mounts().filter((m) => m.path === null);
    expect(opaque.map((m) => `line ${m.line}: ${m.raw}`)).toEqual([]);
  });

  it("never mounts a general prefix before a more specific one", () => {
    const all = mounts();
    const violations: string[] = [];
    all.forEach((general, i) => {
      all.slice(i + 1).forEach((specific) => {
        if (general.path && specific.path && isPrefixOf(general.path, specific.path)) {
          violations.push(
            `"${general.path}" (${general.router}, line ${general.line}) is mounted BEFORE ` +
              `"${specific.path}" (${specific.router}, line ${specific.line}) — ` +
              `${general.router} will shadow it. Move the more specific mount first.`,
          );
        }
      });
    });
    expect(violations).toEqual([]);
  });

  it("the check itself detects a planted violation", () => {
    // Proves the assertion above can fail — otherwise a regex that stops
    // matching would make this suite permanently, silently green.
    const planted = [
      { line: 1, path: "/billing", router: "billingRouter" },
      { line: 2, path: "/billing/iap", router: "iapRouter" },
    ];
    const found = planted.some((g, i) =>
      planted.slice(i + 1).some((s) => isPrefixOf(g.path, s.path)),
    );
    expect(found).toBe(true);
  });
});
