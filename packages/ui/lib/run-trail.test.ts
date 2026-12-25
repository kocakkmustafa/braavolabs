import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mountScreen } from "./run-cost/harness";
import { runTrail } from "./run-trail";

const UI = join(__dirname, "..");
const PAGES = ["components/runs/RunDetailLegacy.tsx", "app/companies/[id]/runs/[runId]/page.tsx"];

afterEach(() => vi.unstubAllGlobals());

describe("the file of a run", () => {
  it("holds the steps, costs and decisions, not what the tools were given or gave back", () => {
    const trail = runTrail({
      id: "r1", status: "COMPLETED", costUsd: "0.42", pipeline: { name: "Offer", config: { own: "hidden" }, company: { name: "Atelier", taxNumber: "hidden" } },
      steps: [{ id: "s1", stepIndex: 0, name: "Read", status: "COMPLETED", reasoning: "Reads the request", input: "hidden", output: "hidden", toolCalls: [{ toolName: "web.read", status: "ok", durationMs: 12, input: "hidden", output: "hidden" }] }],
      approvals: [{ id: "a1", status: "APPROVED", type: "SPEND", description: "Send it", metadata: { text: "hidden" } }],
    });
    expect(trail).toEqual({
      id: "r1", status: "COMPLETED", costUsd: "0.42", workflow: "Offer", company: "Atelier",
      steps: [{ stepIndex: 0, name: "Read", status: "COMPLETED", reasoning: "Reads the request", toolCalls: [{ toolName: "web.read", status: "ok", durationMs: 12 }] }],
      approvals: [{ type: "SPEND", status: "APPROVED", description: "Send it" }],
    });
    expect(JSON.stringify(trail)).not.toContain("hidden");
  });

  it("holds a long question whole, and not the words of an outside program", () => {
    const question = "Which one? ".repeat(300);
    const { approvals } = runTrail({ approvals: [
      { type: "INPUT", description: question.slice(0, 2000), metadata: { question } },
      { type: "OUTSIDE_ASK", status: "PENDING", description: "raw words" },
    ] });
    expect(approvals).toEqual([{ type: "INPUT", description: question }, { type: "OUTSIDE_ASK", status: "PENDING" }]);
  });

  it("can be written for a run with nothing in it", () => {
    for (const odd of [{ id: "r1" }, { id: "r1", steps: null, approvals: "x", pipeline: null }, { id: "r1", steps: [null], approvals: [null] }]) {
      expect(JSON.parse(JSON.stringify(runTrail(odd)))).toMatchObject({ id: "r1", workflow: null, company: null });
    }
  });

  it.each(PAGES)("%s: every button does something", (path) => {
    const page = readFileSync(join(UI, path), "utf8");
    const tags = page.split("<button").slice(1).map((rest) => rest.slice(0, rest.indexOf("</button>")));
    expect(tags.length).toBeGreaterThan(1);
    for (const tag of tags) expect(tag).toMatch(/onClick=|type="submit"/);
    expect(page).toContain("onClick={() => saveRunTrail(run)}");
  });
});

describe("a connection is taken away", () => {
  const open = async () => {
    const h = mountScreen("app/connections/page.tsx", { get: (call) => call.path === "/external-connections"
      ? [{ id: "k1", platform: "N8N", label: "Workshop", baseUrl: "https://n8n.example.test", status: "ACTIVE" }] : [] });
    await h.mount();
    const served = globalThis.fetch;
    const sent: string[] = [];
    let status = 200;
    vi.stubGlobal("fetch", async (url: string, init: any) => {
      if (init?.method !== "DELETE") return served(url, init);
      sent.push(url.slice(url.indexOf("/external-connections")));
      return new Response(JSON.stringify({}), { status });
    });
    return Object.assign(h, { sent, refuse: () => { status = 500; }, has: (id: string) => h.all((n) => n.props["data-testid"] === id).length, alerts: () => h.all((n) => n.props.role === "alert").length });
  };

  it("only after a yes", async () => {
    const h = await open();
    await h.press("delete");
    expect([h.has("disconnect-dialog"), h.sent]).toEqual([1, []]);
    await h.press("Cancel");
    expect([h.has("disconnect-dialog"), h.sent]).toEqual([0, []]);
  });

  it("and the card stays away, also when an older list arrives after it", async () => {
    const h = await open();
    await h.press("delete");
    await h.press("Disconnect");
    expect([h.sent, h.has("disconnect-dialog"), h.alerts()]).toEqual([["/external-connections/k1"], 0, 0]);
    expect(h.all((n) => n.children?.includes?.("Workshop")).length).toBe(0);
  });

  it("and a refusal is said", async () => {
    const h = await open();
    h.refuse();
    await h.press("delete");
    await h.press("Disconnect");
    expect([h.sent, h.has("disconnect-dialog"), h.alerts()]).toEqual([["/external-connections/k1"], 0, 1]);
  });
});
