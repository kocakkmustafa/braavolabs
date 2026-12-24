/** KOD-02: writing a code job on the real workflows page up to what it sends. Not a browser (run-cost/harness.ts). */
import { afterEach, describe, expect, it, vi } from "vitest";
import { codeJobCommand, FOLDER, TARGET, type CodeJobTemplate } from "./code-job";
import { type Host, messagesOf, mountScreen, PIPELINE } from "./run-cost/harness";

afterEach(() => vi.unstubAllGlobals());
const copy = messagesOf("en").app.pipelines;
const words = copy.codeJob;
const templates: CodeJobTemplate[] = [
  { id: "npm-test", folder: "npm --prefix {folder} test", plain: "npm test" },
  { id: "from-a-newer-server", folder: "make -C {folder}", plain: "make" },
];

/** The harness answers 200 to everything but a start. */
function refuse(path: string, status: number, code?: string) {
  const inner = fetch;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => (String(url).endsWith(path) ? new Response(JSON.stringify({ error: "x", code }), { status }) : inner(url, init)));
}

async function form(offer: unknown = { templates }, made: unknown = { id: "job-1", name: "x" }, off = false) {
  const h = mountScreen("app/pipelines/page.tsx", {
    get: (call) => (call.path === "/companies" ? [{ id: "c1", name: "One" }, { id: "c2", name: "Two" }]
      : call.path === "/pipelines/code-jobs/templates" ? offer : call.path === "/pipelines/code-jobs" ? made : []),
  });
  if (off) refuse("/pipelines/code-jobs/templates", 404);
  await h.mount();
  const early = h.calls.some((c) => c.path.includes("code-jobs"));
  await h.press(copy.nlButton);
  await h.settle();
  const field = (label: string): Host => {
    const id = h.all((n) => n.type === "label" && h.textOf(n) === label)[0]?.props.htmlFor;
    return h.all((n) => n.props.id === id)[0]!;
  };
  const type = (label: string, value: string) => h.fire(field(label), "onChange", { target: { value } });
  const create = () => h.all((n) => n.type === "button" && n.props.type === "submit")[0]!;
  const submit = () => h.fire(h.all((n) => n.type === "form")[0]!, "onSubmit");
  return { h, early, field, type, create, submit, sent: () => h.calls.filter((c) => c.method === "POST").map((c) => c.body) };
}

describe("the form", () => {
  it("asks for the templates only when it opens, shows the command and sends it with the chosen workspace", async () => {
    const { h, early, type, create, submit, sent } = await form();
    expect(early).toBe(false);
    await h.press(words.title);
    expect(create().props.disabled).toBe(true);
    await type(copy.nlCompanyLabel, "c2");
    await type(words.name, "Nightly tests");
    await type(words.targetSsh, "dev@build.example");
    await type(words.folder, "/srv/app");
    expect(h.text()).toContain("ssh dev@build.example npm --prefix /srv/app test");
    await submit();
    expect(sent()).toEqual([{ companyId: "c2", name: "Nightly tests", remote: "ssh", target: "dev@build.example", template: "npm-test", folder: "/srv/app" }]);
    expect(h.pushed).toEqual(["/pipelines/job-1"]);
  });

  it("the person's own command goes without a folder, and a folder is not sent with it", async () => {
    const { h, type, submit, sent } = await form();
    await h.press(words.title);
    await type(words.name, "Logs");
    await type(words.folder, "/srv/app");
    await type(words.place, "docker");
    await type(words.targetDocker, "web");
    await type(words.task, "own");
    expect(h.text()).toContain(words.commandHint);
    await type(words.command, " tail -n 20 app.log ");
    expect(h.text()).toContain("docker exec web tail -n 20 app.log");
    await submit();
    expect(sent()).toEqual([{ companyId: "c1", name: "Logs", remote: "docker", target: "web", template: "own", command: "tail -n 20 app.log" }]);
  });

  it("a place that is an option or two words is not sent and says why", async () => {
    const { h, type, create, submit, sent } = await form();
    await h.press(words.title);
    await type(words.name, "x");
    await type(words.targetSsh, "-oProxyCommand=x host");
    expect(h.text()).toContain(words.targetBad);
    expect(create().props.disabled).toBe(true);
    await submit();
    expect(sent()).toEqual([]);
  });

  it.each([["CODE_JOB_AGENT", words.noAgent], ["CODE_JOB_COMMAND", words.commandBad]])("says what to repair for %s, and nothing of it for another workspace", async (code, said) => {
    const { h, type, submit } = await form();
    refuse("/pipelines/code-jobs", 409, code);
    await h.press(words.title);
    await type(words.name, "x");
    await type(words.targetSsh, "host");
    await submit();
    await h.settle();
    expect(h.text()).toContain(said);
    expect(h.pushed).toEqual([]);
    await type(copy.nlCompanyLabel, "c2");
    expect(h.text()).not.toContain(said);
  });

  it("a server that offers nothing: no trace of it", async () => {
    const { h } = await form(undefined, undefined, true);
    expect(h.text()).not.toContain(words.title);
    expect(h.text()).toContain(copy.nlDescLabel);
  });
});

it("Run in the list says that the phone starts such a job", async () => {
  const h = mountScreen("app/pipelines/page.tsx", { get: (call) => (call.path === "/pipelines" ? [{ id: PIPELINE, name: "Job", steps: [] }] : []) });
  h.replies.push({ status: 409, body: { error: "x", code: "COMPUTER_REQUIRED" } });
  await h.mount();
  await h.press(copy.runButton);
  await h.settle();
  expect(h.dialogText()).toContain(words.startOnPhone);
});

describe("the page of such a job", () => {
  it.each([[true, true], [undefined, false]])("computerTask %s", async (computerTask, told) => {
    const h = mountScreen("app/pipelines/[id]/page.tsx", { params: { id: PIPELINE },
      get: (call) => (call.path === `/pipelines/${PIPELINE}` ? { id: PIPELINE, name: "Job", enabled: true, steps: [], runs: [], computerTask } : []) });
    await h.mount();
    expect(h.text().includes(words.startOnPhone)).toBe(told);
    expect(h.button(messagesOf("en").app.pipelineDetail.runNow).props.disabled).toBe(told);
  });
});

it("no command while something is missing; no `~`, space or `;` in a folder or place", () => {
  expect(codeJobCommand({ remote: "ssh", target: "", template: templates[0], folder: "", command: "" })).toBeNull();
  expect(codeJobCommand({ remote: "ssh", target: "a", template: undefined, folder: "", command: "  " })).toBeNull();
  expect(FOLDER.test("~/x") || FOLDER.test("a b") || TARGET.test("a;b")).toBe(false);
});
