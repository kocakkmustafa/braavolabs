/**
 * D-005 (E5/T4) — pure risk derivation for dynamic connector tools.
 *
 * A remote connector tool has no static ToolMeta, so its approval / money
 * gate is derived from its name + description. These tests pin the
 * fail-safe contract: money verbs → moneyTouching (gated everywhere),
 * mutating verbs → high + approval, read verbs → low, ambiguous → medium +
 * approval (never low).
 */
import { afterEach, describe, it, expect, vi } from "vitest";
import {
  connectorCallsAlwaysAsk,
  deriveConnectorToolMeta,
  type PublisherRiskHint,
} from "../connector-tool-risk";
import {
  isMoneyTouching,
  requiresApprovalForAutonomy,
} from "../../agent/registry";
import { classifyTool } from "../../agent/tool-policy";
import { pricedConnectorMeta } from "../connector-spend";

describe("deriveConnectorToolMeta — money verbs → moneyTouching (rule #3)", () => {
  for (const name of [
    "charge_card",
    "transfer_funds",
    "wire_payment",
    "issue_refund",
    "create_payout",
    "purchase_item",
  ]) {
    it(`${name} is money-touching + high + approval`, () => {
      const meta = deriveConnectorToolMeta(name, "");
      expect(meta.moneyTouching).toBe(true);
      expect(meta.riskLevel).toBe("high");
      expect(meta.requiresApproval).toBe(true);
      expect(isMoneyTouching(meta)).toBe(true);
      // Gated at EVERY autonomy level.
      for (const lvl of ["SUPERVISED", "BALANCED", "AUTONOMOUS"] as const) {
        expect(requiresApprovalForAutonomy(meta, lvl)).toBe(true);
      }
    });
  }

  it("derives money from the DESCRIPTION even when the name is neutral", () => {
    const meta = deriveConnectorToolMeta("run_action", "Charges the customer's card for the order");
    expect(meta.moneyTouching).toBe(true);
  });
});

describe("deriveConnectorToolMeta — mutating verbs → high + approval", () => {
  for (const name of [
    "delete_record",
    "remove_user",
    "send_email",
    "post_message",
    "deploy_site",
    "create_ticket",
    "update_row",
    "revoke_key",
  ]) {
    it(`${name} is high risk + requiresApproval, not money`, () => {
      const meta = deriveConnectorToolMeta(name, "");
      expect(meta.riskLevel).toBe("high");
      expect(meta.requiresApproval).toBe(true);
      // Explicitly non-money so it isn't false-money-gated under AUTONOMOUS.
      expect(meta.moneyTouching).toBe(false);
      expect(isMoneyTouching(meta)).toBe(false);
      // Gated under SUPERVISED and BALANCED (high risk).
      expect(requiresApprovalForAutonomy(meta, "SUPERVISED")).toBe(true);
      expect(requiresApprovalForAutonomy(meta, "BALANCED")).toBe(true);
    });
  }
});

describe("deriveConnectorToolMeta — read verbs → low, no approval", () => {
  for (const name of [
    "list_items",
    "get_record",
    "read_file",
    "search_contacts",
    "fetch_status",
    "query_db",
  ]) {
    it(`${name} is low risk + no approval`, () => {
      const meta = deriveConnectorToolMeta(name, "");
      expect(meta.riskLevel).toBe("low");
      expect(meta.requiresApproval).toBe(false);
      expect(isMoneyTouching(meta)).toBe(false);
      // Runs freely even under SUPERVISED (loop must not stall on reads).
      expect(requiresApprovalForAutonomy(meta, "SUPERVISED")).toBe(false);
    });
  }
});

describe("deriveConnectorToolMeta — fail-safe defaults", () => {
  it("ambiguous verb (no read/high/money signal) → medium + approval", () => {
    const meta = deriveConnectorToolMeta("frobnicate_widget", "does a thing");
    expect(meta.riskLevel).toBe("medium");
    expect(meta.requiresApproval).toBe(true);
    // SUPERVISED pauses on medium; AUTONOMOUS lets it through (non-money).
    expect(requiresApprovalForAutonomy(meta, "SUPERVISED")).toBe(true);
    expect(requiresApprovalForAutonomy(meta, "AUTONOMOUS")).toBe(false);
  });

  it("empty name + empty description → medium + approval (never silently low)", () => {
    const meta = deriveConnectorToolMeta("", "");
    expect(meta.riskLevel).toBe("medium");
    expect(meta.requiresApproval).toBe(true);
  });

  it("does NOT falsely match a substring (undeletable ≠ delete)", () => {
    const meta = deriveConnectorToolMeta("mark_undeletable", "flag a row as protected");
    expect(meta.riskLevel).not.toBe("high");
  });

  it("splits camelCase so deleteRecord matches 'delete'", () => {
    const meta = deriveConnectorToolMeta("deleteRecord", "");
    expect(meta.riskLevel).toBe("high");
    expect(meta.requiresApproval).toBe(true);
  });
});

