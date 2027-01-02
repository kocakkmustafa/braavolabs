/** The "address not verified" note: its real handler with deterministic hooks, and the texts around lost mail. */
import { readdirSync, readFileSync } from "node:fs";
import { beforeEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ states: [] as unknown[], cursor: 0, ref: { current: false }, send: vi.fn() }));
vi.mock("react", async original => ({
  ...await original<typeof import("react")>(),
  useRef: () => h.ref,
  useState: (initial: unknown) => {
    const i = h.cursor++;
    if (!(i in h.states)) h.states[i] = initial;
    return [h.states[i], (next: unknown) => { h.states[i] = next; }];
  },
}));
vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: (space: string) => (key: string, values?: Record<string, string>) => `${space}.${key}${values ? JSON.stringify(values) : ""}`,
}));
vi.mock("./api", () => ({ api: { resendVerifyEmail: h.send } }));

import EmailNotVerified from "../components/EmailNotVerified";
import { SUPPORT_EMAIL } from "./contact";

let mailDown: boolean | undefined;
const render = () => { h.cursor = 0; return EmailNotVerified({ token: "synthetic", email: "a@example.test", mailDown }); };
const texts = () => nodes(render()).map(n => n.props?.children);
const HELP = `{"email":"${SUPPORT_EMAIL}"}`;
const nodes = (n: any): any[] => !n || typeof n !== "object" ? [] : Array.isArray(n) ? n.flatMap(nodes) : [n, ...nodes(n.props?.children)];
const one = (match: (props: any) => boolean) => nodes(render()).find(n => match(n.props ?? {}));
const click = () => one(p => p.type === "button").props.onClick();
const alert = () => one(p => p.role === "alert")?.props.children;
const status = () => one(p => p.role === "status").props.children;

beforeEach(() => { h.states = []; h.ref.current = false; h.send.mockReset(); mailDown = undefined; });

it("sends once while a request is open and then says that a new link was sent", async () => {
  let done!: () => void;
  h.send.mockReturnValue(new Promise(resolve => { done = () => resolve({ alreadyVerified: false }); }));
  const first = click();
  expect(one(p => p.type === "button").props["aria-disabled"]).toBe(true);
  await click();
  expect(h.send.mock.calls).toEqual([["synthetic"]]);
  expect(status()).toBe("");
  done(); await first;
  expect(status()).toBe('app.verifyEmail.sent{"email":"a@example.test"}');
  expect(alert()).toBeUndefined();
});

it("says honestly that the mail did not leave, and a later try clears it", async () => {
  h.send.mockRejectedValueOnce(Object.assign(new Error("private"), { status: 503, code: "EMAIL_NOT_SENT" }));
  await click();
  expect(alert()).toBe(`app.verifyEmail.failed{"support":"${SUPPORT_EMAIL}"}`);
  expect(status()).toBe("");
  h.send.mockResolvedValueOnce({});
  await click();
  expect(alert()).toBeUndefined();
  expect(status()).toContain("sent");
});

it("does not promise a mail when the address was verified in another tab", async () => {
  h.send.mockResolvedValueOnce({ alreadyVerified: true });
  expect(one(p => p["aria-label"] === "app.verifyEmail.title")).toBeDefined();
  await click();
  expect(status()).toBe("a@example.test: app.settings.verifiedBadge");
  // The card no longer says that the address is not verified, offers no mail, and the keyboard goes on from the heading.
  expect(one(p => p["aria-label"] === "app.verifyEmail.verifiedTitle")).toBeDefined();
  const heading = one(p => p.tabIndex === -1);
  expect(heading.props.children).toBe("app.verifyEmail.verifiedTitle");
  expect(one(p => p.type === "button")).toBeUndefined();
  const shown = nodes(render()).map(n => n.props?.children);
  for (const old of ["title", "send"]) expect(shown).not.toContain(`app.verifyEmail.${old}`);
  const focus = vi.fn();
  const ref = heading.props.ref ?? heading.ref;
  const body = {};
  vi.stubGlobal("document", { body, activeElement: { tagName: "INPUT" } });
  ref({ focus });
  expect(focus).not.toHaveBeenCalled(); // typing in another field meanwhile: the focus stays there
  vi.stubGlobal("document", { body, activeElement: body });
  ref({ focus });
  expect(focus).toHaveBeenCalledOnce();
  vi.unstubAllGlobals();
  expect(one(p => p.tabIndex === -1).props.ref ?? one(p => p.tabIndex === -1).ref).toBe(ref); // stable: a redraw takes no focus
});

it("says what to do when a sent mail does not arrive", async () => {
  expect(texts()).not.toContain(`auth.forgot.noMail${HELP}`);
  h.send.mockResolvedValueOnce({ alreadyVerified: false });
  await click();
  expect(texts()).toContain(`auth.forgot.noMail${HELP}`);
});

it("says that mail cannot be sent at the moment, until one leaves or the try itself answers", async () => {
  expect(texts()).not.toContain("auth.forgot.downTitle");
  mailDown = true;
  expect(texts()).toEqual(expect.arrayContaining(["auth.forgot.downTitle", `auth.forgot.down${HELP}`]));
  h.send.mockRejectedValueOnce(Object.assign(new Error("private"), { status: 503, code: "EMAIL_NOT_SENT" }));
  await click();
  expect(alert()).toContain("app.verifyEmail.failed");
  expect(texts()).not.toContain("auth.forgot.downTitle");
  h.send.mockResolvedValueOnce({ alreadyVerified: false });
  await click();
  expect(texts()).not.toContain("auth.forgot.downTitle");
  expect(texts()).toContain(`auth.forgot.noMail${HELP}`);
});

it("keeps the known answer for too many requests", async () => {
  h.send.mockRejectedValueOnce(Object.assign(new Error("x"), { status: 429 }));
  await click();
  expect(alert()).toBe("surface.error.rateLimit");
});

it("names the way out in every language, with the placeholders the code fills", () => {
  for (const file of readdirSync("messages").filter(f => f.endsWith(".json"))) {
    const m = JSON.parse(readFileSync(`messages/${file}`, "utf8"));
    const v = m.app.verifyEmail;
    const { noMail, down, downTitle } = m.auth.forgot;
    expect([file, noMail, down]).toEqual([file, expect.stringContaining("{email}"), expect.stringContaining("{email}")]);
    expect([file, downTitle]).toEqual([file, expect.stringMatching(/\S/)]);
    if (file !== "en.json") expect([file, downTitle]).not.toEqual([file, JSON.parse(readFileSync("messages/en.json", "utf8")).auth.forgot.downTitle]);
    expect([file, v.body, v.sent, v.failed]).toEqual([file, expect.stringContaining("{email}"), expect.stringContaining("{email}"), expect.stringContaining("{support}")]);
    expect([v.title, v.send, v.sending, v.verifiedTitle].every(Boolean)).toBe(true);
    expect([file, v.verifiedTitle]).not.toEqual([file, v.title]);
  }
});
