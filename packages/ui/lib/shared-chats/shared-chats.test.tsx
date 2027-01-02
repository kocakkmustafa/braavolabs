/** SOH-03: the same chats on the web. What counts as a message, where it stands, and that none is lost or doubled when two places write. */
import React from "react";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it } from "vitest";
import { ChatRows, Thread } from "../../components/chats/ComputerChat";
import { DraftNote } from "../../components/chats/parts";
import { computerChats, mergeEvents, thread, whyRefused, type RelayEvent } from "./computer";
import { canSend, emptyDraft, MAX_MESSAGE, outcomeOf, returned, sending, settled, typed, type Draft } from "./draft";
import { sharedChatsEnabled } from "./flag";
import { merge, withNewest, withOlder, type RunMessage } from "./run";

const dir = join(__dirname, "..", "..", "messages");
const messages = Object.fromEntries(readdirSync(dir).map((f) => [f.replace(".json", ""), JSON.parse(readFileSync(join(dir, f), "utf8"))]));
const html = (node: React.ReactNode, locale = "en") => renderToStaticMarkup(<NextIntlClientProvider locale={locale} messages={messages[locale]} timeZone="UTC">{node}</NextIntlClientProvider>);

const at = (s: number) => new Date(Date.UTC(2027, 0, 2, 10, 0, s)).toISOString();
const ev = (seq: number, s: number, type: string, more: object = {}): RelayEvent => ({ seq, ts: at(s), type, ...more });
const b64 = (bytes: Uint8Array | string) => Buffer.from(bytes).toString("base64");
const out = (seq: number, s: number, text: string | Uint8Array) => ev(seq, s, "output", { textB64: b64(text) });
const running = (seq: number, s: number) => ev(seq, s, "status", { state: "running" });
const idle = (seq: number, s: number) => ev(seq, s, "status", { state: "idle" });
const said = (seq: number, s: number, summary: string) => ev(seq, s, "agent-turn", { summary });
const wrote = (seq: number, s: number, text: string, commandId?: string) => ({ seq, at: at(s), text, ...(commandId ? { commandId } : {}) });
const receipt = (seq: number, s: number, commandId: string, outcome: string) => ev(seq, s, "command-receipt", { commandId, outcome });
const short = (view: ReturnType<typeof thread>) => view.items.map(i => `${i.who}:${i.text}:${i.state}`);

it("is on only for the exact word", () => {
  for (const v of [undefined, "", "1", "TRUE", " true"]) expect(sharedChatsEnabled({ SHARED_CHATS: v })).toBe(false);
  expect(sharedChatsEnabled({ SHARED_CHATS: "true" })).toBe(true);
});

describe("the field of a chat that is open in two places", () => {
  let n = 0;
  const id = () => `id-${++n}`;
  const write = (text: string) => typed(emptyDraft, text);

  it("is empty only when the message arrived", () => {
    const going = sending(write("hello"), id);
    expect(canSend(going)).toBe(false);
    expect(settled(going, going.id, { at: "sent" })).toEqual(emptyDraft);
    expect(settled(going, going.id, { at: "unsure" })).toMatchObject({ text: "hello", id: going.id, phase: "unsure" });
  });

  it("sends the same words again under the same id, and other words under another", () => {
    const first = sending(write("hello"), id);
    const unsure = settled(first, first.id, { at: "unsure" });
    expect(sending(unsure, id).id).toBe(first.id);
    expect(sending(typed(unsure, "hello "), id).id).toBe(first.id);
    expect(sending(typed(unsure, "hello you"), id).id).not.toBe(first.id);
    expect(sending(typed(typed(unsure, ""), "hello"), id).id).not.toBe(first.id);
  });

  it("gives a refused message a new id, because it is certainly nowhere", () => {
    const first = sending(write("hello"), id);
    const refused = settled(first, first.id, { at: "refused", why: "tooFast" });
    expect(refused).toMatchObject({ text: "hello", id: null, phase: "refused", why: "tooFast" });
    expect(sending(refused, id).id).not.toBe(first.id);
  });

  it("is not changed by the answer to other words, nor while it is being sent", () => {
    const first = sending(write("one"), id);
    const later = typed(settled(first, first.id, { at: "unsure" }), "two");
    expect(settled(later, first.id, { at: "sent" })).toBe(later);
    expect(typed(first, "other")).toBe(first);
  });

  it("takes words back only into an empty field", () => {
    expect(returned(emptyDraft, "hello", "busy")).toMatchObject({ text: "hello", id: null, phase: "returned", why: "busy" });
    const busy = write("something new");
    expect(returned(busy, "hello", "busy")).toBe(busy);
  });

  it("sends nothing that is empty or too long", () => {
    expect([" \n", "x".repeat(MAX_MESSAGE + 1), "x".repeat(MAX_MESSAGE)].map(t => canSend(write(t)))).toEqual([false, false, true]);
  });

  it("calls only an answer with a reason a refusal; everything else may have arrived", () => {
    for (const e of [new TypeError("Failed to fetch"), { status: 0 }, { status: 408 }, { status: 500 }, { status: 503 }, { status: 504 }, { name: "SessionChangedError" }, { name: "AbortError" }, null, undefined]) expect(outcomeOf(e)).toEqual({ at: "unsure" });
    expect(outcomeOf({ status: 503, code: "RELAY_QUEUE_FULL" })).toEqual({ at: "refused", why: "queueFull" });
    expect([{ status: 409, code: "chat_limit" }, { status: 409, code: "chat_backlog" }, { status: 409, code: "signed_step_running" }, { status: 400 }, { status: 429 }, { status: 404 }, { status: 403 }].map(e => (outcomeOf(e) as { why: string }).why))
      .toEqual(["chatFull", "backlog", "signedStep", "notAllowed", "tooFast", "gone", "notSent"]);
  });
});

