import { describe, expect, it, vi } from "vitest";
import { gone, parsePage, readMore, readPaused, without, PAUSE_REASONS, type PausedPort } from "./paused";
import en from "../../messages/en.json";

vi.mock("../../lib/api", () => ({ apiFetch: vi.fn() }));
vi.mock("../../lib/store", () => ({ captureAuthSession: vi.fn(), isAuthSessionCurrent: vi.fn() }));

const row = (id: string, more: object = {}) => ({
  id, sequence: "News", contact: { name: "Lead", email: "lead@example.invalid" }, step: 2, reason: "job_lost", pausedAt: "2026-12-02T00:00:00.000Z", resumable: true, ...more,
});
const answer = (enrollments: unknown, more: object = {}) => ({ available: true, canResume: true, enrollments, next: null, ...more });
/** The pages in order; what was asked for. */
const server = (...pages: unknown[]) => {
  const asked: Array<string | null> = [];
  const port: PausedPort = { page: async (after) => pages[asked.push(after) - 1], resume: async () => undefined };
  return { port, asked };
};

describe("the list of paused sequences", () => {
  it("switched off, or from a server that does not have it, there is no list", () => {
    for (const raw of [null, undefined, [], "x", {}, { available: false, enrollments: [] }, { available: "true", enrollments: [] }]) expect(parsePage(raw)).toBeNull();
  });

  it("reads what is there and never offers or explains what the answer does not say", () => {
    expect(parsePage(answer([row("a")]))).toEqual({ canResume: true, next: null, items: [
      { id: "a", sequence: "News", name: "Lead", email: "lead@example.invalid", step: 2, reason: "job_lost", pausedAt: "2026-12-02T00:00:00.000Z", resumable: true }] });
    expect(parsePage(answer([row("a", { contact: { name: " ", email: null }, step: 0, reason: "something new", pausedAt: "soon", resumable: "yes" })], { canResume: 1, next: "" })))
      .toEqual({ canResume: false, next: null, items: [{ id: "a", sequence: "News", name: null, email: null, step: null, reason: null, pausedAt: null, resumable: false }] });
  });

  it("an answer that cannot be read is an error, not an empty list", () => {
    for (const raw of [answer(null), answer([null]), answer([row("")]), answer([row("a", { contact: null })]), answer([row("a", { sequence: 3 })])]) expect(() => parsePage(raw)).toThrow();
  });

  it("goes on behind the last one and shows each once", async () => {
    const { port, asked } = server(answer([row("c"), row("b")], { next: "b" }), answer([row("b"), row("a")]));
    const first = (await readPaused(port))!;
    expect([first.items.map((i) => i.id), first.pages, first.next]).toEqual([["c", "b"], 1, "b"]);
    const both = (await readMore(port, first))!;
    expect([both.items.map((i) => i.id), both.pages, both.next, asked]).toEqual([["c", "b", "a"], 2, null, [null, "b"]]);
    expect(without(both, "b").items.map((i) => i.id)).toEqual(["c", "a"]);
  });

  it("a new reading brings as many pages as were shown, and stops at the end", async () => {
    const pages = [answer([row("c")], { next: "c" }), answer([row("b")], { next: "b" }), answer([row("a")])];
    const two = server(...pages);
    expect((await readPaused(two.port, 2))!.items.map((i) => i.id)).toEqual(["c", "b"]);
    const many = server(...pages);
    expect((await readPaused(many.port, 9))!.items.map((i) => i.id)).toEqual(["c", "b", "a"]);
    expect(many.asked).toEqual([null, "c", "b"]);
  });

  it("is gone only from a list that reaches as far back as it stood", () => {
    const view = (ids: string[], next: string | null) => ({ ...parsePage(answer(ids.map((id) => row(id)), { next }))!, pages: 1 });
    expect(gone(view(["d", "b"], null), "c")).toBe(true);
    expect(gone(view(["d", "b"], "b"), "c")).toBe(true);
    expect(gone(view([], null), "c")).toBe(true);
    expect(gone(view(["d", "c"], "c"), "c")).toBe(false);
    // newer ones came in front: it stands on the next page, or it does not
    expect(gone(view(["e", "d"], "d"), "c")).toBe(false);
  });

  it("switched off between two pages: no list", async () => {
    expect(await readPaused(server(answer([row("c")], { next: "c" }), { available: false }).port, 2)).toBeNull();
  });

  it("every reason has its sentence", () => {
    expect(Object.keys(en.app.outreachPaused.reason).sort()).toEqual([...PAUSE_REASONS, "unknown"].sort());
  });
});
