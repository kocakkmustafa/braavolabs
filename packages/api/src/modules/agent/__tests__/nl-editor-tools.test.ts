/** BRA-261 — NL-edit never proposes a tool name the registry does not have. Pure: no DB, no network. */
import { describe, it, expect } from "vitest";
import { PROVIDER_MODELS } from "../../../services/ai-client";
import { applyNaturalLanguageEdit, TOOL_ALIASES, type AgentConfig } from "../nl-editor";
import { registeredNames } from "../tool-policy";

const registered = registeredNames();
const base: AgentConfig = { name: "A", role: "writer", systemPrompt: "base", model: "claude-haiku-5-5", temperature: 0.7, maxTokens: 1024, tools: ["web_search"] };
const edit = (instruction: string, tools: string[] = base.tools) =>
  applyNaturalLanguageEdit({ instruction, currentConfig: { ...base, tools }, registeredTools: registered });

describe("alias table", () => {
  it.each(Object.entries(TOOL_ALIASES))("alias %j -> %j is a registered tool", (_phrase, name) => {
    expect(registered.has(name)).toBe(true);
  });
});

describe("add tool", () => {
  it("a known phrase becomes the REGISTERED name (the bug: it became post_to_linkedin and apply failed with 400)", () => {
    const r = edit("add linkedin posting tool");
    expect(r.updatedConfig.tools).toEqual(["web_search", "social_create_post"]);
    expect(r.droppedTools).toEqual([]);
  });
  it("a registered name typed with spaces is accepted as is", () => {
    expect(edit("add crm search contacts tool").updatedConfig.tools).toEqual(["web_search", "crm_search_contacts"]);
  });
  it.each([
    ["add sentiment analysis tool", "sentiment_analysis"],
    ["add hubspot", "hubspot"],
    ["add translation tool", "translation"],
    ["add foo bar tool", "foo_bar"],
  ])("%j: no registered tool -> NOT added, reported in droppedTools, nothing else invented", (instruction, name) => {
    const r = edit(instruction);
    expect(r.updatedConfig.tools).toEqual(["web_search"]);
    expect(r.changes).toEqual([]);
    expect(r.droppedTools).toEqual([name]);
    expect(r.summary).toMatch(new RegExp(`${name}.*not an available tool`));
  });
  it("the other changes of the SAME instruction are applied, not rejected (prompt)", () => {
    const r = edit("add sentiment analysis tool and make the tone more formal");
    expect(r.updatedConfig.tools).toEqual(["web_search"]);
    expect(r.updatedConfig.systemPrompt).toMatch(/formal/i);
    expect(r.changes.map((c) => c.field)).toEqual(["systemPrompt"]);
    expect(r.droppedTools).toEqual(["sentiment_analysis"]);
    expect(r.summary).toMatch(/Not added.*sentiment_analysis/);
  });
  it("the other changes of the SAME instruction are applied, not rejected (model) — and a valid tool in it is added", () => {
    const r = edit("add linkedin posting tool and use sonnet");
    expect(r.updatedConfig.tools).toEqual(["web_search", "social_create_post"]);
    expect(r.updatedConfig.model).toBe("claude-sonnet-5-5");
    expect(r.droppedTools).toEqual([]);
  });
  it("an unavailable tool next to a model change: model applied, tool reported", () => {
    const r = edit("add sentiment analysis tool, use sonnet");
    expect(r.updatedConfig.model).toBe("claude-sonnet-5-5");
    expect(r.updatedConfig.tools).toEqual(["web_search"]);
    expect(r.droppedTools).toEqual(["sentiment_analysis"]);
  });
  it("'add emojis' is the emoji rule, not a request for a tool called emojis (no false report)", () => {
    const r = edit("add emojis");
    expect(r.droppedTools).toEqual([]);
    expect(r.updatedConfig.tools).toEqual(["web_search"]);
    expect(r.updatedConfig.systemPrompt).toMatch(/emoji/i);
  });
  it("'add prompt: ...' never turns the sentence into a tool name", () => {
    const r = edit("add prompt: always be kind");
    expect(r.droppedTools).toEqual([]);
    expect(r.updatedConfig.tools).toEqual(["web_search"]);
  });
  it("an already present tool is a no-op", () => {
    const r = edit("add web search tool");
    expect(r.changes).toEqual([]);
    expect(r.droppedTools).toEqual([]);
  });
});

