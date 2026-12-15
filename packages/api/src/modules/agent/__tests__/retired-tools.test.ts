import { describe, expect, it } from "vitest";
import { getTool, getToolsForAgent } from "../registry";
import { filterRunnableAgentTools, registeredNames } from "../tool-policy";
import { applyNaturalLanguageEdit } from "../nl-editor";
import { SAFE_TOOL_SET, STARTER_TEMPLATES } from "../../starter/starter-templates";

const retired = ["web_search", "analyze_trends", "generate_post", "generate_content_strategy"];

describe("BRA-139 retired tools", () => {
  it.each(retired)("does not expose %s in the registry or starter agents", (name) => {
    expect(getTool(name)).toBeUndefined();
    expect(SAFE_TOOL_SET.has(name)).toBe(false);
    for (const agent of STARTER_TEMPLATES.flatMap(t => t.agents)) {
      expect(agent.tools).not.toContain(name);
      expect(agent.systemPrompt).not.toContain(name);
    }
  });

  it("keeps working tools on older agents", async () => {
    const stored = [...retired, "create_draft"];
    expect(getToolsForAgent(stored).map(t => t.name)).toEqual(["create_draft"]);
    expect(await filterRunnableAgentTools({ stored, tenantId: "tenant", role: "OWNER" }))
      .toEqual({ runnable: ["create_draft"], dropped: retired });
  });

  it("can remove old aliases but cannot add retired tools", () => {
    const edit = (instruction: string, tools: string[]) => applyNaturalLanguageEdit({
      instruction, registeredTools: registeredNames(),
      currentConfig: { tools, name: "A", role: "writer", systemPrompt: "base", model: "model", temperature: 0.7, maxTokens: 1024 },
    });
    expect(edit("remove search tool", ["web_search"]).updatedConfig.tools).toEqual([]);
    expect(edit("remove post generation tool", ["generate_post"]).updatedConfig.tools).toEqual([]);
    expect(edit("add web search and email", []).droppedTools).toEqual(["web_search"]);
  });
});

it("preserves ad_spend approval metadata and refuses execution without a provider", async () => {
  const tool = getTool("ad_spend")!;
  expect(tool.description).toContain("unavailable");
  expect(tool.meta).toMatchObject({ requiresApproval: true, riskLevel: "high", moneyTouching: true });
  await expect(tool.handler({ companyId: "test", platform: "google_ads", budgetUsd: 10, campaign: "test" }))
    .rejects.toThrow("Ad spending is unavailable");
});
