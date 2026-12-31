/** SOH-07: the list and one entry of it, only of this company as it is now. */
import { expect, it, vi } from "vitest";
import { savedReader, type SavedView } from "./reader";
import { visible } from "./shape";
import { companyId, parent } from "./testing";

function setup(list: () => Promise<unknown> = async () => [parent], detail: (id: string) => Promise<unknown> = async () => parent) {
  const here = { now: true }, views: SavedView[] = [], signals: AbortSignal[] = [];
  const port = { list: vi.fn((signal: AbortSignal) => { signals.push(signal); return list(); }), detail: vi.fn((id: string, signal: AbortSignal) => { signals.push(signal); return detail(id); }) };
  const reader = savedReader(companyId, port, () => here.now, view => { views.push(view); });
  return { here, views, port, reader, signals, view: () => views.at(-1)! };
}

it("shows the list and opens only what stands in it", async () => {
  const h = setup();
  await h.reader.list();
  expect(h.view()).toEqual({ state: "list", rows: [parent] });
  await h.reader.open(h.view(), "somewhere-else");
  expect(h.port.detail).not.toHaveBeenCalled();
  const list = h.view();
  await h.reader.open(list, parent.id);
  expect(h.view()).toEqual({ state: "detail", entry: parent });
  // The list is gone: its buttons do nothing any more.
  await h.reader.open(list, parent.id);
  expect(h.port.detail).toHaveBeenCalledOnce();
});

it.each([null, {}, [{ ...parent, companyId }], [{ ...parent, content: " " }], [{ ...parent, type: "SECRET" }], [{ ...parent, updatedAt: "today" }],
  [{ ...parent, id: "a/b" }], [parent, parent], Array.from({ length: 51 }, (_, i) => ({ ...parent, id: `m${i}` }))])("does not show a strange list (%#)", async answer => {
  const h = setup(async () => answer);
  await h.reader.list();
  expect(h.view()).toEqual({ state: "error" });
});

it("shows an entry with hidden marks and writes them out, instead of losing the list", async () => {
  const content = "pay \u202e001\u2069 \ud800";
  const h = setup(async () => [{ ...parent, content }]);
  await h.reader.list();
  expect(h.view()).toEqual({ state: "list", rows: [{ ...parent, content }] });
  expect(visible(content)).toBe("pay [U+202E]001[U+2069] [U+D800]");
  expect(visible("Merhaba 😀 مرحبا\n")).toBe("Merhaba 😀 مرحبا\n");
});

it("does not show another entry than the one asked for, and can try again", async () => {
  const h = setup(undefined, async () => ({ ...parent, id: "other" }));
  await h.reader.list();
  await h.reader.open(h.view(), parent.id);
  expect(h.view()).toEqual({ state: "error" });
  await h.reader.list(h.view());
  expect(h.view().state).toBe("list");
});

it("keeps the newest question only and stops with the page", async () => {
  const answers: ((value: unknown) => void)[] = [];
  const h = setup(() => new Promise(resolve => { answers.push(resolve); }));
  const old = h.reader.list(), next = h.reader.list();
  expect(h.signals.map(signal => signal.aborted)).toEqual([true, false]);
  answers[0]!([{ ...parent, content: "Late" }]);
  await old;
  expect(h.view()).toEqual({ state: "loading" });
  answers[1]!([parent]);
  await next;
  expect(h.view()).toEqual({ state: "list", rows: [parent] });
  void h.reader.list();
  h.reader.dispose();
  expect(h.signals.at(-1)!.aborted).toBe(true);
  const count = h.views.length;
  await h.reader.list();
  expect(h.views).toHaveLength(count);
});

it("shows nothing of an earlier sign-in", async () => {
  const h = setup(async () => { h.here.now = false; return [parent]; });
  await h.reader.list();
  expect(h.views).toEqual([{ state: "loading" }]);
  await h.reader.list();
  expect(h.port.list).toHaveBeenCalledOnce();
});
