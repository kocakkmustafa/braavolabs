import { readFileSync, readdirSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { compareHarness, deferred, settle } from "./compare-handler-harness";

const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(e =>
  e.isDirectory() ? files(`${dir}/${e.name}`) : /\.tsx$/.test(e.name) && !/\.test\./.test(e.name) ? [`${dir}/${e.name}`] : []);

/** Buttons with neither a handler nor a form to send nor properties handed on: pressing them does nothing. */
function idleButtons(source: string, name = "x.tsx"): number[] {
  const file = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX), idle: number[] = [];
  const visit = (node: ts.Node, inForm: boolean) => {
    const open = ts.isJsxElement(node) ? node.openingElement : ts.isJsxSelfClosingElement(node) ? node : null;
    const tag = open?.tagName.getText(file);
    if (open && tag === "button") {
      const props = open.attributes.properties;
      const attr = (n: string) => props.find(p => ts.isJsxAttribute(p) && p.name.getText(file) === n) as ts.JsxAttribute | undefined;
      const type = attr("type")?.initializer?.getText(file);
      const sends = type ? type === '"submit"' : inForm;
      if (!attr("onClick") && !attr("formAction") && !sends && !props.some(ts.isJsxSpreadAttribute)) idle.push(file.getLineAndCharacterOfPosition(open.getStart(file)).line + 1);
    }
    ts.forEachChild(node, child => visit(child, inForm || tag === "form"));
  };
  visit(file, false);
  return idle;
}

describe("a button does something", () => {
  it("finds a button without an action", () => {
    expect(idleButtons('const a = <div><button className="x">Go</button></div>;')).toEqual([1]);
    expect(idleButtons('const a = <form><button>Send</button><button type="button">Go</button></form>;')).toEqual([1]);
    expect(idleButtons('const a = <><button onClick={go}>Go</button><button type="submit">Send</button><button {...props} /></>;')).toEqual([]);
  });
  it("no page and no component has one", () => {
    const found = [...files("app"), ...files("components")].flatMap(f => idleButtons(readFileSync(f, "utf8"), f).map(line => `${f}:${line}`));
    expect(found).toEqual([]);
  });
});

describe("pause and resume on the page of a company", () => {
  const page = async (status = "ACTIVE") => {
    const h = compareHarness(`${process.cwd()}/app/companies/[id]/page.tsx`);
    h.pendingCompany = deferred(); h.pendingCompany.resolve({ id: "company-a", name: "Synthetic", status, agents: [], pipelines: [] });
    await h.mount(); h.calls = [];
    return h;
  };
  /** The one button whose words are the given key. */
  const button = (h: any, key: string): any => {
    const walk = (n: any): any => Array.isArray(n) ? n.map(walk).find(Boolean) : !n || typeof n !== "object" ? undefined
      : n.type === "button" && [n.props.children].flat().includes(key) ? n : walk(n.props?.children);
    return walk(h.tree);
  };
  it("pauses once, then offers to resume, and resumes", async () => {
    const h = await page(); h.pendingPause = deferred();
    button(h, "app.companies.pause").props.onClick(); button(h, "app.companies.pause").props.onClick(); h.render();
    expect(h.calls).toEqual([["pause", "synthetic-a", "company-a"]]);
    // Not `disabled`: the keyboard stays on the button while the answer is on its way.
    expect(button(h, "app.companies.pause").props).toMatchObject({ "aria-disabled": true, "aria-busy": true });
    expect(button(h, "app.companies.pause").props.disabled).toBeUndefined();
    h.pendingPause.resolve({ success: true, status: "PAUSED" }); await settle(); h.render();
    expect(button(h, "app.companies.pause")).toBeUndefined();
    h.pendingPause = null; h.calls = [];
    button(h, "app.companies.resume").props.onClick(); await settle(); h.render();
    expect(h.calls).toEqual([["resume", "synthetic-a", "company-a"]]);
    expect(button(h, "app.companies.pause").props["aria-disabled"]).toBe(false);
    expect(h.toasts).toEqual([]);
  });
  it("says that it failed and shows the state the server holds", async () => {
    const h = await page(); h.pendingPause = deferred();
    button(h, "app.companies.pause").props.onClick(); h.pendingPause.reject(new Error("Synthetic")); await settle(); h.render();
    expect(h.toasts).toHaveLength(1); expect(h.toasts[0][1]).toBe("error"); expect(JSON.stringify(h.toasts)).not.toContain("Synthetic");
    expect(h.calls.map((c: any[]) => c[0])).toEqual(["pause", "company"]);
    expect(button(h, "app.companies.pause").props["aria-disabled"]).toBe(false);
    // The answer was lost, the change was saved.
    h.pendingPause = deferred(); h.pendingCompany = deferred(); h.pendingCompany.resolve({ id: "company-a", status: "PAUSED" });
    button(h, "app.companies.pause").props.onClick(); h.pendingPause.reject(new Error("Synthetic")); await settle(); h.render();
    expect(button(h, "app.companies.resume").props["aria-disabled"]).toBe(false);
    // Not even the state can be read: the page keeps what it had.
    h.pendingPause = deferred(); h.pendingCompany = deferred(); h.pendingCompany.reject(new Error("Synthetic"));
    button(h, "app.companies.resume").props.onClick(); h.pendingPause.reject(new Error("Synthetic")); await settle(); h.render();
    expect(button(h, "app.companies.resume").props["aria-disabled"]).toBe(false);
  });
  it("a refused autonomy choice is taken back alone, not with the state changed meanwhile", async () => {
    const h = compareHarness(`${process.cwd()}/app/companies/[id]/page.tsx`);
    h.pendingCompany = deferred(); h.pendingCompany.resolve({ id: "company-a", name: "Synthetic", status: "ACTIVE", pipelines: [], agents: [{ id: "agent-a", name: "A", role: "R", autonomy: "BALANCED" }] });
    await h.mount(); h.pendingAgent = deferred();
    const card = (n: any): any => Array.isArray(n) ? n.map(card).find(Boolean) : !n || typeof n !== "object" ? undefined
      : card(n.props?.children) ?? (n.props?.onClick && JSON.stringify(n).includes('"children":"A"') ? n : undefined);
    card(h.tree).props.onClick(); h.render();
    const picker = (n: any): any => Array.isArray(n) ? n.map(picker).find(Boolean) : !n || typeof n !== "object" ? undefined
      : n.props?.onChange && n.props?.value === "BALANCED" ? n : picker(n.props?.children);
    picker(h.tree).props.onChange("AUTONOMOUS"); button(h, "app.companies.pause").props.onClick(); await settle(); h.render();
    expect(picker(h.tree)).toBeUndefined();
    h.pendingAgent.reject(new Error("Synthetic")); await settle(); h.render();
    expect(picker(h.tree)).toBeTruthy(); expect(button(h, "app.companies.resume")).toBeTruthy();
  });
  it("an answer for a former sign-in changes nothing", async () => {
    const h = await page(); h.pendingPause = deferred();
    button(h, "app.companies.pause").props.onClick();
    h.session.revision++; h.session.tenantId = "tenant-b"; h.session.token = "syn-b"; h.render(); await settle(); h.render();
    h.pendingPause.resolve({ success: true, status: "PAUSED" }); await settle(); h.render();
    expect(button(h, "app.companies.pause")).toBeTruthy(); expect(h.toasts).toEqual([]);
  });
  it("offers neither on an archived company", async () => {
    const h = await page("ARCHIVED");
    for (const key of ["app.companies.pause", "app.companies.resume"]) expect(button(h, key)).toBeUndefined();
  });
});
