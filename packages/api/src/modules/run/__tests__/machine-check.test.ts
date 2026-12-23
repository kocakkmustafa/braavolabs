/** MAL-12 — which UNVERIFIED run may still become a playbook: only one whose stored facts all say that it cannot touch code. */
import { describe, expect, it } from "vitest";
import { getToolNames } from "../../agent/registry";
import { NO_CODE_TOOLS, nothingToCheck, runHasNothingToCheck, type MachineCheckFacts } from "../machine-check";

const facts: MachineCheckFacts = {
  boundTools: [["crm_search_contacts", "create_draft"], []], outputs: [{ provider: "ANTHROPIC" }, { provider: "OPENAI" }],
  calledTools: ["crm_search_contacts"], evidence: [{ kind: "step", ref: "step:0" }],
};

describe("nothingToCheck", () => {
  it("accepts a run whose agents have and used only tools that cannot touch code", () => {
    expect(nothingToCheck(facts)).toBe(true);
    expect(nothingToCheck({ ...facts, evidence: [] })).toBe(true);
  });

  const cases: Array<[string, Partial<MachineCheckFacts>]> = [
    ["a code tool was called", { calledTools: ["crm_search_contacts", "create_pull_request"] }],
    ["a code tool is bound but was not called", { boundTools: [["crm_search_contacts", "create_pull_request"]] }],
    ["a connector's tool was called", { calledTools: ["mcp_github_git_commit"] }],
    ["a connector's tool is bound", { boundTools: [["mcp_p_abc_notes_read"]] }],
    ["a tool this code does not know", { calledTools: ["new_tool"] }],
    ["another spelling of a known tool", { calledTools: ["CRM_search_contacts"] }],
    ["one step's agent is not known", { boundTools: [["crm_search_contacts"], null] }],
    ["an agent's tool list is damaged", { boundTools: [{ all: true }] }],
    ["an entry of the list is damaged", { boundTools: [[7]] }],
    ["there is no step", { boundTools: [], outputs: [] }],
    ["one step ran on an enrolled computer", { outputs: [{ provider: "ANTHROPIC" }, { executor: { effectId: "e", computer: "c" } }] }],
    ["one step ran in the local claude program", { outputs: [{ provider: "ANTHROPIC" }, { content: "Done.", turns: 1 }] }],
    ["a step has no output", { outputs: [{ provider: "ANTHROPIC" }, null] }],
    ["a step's provider is damaged", { outputs: [{ provider: "ANTHROPIC" }, { provider: "" }] }],
    ["a step's output is missing", { outputs: [{ provider: "ANTHROPIC" }] }],
    ["no tool was called", { calledTools: [] }],
    ["a diff", { evidence: [{ kind: "diff", ref: "x" }] }],
    ["a pull request", { evidence: [{ kind: "pr", ref: "x" }] }],
    ["a failed test", { evidence: [{ kind: "test", ref: "x", ok: false }] }],
    ["an unclear test", { evidence: [{ kind: "test", ref: "x" }] }],
    ["damaged evidence", { evidence: [null] }],
    ["no receipt", { evidence: null }],
  ];
  it.each(cases)("refuses: %s", (_name, change) => expect(nothingToCheck({ ...facts, ...change })).toBe(false));

  it.each([["steps", 501, 1, false], ["tool names", 1, 501, false], ["neither", 500, 500, true]])("refuses a run with too many %s to read", async (_name, steps, calls, expected) => {
    const read = (rows: number, row: unknown) => async ({ take }: { take: number }) => Array.from({ length: Math.min(rows, take) }, () => row);
    const tx = {
      runStep: { findMany: read(steps, { output: { provider: "ANTHROPIC" }, agent: { tools: [] } }) },
      toolCall: { groupBy: read(calls, { toolName: "crm_search_contacts" }) },
      jobReceipt: { findFirst: async () => ({ evidence: [] }) },
    };
    expect(await runHasNothingToCheck(tx as never, "run-1", "tenant-1")).toBe(expected);
  });

  it("names only built-in tools, and none of the code or outside-control tools", () => {
    const builtIn = new Set(getToolNames());
    expect([...NO_CODE_TOOLS].filter((n) => !builtIn.has(n))).toEqual([]);
    for (const n of ["create_pull_request", "get_github_pr_status", "get_github_branch_status", "external_control"]) expect(NO_CODE_TOOLS.has(n)).toBe(false);
  });
});