describe("the chat of the own computer", () => {
  it("lists the readable chats of a computer, open ones first, and no other session", () => {
    const one = (sessionId: string, more: object = {}) => ({ sessionId, surface: "cli", label: "Braavo chat · example-host", status: "active", createdAt: at(1), ...more });
    const list = computerChats({ sessions: [one("old", { status: "ended", createdAt: at(9) }), one("a"), one("b", { createdAt: at(5) }), one("cwd", { cwd: "/w" }), one("desk", { surface: "desktop" }), one("task", { label: "my task" }),
      { sessionId: "s", surface: "cli", status: "active", createdAt: at(1), sealed: true }, null, "x"] });
    expect(list.chats.map(c => c.id)).toEqual(["b", "a", "old"]);
    expect(list.chats[0]!.host).toBe("example-host");
    expect(list.sealed).toBe(1);
    for (const odd of [null, {}, { sessions: "x" }]) expect(computerChats(odd)).toEqual({ chats: [], sealed: 0 });
  });

  it("puts the words of both places and the answers in the order of the server", () => {
    const events = [running(1, 2), out(2, 3, "Hel"), out(3, 4, "lo"), said(4, 5, "Hello"), idle(5, 5), running(6, 11), said(7, 12, "Second"), idle(8, 12)];
    expect(short(thread(events, [wrote(1, 1, "from the phone"), wrote(2, 10, "from the web", "web-0001")])))
      .toEqual(["me:from the phone:sent", "computer:Hello:done", "me:from the web:sent", "computer:Second:done"]);
  });

  it("shows each event once, in whatever order and however often it comes", () => {
    const events = [running(1, 1), out(2, 2, "a"), out(3, 3, "b"), said(4, 4, "ab"), idle(5, 5)];
    let held: RelayEvent[] = [];
    for (const part of [[events[2], events[0]], [events[1], events[2]], events, [null, 7, { seq: "x" }]]) held = mergeEvents(held, part);
    expect(held).toEqual(events);
    expect(mergeEvents(held, undefined)).toEqual(events);
  });

  it("draws a half answer without a broken letter and keeps what was written when it is stopped", () => {
    const bytes = new TextEncoder().encode("güzel");
    const half = [running(1, 1), out(2, 2, bytes.slice(0, 2))];
    expect(thread(half, [])).toMatchObject({ running: true, items: [{ text: "g", state: "writing" }] });
    expect(short(thread([...half, out(3, 3, bytes.slice(2)), idle(4, 4)], []))).toEqual(["computer:güzel:stopped"]);
    expect(thread([...half, out(3, 3, bytes.slice(2))], [], true)).toMatchObject({ running: false, items: [{ text: "güzel", state: "stopped" }] });
  });

  it("says that an answer failed, and keeps the whole of a long one", () => {
    expect(short(thread([running(1, 1), said(2, 2, "error: no key")], []))).toEqual(["computer:no key:error"]);
    const long = "x".repeat(5000);
    expect((thread([running(1, 1), out(2, 2, long), said(3, 3, `${long.slice(0, 3999)}…`)], []).items[0] as { text: string }).text).toBe(long);
  });

  it("says of each message what the computer said about it, wherever it was written", () => {
    const events = [running(1, 2), receipt(2, 2, "web-0001", "written"), receipt(3, 3, "phone-001", "refused_busy"), receipt(4, 3, "web-0002", "write_failed"), said(5, 4, "ok"), idle(6, 4)];
    expect(short(thread(events, [wrote(1, 1, "a", "web-0001"), wrote(2, 2, "b", "phone-001"), wrote(3, 3, "c", "web-0002"), wrote(4, 9, "d", "web-0003"), wrote(5, 10, "e")])))
      .toEqual(["me:a:taken", "me:b:refused", "computer:ok:done", "me:c:unknown", "me:d:waiting", "me:e:sent"]);
  });

  it("does not wait for a closed computer", () => {
    expect(short(thread([ev(1, 5, "status", { state: "ended" })], [wrote(1, 9, "late", "web-0001")]))).toEqual(["me:late:unknown"]);
  });

  it("has a reason for every refusal", () => {
    expect(["refused_busy", "refused_stale_turn", "refused_expired", "refused_redacted", "refused_program", "refused_not_taken", "refused_not_running", "refused_new_one"].map(whyRefused))
      .toEqual(["busy", "busy", "expired", "redacted", "setup", "notTaken", "notTaken", "notTaken"]);
  });
});

