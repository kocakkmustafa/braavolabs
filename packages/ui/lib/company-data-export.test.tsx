/** EKP-10: the files an owner downloads hold every page once, of the right company, and nothing after the person has left. */
import React from "react";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { CompanyDataPanel, type CompanyExportState } from "../components/companies/CompanyDataExport";
import { exportCompanyData } from "./company-data-export";
import { api } from "./api";

vi.mock("./store", () => ({ captureAuthSession: () => ({ token: "fixture" }), isAuthSessionCurrent: () => true }));

const exportedAt = "2026-01-02T03:04:05.000Z";
const company = { id: "c1", name: "Synthetic" };
const answer = (page: number, list: string, items: unknown[], nextCursor: string | null, more = {}) => ({ exportedAt, company, page, list, items, nextCursor, ...more });
// The import compares byte for byte: spaces and line ends must come through as they are.
const team = '{ "format": "synthetic" }\n';
const teamName = "braavolabs-company-data-2026-01-02T03-04-05-000Z-team.json";
const pages = [
  answer(1, "runs", ["r1", "r2"], "b", { workflows: { teamFile: team } }), answer(2, "runs", ["r3"], "c"),
  answer(3, "memory", ["m1"], "d"), answer(4, "contacts", ["k1"], null),
];
function run(answers: unknown[], more: Partial<Parameters<typeof exportCompanyData>[0]> = {}) {
  const asked: (string | null)[] = [];
  const files: { name: string; json: Record<string, unknown> }[] = [];
  const teams: { name: string; text: string }[] = [];
  const seen: number[] = [];
  const left = [...answers];
  const done = exportCompanyData({ companyId: "c1", current: () => true, wait: async () => undefined,
    fetchPage: async cursor => { asked.push(cursor); const next = left.shift(); if (next instanceof Error) throw next; return next; },
    save: (name, text) => name.endsWith("-team.json") ? teams.push({ name, text }) : files.push({ name, json: JSON.parse(text) }), onPage: page => seen.push(page), ...more });
  return { done, asked, files, teams, seen };
}

describe("exportCompanyData", () => {
  it("puts every page into one file, in order", async () => {
    const { done, asked, files, teams, seen } = run(pages);
    expect(await done).toBe("done");
    expect(asked).toEqual([null, "b", "c", "d"]);
    expect(seen).toEqual([1, 2, 3, 4]);
    expect(files).toEqual([{ name: "braavolabs-company-data-2026-01-02T03-04-05-000Z-part-1.json", json: {
      format: "braavo.company-data.v1", part: 1, lastPart: true, exportedAt, company, workflows: { teamFile: teamName },
      runs: ["r1", "r2", "r3"], memory: ["m1"], contacts: ["k1"] } }]);
    expect(JSON.stringify(files)).not.toContain("nextCursor");
    expect(teams).toEqual([{ name: teamName, text: team }]);
  });

  it("says when the team has no file", async () => {
    const { done, files, teams } = run([answer(1, "contacts", [], null, { workflows: { teamFile: null } })]);
    expect(await done).toBe("noTeam");
    expect(files[0]!.json.workflows).toEqual({ teamFile: null });
    expect(teams).toEqual([]);
  });

  it("begins a new file before one gets too big, without losing or repeating a row", async () => {
    const { done, files, teams } = run(pages, { fileLimit: 12 });
    await done;
    expect(teams).toHaveLength(1);
    expect(files.map(f => [f.json.part, f.json.lastPart])).toEqual([[1, false], [2, false], [3, true]]);
    expect(files.filter(f => "workflows" in f.json)).toHaveLength(1);
    expect(files.flatMap(f => ["runs", "memory", "contacts"].flatMap(list => f.json[list] ?? []))).toEqual(["r1", "r2", "r3", "m1", "k1"]);
    expect(new Set(files.map(f => f.name)).size).toBe(3);
  });

  it("waits when the server asks for patience, but not for ever and not at the start", async () => {
    const busy = () => Object.assign(new Error("slow down"), { status: 429 });
    const patient = run([pages[0], busy(), busy(), ...pages.slice(1)]);
    expect(await patient.done).toBe("done");
    expect(patient.asked).toEqual([null, "b", "b", "b", "c", "d"]);
    await expect(run([pages[0], ...Array.from({ length: 20 }, busy)]).done).rejects.toThrow("slow down");
    const start = run([busy(), pages[0]]);
    await expect(start.done).rejects.toThrow("slow down");
    expect(start.asked).toEqual([null]);
  });

  it.each([
    ["another company", [{ ...pages[0], company: { id: "c2" } }]],
    ["a page out of order", [pages[0], { ...pages[1], page: 3 }]],
    ["the same place again", [pages[0], { ...pages[1], nextCursor: "b" }]],
    ["another export", [pages[0], { ...pages[1], exportedAt: "2026-02-02T00:00:00.000Z" }]],
    ["a list that goes back", [pages[0], { ...pages[1], list: "memory" }, { ...pages[2], list: "runs" }]],
    ["a first page without a word about the team", [{ ...pages[0], workflows: undefined }]],
    ["a team that is no text", [{ ...pages[0], workflows: { teamFile: {} } }]],
    ["an unknown list", [{ ...pages[0], list: "keys" }]],
    ["rows that are no list", [{ ...pages[0], items: "text" }]],
    ["an empty cursor", [{ ...pages[0], nextCursor: "" }]],
    ["an error answer", [{ error: "Not found" }]],
  ])("refuses %s and saves nothing", async (_name, answers) => {
    const { done, files } = run(answers);
    await expect(done).rejects.toThrow();
    expect(files).toEqual([]);
  });

  it("stops without a file once the person has left", async () => {
    let here = true;
    const { done, asked, files } = run(pages, { current: () => here, onPage: page => { if (page === 2) here = false; } });
    expect(await done).toBe("left");
    expect(asked.length).toBeLessThanOrEqual(2);
    expect(files).toEqual([]);
  });
});