describe("invariant: whatever the instruction, every ADDED tool is registered", () => {
  const phrases = [...Object.keys(TOOL_ALIASES), "sentiment analysis", "hubspot crm", "seo", "a/b testing", "foo", "mcp_x", "../../etc", "x".repeat(200), "email_send", "social create post"];
  it.each(phrases)("add %j", (p) => {
    const r = edit(`add ${p} tool`);
    for (const t of r.updatedConfig.tools) if (!base.tools.includes(t)) expect(registered.has(t)).toBe(true);
  });
});

describe("remove tool: the FULL phrases v0.2.8 understood still find the invented names it stored (review of #372, ORTA-1)", () => {
  it.each([
    ["remove linkedin posting tool", "post_to_linkedin"],
    ["remove twitter posting tool", "post_to_twitter"],
    ["remove tiktok post tool", "post_to_tiktok"],
    ["remove email sending tool", "send_email"],
    ["remove scheduling tool", "schedule_post"],
    ["remove translation tool", "translate"],
    ["remove summarization tool", "summarize"],
    ["remove a/b testing tool", "ab_test"],
    ["remove hubspot tool", "hubspot_crm"],
    ["remove sentiment analysis tool", "sentiment_analysis"],
    ["remove content calendar tool", "content_calendar"],
  ])("%j removes the stored %j and nothing else", (instruction, stored) => {
    const r = edit(instruction, ["web_search", stored]);
    expect(r.updatedConfig.tools).toEqual(["web_search"]);
    expect(r.changes).toHaveLength(1);
  });
  it("a registered alias target is removed by the full phrase too", () => {
    expect(edit("remove email sending tool", ["email_send", "web_search"]).updatedConfig.tools).toEqual(["web_search"]);
    expect(edit("remove linkedin posting tool", ["web_search", "social_create_post"]).updatedConfig.tools).toEqual(["web_search"]);
  });
  it("it never removes an unrelated tool", () => {
    expect(edit("remove linkedin posting tool", ["web_search", "email_send"]).changes).toEqual([]);
  });
});

describe("phrase normalisation and reporting (review of #372, low items)", () => {
  it("a Turkish capital İ (LİNKEDİN) lower-cases to the same word", () => {
    expect(edit("add LİNKEDİN posting tool").updatedConfig.tools).toEqual(["web_search", "social_create_post"]);
    expect(edit("remove LİNKEDİN tool", ["web_search", "post_to_linkedin"]).updatedConfig.tools).toEqual(["web_search"]);
  });
  it("a long sentence that merely starts with 'add' is not reported as an unavailable tool", () => {
    expect(edit("add more detail about pricing").droppedTools).toEqual([]);
    expect(edit("add some context about our customers").droppedTools).toEqual([]);
  });
  it("a short phrase without the word 'tool', or any phrase that says 'tool', IS reported", () => {
    expect(edit("add sentiment analysis").droppedTools).toEqual(["sentiment_analysis"]);
    expect(edit("add the thing that checks our brand tool").droppedTools).toEqual(["thing_that_checks_our_brand"]);
  });
});

describe("remove tool still finds names stored by v0.2.8 (legacy, unregistered)", () => {
  it("'remove linkedin' removes the stored post_to_linkedin (fuzzy), the rest stays", () => {
    const r = edit("remove linkedin tool", ["web_search", "post_to_linkedin"]);
    expect(r.updatedConfig.tools).toEqual(["web_search"]);
  });
  it("removing a registered tool by its alias works", () => {
    expect(edit("remove email tool", ["email_send", "web_search"]).updatedConfig.tools).toEqual(["web_search"]);
  });
});

// BRA-266 (v0.2.9 gerileme eki, D1 + D2 of #372)
describe("BRA-266 D1: a tool the agent already holds is not 'added' again", () => {
  const withMcp = new Set([...registered, "mcp_github_create-issue"]);
  const editMcp = (instruction: string, tools: string[]) =>
    applyNaturalLanguageEdit({ instruction, currentConfig: { ...base, tools }, registeredTools: withMcp });
  it("the held name differs from the typed one only by case (connector names are case-sensitive): no change row, no fake 'Added'", () => {
    const r = editMcp("add mcp_github_create-issue tool", ["web_search", "mcp_github_Create-Issue"]);
    expect(r.changes).toEqual([]);
    expect(r.updatedConfig.tools).toEqual(["web_search", "mcp_github_Create-Issue"]);
    expect(r.summary).not.toMatch(/Added/);
  });
  it("a registered tool already held is still a no-op", () => {
    expect(edit("add recall memory tool", ["recall_memory"]).changes).toEqual([]);
  });
});