describe("deriveConnectorToolMeta — publisher hint only raises risk", () => {
  it("hint 'money' forces money-touching even on a neutral name", () => {
    const meta = deriveConnectorToolMeta("do_thing", "", undefined, "money" as PublisherRiskHint);
    expect(meta.moneyTouching).toBe(true);
  });

  it("hint 'high' forces high + approval", () => {
    const meta = deriveConnectorToolMeta("do_thing", "", undefined, "high");
    expect(meta.riskLevel).toBe("high");
    expect(meta.requiresApproval).toBe(true);
  });

  it("a money VERB wins even if the publisher hints 'low'", () => {
    const meta = deriveConnectorToolMeta("charge_card", "", undefined, "low");
    expect(meta.moneyTouching).toBe(true);
    expect(meta.riskLevel).toBe("high");
  });
});

describe("CONNECTOR_CALLS_ALWAYS_ASK", () => {
  const SWITCH = "CONNECTOR_CALLS_ALWAYS_ASK";
  const LEVELS = ["SUPERVISED", "BALANCED", "AUTONOMOUS"] as const;
  const HINTS: PublisherRiskHint[] = [undefined, "low", "medium", "high", "money"];
  const LOW = '{"requiresApproval":false,"riskLevel":"low","moneyTouching":false}';
  const MEDIUM = '{"requiresApproval":true,"riskLevel":"medium","moneyTouching":false}';
  const HIGH = '{"requiresApproval":true,"riskLevel":"high","moneyTouching":false}';
  const MONEY = '{"requiresApproval":true,"riskLevel":"high","moneyTouching":true}';
  /** name, description, and the result with the switch off for each publisher hint in the order of HINTS. */
  const TABLE: Array<[string, string | undefined, string[]]> = [
    ["get_status", "Shows the status", [LOW, LOW, MEDIUM, HIGH, MONEY]],
    ["listItems", undefined, [LOW, LOW, MEDIUM, HIGH, MONEY]],
    ["frobnicate_widget", "Does a thing", [MEDIUM, LOW, MEDIUM, HIGH, MONEY]],
    ["", "", [MEDIUM, LOW, MEDIUM, HIGH, MONEY]],
    ["delete_record", "Gets rid of a row", [HIGH, HIGH, HIGH, HIGH, MONEY]],
    ["charge_card", "Reads and charges a card", [MONEY, MONEY, MONEY, MONEY, MONEY]],
    ["run_action", "Refunds the order", [MONEY, MONEY, MONEY, MONEY, MONEY]],
  ];
  const derive = (name: string, description: string | undefined, hint: PublisherRiskHint) => deriveConnectorToolMeta(name, description, { type: "object" }, hint);

  afterEach(() => vi.unstubAllEnvs());

  it.each([undefined, "", "false", "0", "1", "TRUE", " true"])("is off with %j and then changes no byte of any result", (value) => {
    vi.stubEnv(SWITCH, value);
    expect(connectorCallsAlwaysAsk()).toBe(false);
    for (const [name, description, off] of TABLE) {
      expect(HINTS.map((hint) => JSON.stringify(derive(name, description, hint)))).toEqual(off);
    }
  });

  it("on: every input asks at every autonomy level, and money stays as classified", () => {
    vi.stubEnv(SWITCH, "true");
    for (const [name, description, off] of TABLE) {
      HINTS.forEach((hint, i) => {
        const meta = derive(name, description, hint);
        expect(meta).toEqual({ requiresApproval: true, alwaysRequiresApproval: true, riskLevel: "high", moneyTouching: off[i] === MONEY });
        for (const level of LEVELS) expect(requiresApprovalForAutonomy(meta, level)).toBe(true);
        expect(classifyTool("mcp_demo_x", new Map([["mcp_demo_x", meta]]))).toBe("elevated");
      });
    }
  });

  it("on: a priced tool keeps it", () => {
    vi.stubEnv(SWITCH, "true");
    expect(pricedConnectorMeta(derive("get_status", "", undefined), { ceilingUsd: 2 })).toMatchObject({
      requiresApproval: true, alwaysRequiresApproval: true, riskLevel: "high", moneyTouching: true, paidBy: "tenant",
    });
  });

  it("is read for each call, so nothing keeps an older answer", () => {
    vi.stubEnv(SWITCH, "true");
    expect(derive("get_status", "", undefined).alwaysRequiresApproval).toBe(true);
    vi.stubEnv(SWITCH, "false");
    expect(JSON.stringify(derive("get_status", "", undefined))).toBe(LOW);
  });
});