it("asks with the cursor in the body only, and never from a cache", async () => {
  const request = vi.fn(async (_url: string, _init: RequestInit) => Response.json({}));
  vi.stubGlobal("fetch", request);
  await api.companyDataAvailable("fixture", "c/1");
  await api.companyData("fixture", "c/1", null);
  await api.companyData("fixture", "c/1", "secret+/=");
  vi.unstubAllGlobals();
  expect(request.mock.calls.map(([url, init]) => [url.replace(/^.*\/export\//, ""), init.method ?? "GET", init.body, init.cache])).toEqual([
    ["c%2F1/data", "GET", undefined, "no-store"], ["c%2F1/data", "POST", "{}", "no-store"], ["c%2F1/data/page", "POST", JSON.stringify({ cursor: "secret+/=" }), "no-store"],
  ]);
});

it("tells the state in words, keeps the button in reach and speaks every language", () => {
  const draw = (state: CompanyExportState) => renderToStaticMarkup(<CompanyDataPanel state={state} onExport={() => undefined}
    t={(key, values) => key + (values ? JSON.stringify(values).replace(/"/g, "") : "")} />);
  expect(draw({ step: "idle" })).toContain(">dataButton</button>");
  const busy = draw({ step: "busy", page: 4 });
  expect(busy).toMatch(/role="status"[^>]*>dataBusy\{page:4\}</);
  expect(busy).toContain('aria-disabled="true"');
  expect(busy).not.toMatch(/ disabled/);
  expect(draw({ step: "done" })).toMatch(/role="status"[^>]*>dataDone</);
  expect(draw({ step: "noTeam" })).toMatch(/role="status"[^>]*>dataNoTeam</);
  expect(draw({ step: "failed" })).toMatch(/role="alert"[^>]*>dataFailed</);
  const dir = join(__dirname, "../messages");
  for (const file of readdirSync(dir)) {
    const texts = JSON.parse(readFileSync(join(dir, file), "utf8")).app.exportBundle;
    for (const key of ["dataTitle", "dataHelp", "dataButton", "dataBusy", "dataDone", "dataNoTeam", "dataFailed"]) expect(texts[key]?.trim(), `${file} ${key}`).toBeTruthy();
    expect(texts.dataBusy, file).toContain("{page}");
  }
});