describe("the chat of a run", () => {
  const m = (id: string, s: number, content = id, revision = 1): RunMessage => ({ id, role: "USER", content, createdAt: at(s), mine: true, revision });
  const page = (list: RunMessage[], nextCursor: string | null = null) => ({ messages: [...list].reverse(), nextCursor });

  it("holds each message once, oldest first, in its newest form", () => {
    const held = merge([m("a", 1), m("b", 2, "edited", 2)], [m("b", 2, "before the edit"), m("c", 3), m("a", 1)]);
    expect(held.map(x => x.content)).toEqual(["a", "edited", "c"]);
  });

  it("keeps older pages when the newest is read again, and leaves no gap when too much came in between", () => {
    const first = withNewest(null, page([m("c", 3), m("d", 4)], "older-1"));
    const both = withOlder(first, page([m("a", 1), m("b", 2)]));
    expect(withNewest(both, page([m("d", 4), m("e", 5)], "x"))).toMatchObject({ older: null, messages: [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }, { id: "e" }] });
    expect(withNewest(both, page([m("y", 8), m("z", 9)], "older-9"))).toEqual({ older: "older-9", messages: [m("y", 8), m("z", 9)] });
  });
});

it("has every word in every language, its own, with the same placeholders", () => {
  const flat = (o: object, at = ""): [string, string][] => Object.entries(o).flatMap(([k, v]) => typeof v === "string" ? [[at + k, v] as [string, string]] : flat(v, `${at}${k}.`));
  const en = flat(messages.en.app.sharedChats);
  const names = new Set(["system", "agent", "title", "messages", "stop"]); // the same word in some languages
  for (const locale of Object.keys(messages)) {
    const words = flat(messages[locale].app.sharedChats);
    expect(words.map(w => w[0]), locale).toEqual(en.map(w => w[0]));
    for (const [i, [key, text]] of words.entries()) {
      expect((text.match(/\{\w+/g) ?? []).sort(), `${locale} ${key}`).toEqual((en[i]![1].match(/\{\w+/g) ?? []).sort());
      if (locale !== "en" && !names.has(key)) expect(text, `${locale} ${key}`).not.toBe(en[i]![1]);
    }
    const why = flat(messages[locale].app.sharedChats.why).map(w => w[1]);
    expect(new Set(why).size, locale).toBe(why.length);
    const draft: Draft = { text: "x", id: null, phase: "returned", why: "busy" };
    expect(html(<DraftNote draft={draft} />, locale)).toContain(messages[locale].app.sharedChats.why.busy);
    expect(html(<DraftNote draft={{ ...emptyDraft, text: "x".repeat(4001) }} />, locale)).toMatch(/4[.,\s\u00a0\u202f]?001|٤٬٠٠١/);
  }
});

it("draws text as text, and says when a message waits too long", () => {
  const item = { who: "me" as const, key: "m1", at: at(0), text: "<b>hi</b>", state: "waiting" as const };
  const soon = html(<Thread items={[item]} running={false} now={Date.parse(at(10))} />), late = html(<Thread items={[item]} running={false} now={Date.parse(at(50))} />);
  expect(soon).toContain("&lt;b&gt;hi&lt;/b&gt;");
  expect(soon).toContain(messages.en.app.sharedChats.waiting);
  expect(late).toContain(messages.en.app.sharedChats.late);
  expect(html(<ChatRows chats={[]} sealed={2} />)).toContain("braavo daemon run --relay");
});