describe("BRA-266 D2: short sentences that are not tool requests, and several tools in one sentence", () => {
  it("'add a call to action' is prose, not an unavailable tool", () => {
    const r = edit("add a call to action");
    expect(r.droppedTools).toEqual([]);
    expect(r.summary).not.toMatch(/not an available tool/);
  });
  it("prose with function words stays unreported, while a phrase that says 'tool' is still reported", () => {
    expect(edit("add a link to the footer").droppedTools).toEqual([]);
    expect(edit("add call to action tool").droppedTools).toEqual(["call_to_action"]);
  });
  it("'add recall memory and email' adds BOTH registered tools (the second used to vanish silently)", () => {
    const r = edit("add recall memory and email", []);
    expect(r.updatedConfig.tools).toEqual(["recall_memory", "email_send"]);
    expect(r.changes).toHaveLength(1);
    expect(r.droppedTools).toEqual([]);
  });
  it("comma lists and a trailing 'tool' work, a tool already held is skipped", () => {
    const r = edit("add linkedin, email and recall memory tool", ["recall_memory"]);
    expect(r.updatedConfig.tools).toEqual(["recall_memory", "social_create_post", "email_send"]);
  });
  it("an unavailable first tool is reported while the available second one is still added", () => {
    const r = edit("add sentiment analysis tool and email", []);
    expect(r.updatedConfig.tools).toEqual(["email_send"]);
    expect(r.droppedTools).toEqual(["sentiment_analysis"]);
  });
  // teyit #406 (1): a tool alias that appears INSIDE the text of a prompt / emoji / hashtag instruction never adds a tool
  it.each([
    ["add instruction: discuss search and email"],
    ["add emojis and image"],
    ["add hashtags, linkedin and email"],
    ["add to the system prompt: always check search and email first"],
    ["add a line to the system prompt: be nice and search"],
  ])("%j: the words after 'and'/',' belong to that instruction's text, not to the tool list", (instruction) => {
    const r = edit(instruction, []);
    expect(r.updatedConfig.tools).toEqual([]);
    expect(r.droppedTools).toEqual([]);
    expect(r.changes.filter((c) => c.field === "tools")).toEqual([]);
  });
  // teyit #406 (2): the sentence the body promises works, and does not report the second "add" as an unavailable tool
  it("'add recall memory tool and add email tool' adds BOTH and reports nothing as unavailable", () => {
    const r = edit("add recall memory tool and add email tool", []);
    expect(r.updatedConfig.tools).toEqual(["recall_memory", "email_send"]);
    expect(r.droppedTools).toEqual([]);
    const c = edit("add linkedin and also add recall memory", []);
    expect(c.updatedConfig.tools).toEqual(["social_create_post", "recall_memory"]);
    expect(c.droppedTools).toEqual([]);
  });
  it("the rest of the sentence that is ANOTHER instruction is not taken for a tool", () => {
    const r = edit("add recall memory and use sonnet", []);
    expect(r.updatedConfig.tools).toEqual(["recall_memory"]);
    expect(r.droppedTools).toEqual([]);
    expect(r.changes.map((c) => c.field).sort()).toEqual(["model", "tools"]);
    const t = edit("add linkedin posting tool and make the tone more formal", []);
    expect(t.updatedConfig.tools).toEqual(["social_create_post"]);
    expect(t.droppedTools).toEqual([]);
  });
});

describe("a model by its short name", () => {
  const model = (text: string) => applyNaturalLanguageEdit({ instruction: text, currentConfig: { ...base, model: "claude-sonnet-5-5" }, registeredTools: registered }).updatedConfig.model;
  it.each([["switch to gpt-6-sol", "gpt-6-sol"], ["switch to gpt-6-luna", "gpt-6-luna"], ["switch to gpt-4o", "gpt-6-sol"]])("%s", (text, expected) => {
    expect(model(text)).toBe(expected);
    expect(PROVIDER_MODELS.OPENAI).toContain(expected);
  });
});
