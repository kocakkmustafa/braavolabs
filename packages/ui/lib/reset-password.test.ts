/** The reset page: the real page and api source in the small renderer of the cost tests. Not a browser: no layout, no real focus order. */
import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SUPPORT_EMAIL } from "./contact";
import { messagesOf, mountScreen, type Host } from "./run-cost/harness";

const LOCALES = readdirSync("messages").filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5));
type Reply = { status: number; body: unknown };
const dead: Reply = { status: 400, body: { error: "Invalid or expired reset token", message: "x", statusCode: 400, code: "RESET_LINK_INVALID" } };
afterEach(() => vi.unstubAllGlobals());

async function open(answer: Reply, { locale = "en", search = `token=${randomUUID()}`, forgot = { message: "ok" } as object } = {}) {
  const h = mountScreen("app/reset-password/page.tsx", { locale, search });
  vi.stubGlobal("fetch", async (url: string, init: { body: string }) => {
    h.calls.push({ method: "POST", path: String(url).split("/auth/")[1], body: JSON.parse(init.body) });
    const { status, body } = h.calls.at(-1)!.path === "forgot-password" ? { status: 200, body: forgot } : answer;
    return new Response(JSON.stringify(body), { status });
  });
  await h.mount();
  const one = (test: (n: Host) => boolean) => h.all(test)[0];
  const inputs = (type: string) => h.all((n) => n.type === "input" && n.props.type === type);
  const type = async (node: Host, value: string) => h.fire(node, "onChange", { target: { value } });
  const submit = async () => h.fire(one((n) => n.type === "form"), "onSubmit");
  const newPassword = async () => {
    const value = `Aa1${randomUUID()}`;
    await type(inputs("password")[0], value);
    await type(inputs("password")[1], value);
    await submit();
  };
  return Object.assign(h, { one, inputs, type, submit, newPassword, alert: () => one((n) => n.props.role === "alert") });
}

describe("a dead reset link", () => {
  it.each([["the code", dead], ["an older server without the code", { ...dead, body: { ...(dead.body as object), code: undefined } }]])(
    "says what is wrong and offers a new link (%s)", async (_name, answer) => {
      const h = await open(answer);
      await h.newPassword();
      expect(h.textOf(h.alert())).toBe("This link has expired or was already used. Request a new one here.");
      expect(h.document.activeElement).toBe(h.alert().el);
      expect(h.inputs("password")).toEqual([]);
      expect(h.pushed).toEqual(["/reset-password"]); // a reload does not try the dead link again
      expect(h.text()).not.toContain(messagesOf("en").auth.errors.generic);

      await h.type(h.inputs("email")[0], "a@example.test");
      await h.submit();
      expect(h.calls.at(-1)).toMatchObject({ path: "forgot-password", body: { email: "a@example.test" } });
      // The answer is the one everybody gets; nothing says whether there is an account.
      expect(h.text()).toContain(messagesOf("en").auth.forgot.successDesc);
      expect(h.alert()).toBeUndefined();
    });

  it.each([["without its token", "token="], ["longer than the server takes", `token=${"a".repeat(257)}`]])(
    "a link %s is explained at once, without a request", async (_name, search) => {
      const h = await open(dead, { search });
      expect(h.textOf(h.alert())).toBe(messagesOf("en").auth.reset.linkDead);
      expect(h.inputs("password")).toEqual([]);
      expect(h.inputs("email")).toHaveLength(1);
      expect(h.calls).toEqual([]);
    });

  it("the page without a link says nothing about one", async () => {
    expect((await open(dead, { search: "" })).alert()).toBeUndefined();
  });

  it("a newer link opened in the same tab shows the password form again", async () => {
    const h = await open(dead);
    await h.newPassword();
    h.search = `token=${randomUUID()}`;
    await h.rerender();
    expect(h.inputs("password")).toHaveLength(2);
    expect(h.alert()).toBeUndefined();
  });

  it("another refusal is not taken for a dead link", async () => {
    for (const answer of [{ status: 400, body: { error: "Validation failed", statusCode: 400 } }, { status: 503, body: { error: "x" } }]) {
      const h = await open(answer);
      await h.newPassword();
      expect(h.inputs("password")).toHaveLength(2);
      expect(h.alert()).toBeUndefined();
      expect(h.pushed).toEqual([]);
    }
  });

  it("every language has its own text", () => {
    expect(LOCALES.length).toBeGreaterThanOrEqual(15);
    const en = messagesOf("en").auth.reset.linkDead;
    for (const locale of LOCALES) {
      const own = messagesOf(locale).auth.reset.linkDead;
      expect(own, locale).toBeTruthy();
      if (locale !== "en") expect(own, locale).not.toBe(en);
    }
  });
});

describe("a password that breaks the rules", () => {
  const tail = () => randomUUID().replace(/[^0-9]/g, "").padEnd(12, "7");
  const cases: [string, () => string, string[]][] = [
    ["empty", () => "", ["min", "upper", "lower", "digit"]],
    ["short", () => "aB3", ["min"]],
    ["without a large letter", () => `b${tail()}`, ["upper"]],
    ["without a small letter", () => `B${tail()}`, ["lower"]],
    ["without a digit", () => "aB".repeat(6), ["digit"]],
    ["with a large letter and a digit of another script only", () => "Ça٣".repeat(4), ["upper", "digit"]],
    ["too long", () => "aB3".repeat(43), ["max"]],
  ];
  const say = (locale: string, rule: string) => messagesOf(locale).auth.validation.rules[rule].replace("{n}", rule === "max" ? "128" : "8");
  const items = (h: Awaited<ReturnType<typeof open>>) => h.all((n) => n.type === "li").map(h.textOf);

  it.each(cases)("%s: names exactly what is missing, at the field, and asks the server nothing", async (_name, make, rules) => {
    const h = await open(dead);
    const value = make();
    for (const field of [0, 1]) await h.type(h.inputs("password")[field], value);
    await h.submit();
    expect(items(h)).toEqual(rules.map((rule) => say("en", rule)));
    const [field, confirm] = h.inputs("password");
    expect(field.props["aria-invalid"]).toBe(true);
    expect(field.props["aria-describedby"]).toBe(h.alert().props.id);
    expect(h.document.activeElement).toBe(field.el);
    expect(confirm.props["aria-invalid"]).toBeUndefined();
    expect(h.calls).toEqual([]);
  });

  it("says nothing before the first try, shortens while typing and goes when all is met", async () => {
    const h = await open(dead);
    await h.type(h.inputs("password")[0], "b");
    expect(h.alert()).toBeUndefined();
    await h.submit();
    expect(items(h)).toHaveLength(3);
    await h.type(h.inputs("password")[0], "bA3");
    expect(items(h)).toEqual([say("en", "min")]);
    await h.type(h.inputs("password")[0], `bA3${tail()}`);
    expect(h.alert()).toBeUndefined();
    expect(h.inputs("password")[0].props["aria-invalid"]).toBeUndefined();
  });

  it("every language names every rule in its own words", async () => {
    for (const locale of LOCALES) {
      const h = await open(dead, { locale });
      await h.submit();
      expect(items(h), locale).toEqual(["min", "upper", "lower", "digit"].map((rule) => say(locale, rule)));
      if (locale !== "en") for (const rule of ["intro", "min", "max", "upper", "lower", "digit"]) expect(say(locale, rule), locale).not.toBe(say("en", rule));
    }
  });
});

describe("after a link was asked for", () => {
  const ask = async (forgot: object, locale: string) => {
    const h = await open(dead, { locale, search: "", forgot });
    await h.type(h.inputs("email")[0], "a@example.test");
    await h.submit();
    return h.text();
  };
  const own = (locale: string) => {
    const f = messagesOf(locale).auth.forgot;
    const fill = (s: string) => s.split("{email}");
    return { f, noMail: fill(f.noMail), down: fill(f.down) };
  };

  it("says what to do when nothing arrives; an older server without `mailDown` too", async () => {
    for (const answer of [{ message: "ok" }, { message: "ok", mailDown: false }]) {
      const text = await ask(answer, "en");
      const { f, noMail } = own("en");
      for (const part of [f.successTitle, f.successDesc, ...noMail, SUPPORT_EMAIL]) expect(text).toContain(part);
      expect(text).not.toContain(f.downTitle);
    }
  });

  it("says in every language that mail cannot be sent now, and promises none", async () => {
    for (const locale of LOCALES) {
      const text = await ask({ message: "ok", mailDown: true }, locale);
      const { f, down } = own(locale);
      for (const part of [f.downTitle, ...down, SUPPORT_EMAIL]) expect(text, locale).toContain(part);
      for (const part of [f.successTitle, f.successDesc]) expect(text, locale).not.toContain(part);
    }
  });
});

it("the way back to the login has one arrow, in every language and on both views", async () => {
  for (const locale of LOCALES) {
    const h = await open(dead, { locale, search: "" });
    const back = () => h.textOf(h.one((n) => n.type === "a" && n.props.href === "/login"));
    expect(back().match(/[←→]/g), locale).toHaveLength(1);
    await h.type(h.inputs("email")[0], "a@example.test");
    await h.submit();
    expect(back().match(/[←→]/g), locale).toHaveLength(1);
  }
});
