/** Actual Settings TSX callbacks with deterministic hook/API boundaries.
 * This is module/handler evidence; it does not claim browser rendering. */
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { prepareExportPart } from "./personal-export";
import { ApiRequestError } from "./api";
import * as modelLists from "./model-lists";
import ts from "typescript";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as refusal from "./refusal";

function deferred() {
  let resolve!: (value: any) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<any>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
async function settle() { for (let n = 0; n < 8; n++) await Promise.resolve(); }

function settingsHarness() {
  const h: any = {
    session: { token: "synthetic-A", tenantId: "tenant-A", revision: 1 },
    downloads: [], revoked: [], calls: [], writes: [], feedback: [], pending: {}, tree: null,
  };
  const instances = new Map<string, any>();
  let context: any;
  let childId: string | undefined;
  const same = (a: any[], b: any[]) => a?.length === b?.length && a.every((v, i) => Object.is(v, b[i]));
  const hooks = {
    useState(initial: any) {
      const instance = context, index = instance.stateIndex++;
      if (!(index in instance.states)) instance.states[index] = typeof initial === "function" ? initial() : initial;
      return [instance.states[index], (value: any) => {
        h.writes.push([instance.id, index]);
        instance.states[index] = typeof value === "function" ? value(instance.states[index]) : value;
      }];
    },
    useId: () => "fixture-field-id",
    useRef(initial: any) { const index = context.refIndex++; return context.refs[index] ??= { current: initial }; },
    useEffect(fn: any, deps: any[]) {
      const index = context.effectIndex++, previous = context.effects[index];
      if (!previous || !same(previous.deps, deps)) context.effects[index] = { deps, fn, cleanup: previous?.cleanup, pending: true };
    },
  };
  const storeState = () => ({ ...h.session, sessionRevision: h.session.revision });
  const store = Object.assign((selector: any) => selector(storeState()), { getState: storeState });
  const current = (owner: any) => owner.revision === h.session.revision && owner.tenantId === h.session.tenantId;
  function call(name: string, args: any[]) {
    h.calls.push([name, ...args]);
    if (h.pending[name]) return h.pending[name];
    const values: Record<string, any> = {
      billingUsage: { plan: "INDIVIDUAL", live: { runs: 0, toolCalls: 0 } }, billingSubscription: {}, billingEntitlement: { effectiveTier: null, provider: null, expiresAt: null, autoRenew: null },
      getReferral: { code: "synthetic-referral", stats: {} },
      listProviders: [{ provider: "fixture", name: "Fixture", fields: [], setupGuide: "fixture" }],
      "users.me": { id: "user-A", name: "Profile-A", email: "private-A@example.invalid", createdAt: "2026-01-01", tenant: { name: "Workspace-A" } },
      getNotificationPrefs: {}, listCompanies: [{ id: "company-A", name: "Company-A" }, { id: "company-B", name: "Company-B" }],
      listIntegrations: [{ provider: "fixture", status: "ACTIVE", fieldsSet: [] }],
      "ai-get": { provider: "ANTHROPIC", model: "stored-A", hasApiKey: true, maskedApiKey: "masked-A", baseUrl: "" },
      "ai-save": { success: true }, "ai-test": { success: true, response: "synthetic OK" },
      models: { models: ["synthetic-model"] }, "users.updateMe": { name: "Updated" },
    };
    return Promise.resolve(values[name] ?? {});
  }
  const api: any = new Proxy({ users: new Proxy({}, { get: (_, key) => (...args: any[]) => call(`users.${String(key)}`, args) }) },
    { get: (object: any, key) => key in object ? object[key] : (...args: any[]) => call(String(key), args) });
  const endpoint = (path: string, options: any) => path.endsWith("/test") ? "ai-test"
    : path.includes("/models") ? "models" : options?.method === "PUT" ? "ai-save" : "ai-get";
  const apiFetch = (path: string, options: any) => {
    h.calls.push(["apiFetch", path, options]); return call(endpoint(path, options), [path, options]);
  };
  const rawFetch = async (path: string, options: any) => {
    h.calls.push(["rawFetch", path, options]);
    return { ok: true, json: () => call(endpoint(path, options), [path, options]) };
  };
  const element = (type: any, props: any, key?: any) => ({ type, props: props ?? {}, key });
  const source = process.env.SETTINGS_TEST_BASELINE === "HEAD"
    ? execFileSync("git", ["show", "HEAD:packages/ui/app/settings/page.tsx"], { cwd: resolve(process.cwd(), "../.."), encoding: "utf8" })
    : readFileSync(resolve(process.cwd(), "app/settings/page.tsx"), "utf8");
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const module = { exports: {} as any };
  const requireLocal = (name: string): any => {
    if (name === "react") return hooks;
    if (name.endsWith("/localized-error") || name.endsWith("/i18n/locales") || name.endsWith("/settingsTab") || name.endsWith("/billing-portal")) {
      const relative = name.endsWith("/billing-portal") ? "lib/billing-portal.ts" : name.endsWith("/localized-error") ? "lib/localized-error.ts" : name.endsWith("/settingsTab") ? "lib/settingsTab.ts" : "i18n/locales.ts";
      const localModule = { exports: {} as any };
      const compiled = ts.transpileModule(readFileSync(resolve(process.cwd(), relative), "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
      runInNewContext("(function(require,module,exports){" + compiled + "\n})", { Intl, Date, Error, URL, URLSearchParams })(requireLocal, localModule, localModule.exports);
      return localModule.exports;
    }
    if (name.endsWith("/refusal")) return refusal;
    if (name === "react/jsx-runtime") return { jsx: element, jsxs: element };
    if (name === "next/navigation") return { useRouter: () => ({ replace: (path: string) => h.feedback.push(["replace", path]) }) };
    if (name === "next-intl") return { useLocale: () => "en", useTranslations: () => (key: string) => key };
    if (name.endsWith("/personal-export")) return { prepareExportPart };
    if (name.endsWith("/api")) return { api, apiFetch, ApiRequestError };
    if (name.endsWith("/store")) return { useAppStore: store, captureAuthSession: () => ({ ...h.session }), isAuthSessionCurrent: current };
    if (name.endsWith("/useAuthGuard")) return { useAuthGuard: () => ({ token: h.session.token, hydrated: true }) };
    if (name.endsWith("/Toast")) return { useToast: () => ({ toast: (...args: any[]) => h.feedback.push(args) }) };
    if (name.endsWith("/EmailNotVerified")) return { default: () => null };
    if (name.endsWith("/model-lists")) return modelLists;
    if (name.endsWith("/plan-entitlements")) return { planAllowsLocalProvider: () => true };
    // BRA-006: the settings page renders the shared "subscribe in the app" box; it is not under test here.
    // ONY-09: the approved destinations card has its own test (lib/egress-rules-card.test.tsx).
    if (name.endsWith("/EgressRulesCard")) return { default: () => null };
    // What connectors may cost has its own test (lib/connector-cost-card.test.tsx).
    if (name.endsWith("/ConnectorCostCard")) return { default: () => null };
    // GUV-01: the card of the second step has its own test (lib/second-step.test.tsx).
    if (name.endsWith("/SecondStepCard")) return { default: () => null };
    // The setting for crash reports has its own tests (lib/crash-reports.test.tsx, e2e/crash-reports.spec.ts).
    if (name.endsWith("/CrashReportsCard")) return { default: () => null };
    if (name.endsWith("/SignOutEverywhereCard")) return { default: ({ children }: { children?: unknown }) => children ?? null };
    if (name.endsWith("/PaymentFailedNotice")) return { default: () => null };
    if (name.endsWith("/AppSubscribeBox")) return { default: () => null, appSubscribeCopy: () => ({}) };
    // BRA-274: the subscription line / read-failure guard are pure display helpers, covered by lib/subscription-line.test.tsx.
    if (name.endsWith("/subscription-line")) return { subscriptionLine: () => null, subscriptionLineText: () => "", guardPlanView: (view: any) => view, planUnavailable: () => false, paymentNotice: () => null, stripeBlocked: (e: any) => e?.code === "STRIPE_EGRESS_DENIED" };
    if (name.endsWith("/plan-gate")) return { showAppSubscribeBox: () => false, planLabelView: () => ({ kind: "none" }) };
    if (name === "@ai-company-os/core") return { PLAN_LIMITS: { FREE: { maxRunsPerMonth: 1, maxCompanies: 1 }, INDIVIDUAL: { maxRunsPerMonth: 10, maxCompanies: 3 } }, PLAN_PRICING: {}, PLAN_LABEL: {}, PLAN_ORDER: [], normalizePlanForEntitlement: (plan: string) => (plan === "INDIVIDUAL" || plan === "TEAM" ? plan : "MANUAL_REVIEW") };
    throw new Error(`Unexpected Settings import: ${name}`);
  };
  runInNewContext("(function(require,module,exports){" + code + "\n})", {
    console, AbortController, setTimeout, clearTimeout, fetch: rawFetch, Blob,
    URL: { createObjectURL(blob: Blob) { h.blob = blob; return "blob:fixture"; }, revokeObjectURL(url: string) { h.revoked.push(url); } },
    document: {
      body: { appendChild() {} },
      createElement: () => ({
        download: "", remove() {},
        click() {
          if (h.rejectDownload) throw new Error("Download blocked");
          h.downloads.push({ name: this.download, blob: h.blob });
        },
      }),
    },
    window: { location: { search: "", set href(value: string) { h.feedback.push(["href", value]); } } },
  })(requireLocal, module, module.exports);
  function renderComponent(component: any, id: string) {
    context = instances.get(id);
    if (!context) { context = { id, states: [], refs: [], effects: [] }; instances.set(id, context); }
    context.stateIndex = context.refIndex = context.effectIndex = 0;
    return component();
  }
  const retire = (id: string) => { const instance = instances.get(id); instance?.effects.forEach((effect: any) => effect?.cleanup?.()); instances.delete(id); };
  function expand(node: any): any {
    if (Array.isArray(node)) return node.map(expand);
    if (!node || typeof node !== "object") return node;
    if (typeof node.type === "function") return expand(node.type(node.props));
    return { ...node, props: { ...node.props, children: expand(node.props.children) } };
  }
  h.render = () => {
    let tree = renderComponent(module.exports.default, "root");
    if (typeof tree?.type === "function") {
      const id = "content:" + tree.key;
      if (childId && childId !== id) retire(childId);
      childId = id; tree = renderComponent(tree.type, id);
    } else if (!tree && childId) { retire(childId); childId = undefined; }
    h.tree = expand(tree); return h.tree;
  };
  h.flushEffects = () => { for (const instance of instances.values()) for (const effect of instance.effects) if (effect?.pending) { effect.pending = false; effect.cleanup?.(); effect.cleanup = effect.fn(); } };
  h.mount = async () => { h.render(); h.flushEffects(); await settle(); h.render(); h.flushEffects(); await settle(); h.render(); h.writes = []; };
  function walk(node: any, predicate: any): any {
    if (Array.isArray(node)) { for (const child of node) { const found = walk(child, predicate); if (found) return found; } return; }
    if (!node || typeof node !== "object") return;
    return predicate(node) ? node : walk(node.props?.children, predicate);
  }
  h.find = (predicate: any) => { const node = walk(h.tree, predicate); if (!node) throw new Error("Settings control missing"); return node; };
  h.button = (text: string) => h.find((node: any) => node.type === "button" && JSON.stringify(node.props.children).includes(text));
  h.nav = async (key: string) => { h.button(`app.settings.${key}`).props.onClick(); h.render(); h.flushEffects(); await settle(); h.render(); };
  h.password = () => h.find((node: any) => node.type === "input" && node.props.type === "password");
  h.typeKey = (value: string) => { h.password().props.onChange({ target: { value } }); h.render(); };
  h.company = (value: string) => { h.find((node: any) => node.type === "select" && JSON.stringify(node.props.children).includes("Company-A")).props.onChange({ target: { value } }); h.render(); h.flushEffects(); };
  h.unmount = () => { for (const id of [...instances.keys()]) retire(id); };
  h.text = () => JSON.stringify(h.tree);
  return h;
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it("resets the first B frame including profile, selected company and an unsaved AI key", async () => {
  const h = settingsHarness(); await h.mount(); await h.nav("navAi"); h.typeKey("synthetic-private-A");
  expect(h.password().props.value).toBe("synthetic-private-A");
  Object.assign(h.session, { token: "synthetic-B", tenantId: "tenant-B", revision: 2 });
  h.render(); // Deliberately inspect before B's effects or API responses.
  expect(h.text()).not.toContain("synthetic-private-A");
  expect(h.text()).not.toContain("private-A@example.invalid");
  expect(h.text()).not.toContain("Company-A");
  h.unmount();
});
it.each(["resolve", "reject"])("a late AI save %s cannot write state, feedback or timers after owner retirement", async outcome => {
  const h = settingsHarness(); await h.mount(); await h.nav("navAi"); h.typeKey("synthetic-key");
  const pending = deferred(); h.pending["ai-save"] = pending.promise;
  const action = h.button("app.settings.aiSaveButton").props.onClick();
  h.session.revision++; h.writes = []; h.feedback = [];
  if (outcome === "resolve") pending.resolve({ success: true }); else pending.reject(new Error("synthetic late error"));
  await action;
  expect(h.writes).toEqual([]); expect(h.feedback).toEqual([]); expect(vi.getTimerCount()).toBe(0);
  h.unmount();
});
it("an older company's integration read cannot replace the newly selected resource", async () => {
  const h = settingsHarness(), old = deferred(); h.pending.listIntegrations = old.promise;
  await h.mount(); await h.nav("navIntegrations");
  h.pending.listIntegrations = Promise.resolve([{ provider: "fixture", status: "NEW_COMPANY", fieldsSet: [] }]);
  h.company("company-B"); await settle(); h.render(); h.writes = [];
  old.resolve([{ provider: "fixture", status: "OLD_COMPANY", fieldsSet: [] }]); await settle(); h.render();
  expect(h.writes).toEqual([]); expect(h.text()).toContain("NEW_COMPANY"); expect(h.text()).not.toContain("OLD_COMPANY");
  h.unmount();
});
it("uses the bounded API boundary for every AI endpoint and aborts it on unmount", async () => {
  const h = settingsHarness(); await h.mount(); await h.nav("navAi"); h.typeKey("synthetic-key");
  await h.button("app.settings.aiSaveButton").props.onClick(); h.render();
  await h.button("app.settings.testConnection").props.onClick();
  expect(h.calls.filter((call: any[]) => call[0] === "rawFetch")).toHaveLength(0);
  const requests = h.calls.filter((call: any[]) => call[0] === "apiFetch");
  expect(requests.map((call: any[]) => call[1])).toEqual(expect.arrayContaining(["/settings/ai-config", "/settings/ai-providers/ANTHROPIC/models", "/settings/ai-config/test"]));
  h.unmount(); expect(requests.every((call: any[]) => call[2].signal.aborted)).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});
it("preserves unsaved edits and does not reload config on a same-owner token refresh", async () => {
  const h = settingsHarness(); await h.mount(); await h.nav("navAi"); h.typeKey("synthetic-draft");
  const reads = h.calls.filter((call: any[]) => call[0] === "ai-get").length;
  h.session.token = "synthetic-refreshed"; h.render(); h.flushEffects(); await settle(); h.render();
  expect(h.password().props.value).toBe("synthetic-draft");
  expect(h.calls.filter((call: any[]) => call[0] === "ai-get")).toHaveLength(reads);
  h.unmount();
});
it("OTO-02: the daily reminder is offered and saved only when the server names it, and follows approvals", async () => {
  const prefs = { approvals: true, risks: true, runs: true, drafts: true };
  const saved = async (h: any) => {
    await h.button("m8c8adacdb1db").props.onClick();
    return h.calls.filter((call: any[]) => call[0] === "updateNotificationPrefs").at(-1)[2];
  };
  const toggle = (h: any) => h.find((node: any) => node.props["data-testid"] === "approval-reminders");
  const old = settingsHarness(); old.pending.getNotificationPrefs = Promise.resolve(prefs);
  await old.mount(); await old.nav("navNotifications");
  expect(old.text()).not.toContain("waiting.reminder");
  expect(await saved(old)).toEqual({ approvals: true, risks: true, runs: true });
  old.unmount();
  const h = settingsHarness(); h.pending.getNotificationPrefs = Promise.resolve({ ...prefs, approvalReminders: true, timeZone: null });
  await h.mount(); await h.nav("navNotifications");
  expect(toggle(h).props).toMatchObject({ "aria-pressed": true, disabled: false });
  toggle(h).props.onClick(); h.render();
  expect(await saved(h)).toEqual({ approvals: true, risks: true, runs: true, approvalReminders: false });
  h.unmount();
  const off = settingsHarness(); off.pending.getNotificationPrefs = Promise.resolve({ ...prefs, approvals: false, approvalReminders: true });
  await off.mount(); await off.nav("navNotifications");
  expect(toggle(off).props).toMatchObject({ "aria-pressed": false, disabled: true });
  off.unmount();
});
it("a save of an older draft cannot erase a newly typed AI key or claim it was saved", async () => {
  const h = settingsHarness(); await h.mount(); await h.nav("navAi"); h.typeKey("synthetic-first");
  const pending = deferred(); h.pending["ai-save"] = pending.promise;
  const action = h.button("app.settings.aiSaveButton").props.onClick();
  h.typeKey("synthetic-second"); pending.resolve({ success: true }); await action; h.render();
  expect(h.password().props.value).toBe("synthetic-second");
  expect(h.text()).not.toContain("app.settings.aiSavedToast");
  h.unmount();
});
it("a late initial AI config cannot replace the provider selected while it was loading", async () => {
  const h = settingsHarness(), pending = deferred(); h.pending["ai-get"] = pending.promise;
  await h.mount(); await h.nav("navAi");
  h.button("OpenAI").props.onClick(); h.render(); h.typeKey("synthetic-openai-draft");
  pending.resolve({ provider: "ANTHROPIC", model: "stored-A", hasApiKey: true });
  await settle(); h.render();
  expect(h.button("OpenAI").props["aria-pressed"]).toBe(true);
  expect(h.password().props.value).toBe("synthetic-openai-draft");
  h.unmount();
});
it("a retired integration action never follows up against the old company using the new resource", async () => {
  const h = settingsHarness(); await h.mount(); await h.nav("navIntegrations");
  h.find((node: any) => node.type === "div" && node.props.onClick && JSON.stringify(node.props.children).includes("Fixture")).props.onClick();
  h.render();
  const pending = deferred(); h.pending.testIntegration = pending.promise;
  const action = h.button("m2f159920cfcf").props.onClick();
  h.company("company-B"); await settle(); h.render(); h.writes = [];
  const callsBefore = h.calls.filter((call: any[]) => call[0] === "listIntegrations").length;
  pending.resolve({ success: true }); await action;
  expect(h.writes).toEqual([]);
  expect(h.calls.filter((call: any[]) => call[0] === "listIntegrations")).toHaveLength(callsBefore);
  h.unmount();
});

// ─── BRA-326: Settings "Manage Billing" button ───
const PORTAL_OK = "https://billing.stripe.com/p/session/test_abc123";
async function pressManageBilling(h: any, portal: Promise<any>) {
  h.pending.billingSubscription = Promise.resolve({ stripeCustomerId: "cus_synthetic" });
  h.pending.billingPortal = portal;
  await h.mount(); await h.nav("navBilling");
  const action = h.button("app.settings.manageBilling").props.onClick();
  await action; h.render();
}
it("ONY-09 settings: says that the server's outbound rules blocked Stripe, and only then", async () => {
  for (const [error, shown] of [[{ status: 503, code: "STRIPE_EGRESS_DENIED" }, true], [{ status: 503 }, false]] as const) {
    const h = settingsHarness();
    h.pending.billingSubscription = Promise.reject(error);
    await h.mount(); await h.nav("navBilling");
    expect(h.text().includes("app.billing.stripeBlocked")).toBe(shown);
    h.unmount();
  }
});
const hrefs = (h: any) => h.feedback.filter((f: any[]) => f[0] === "href");
it.each([[{}], [{ url: "" }], [undefined], [{ url: "undefined" }], [{ url: "/settings/undefined" }], [{ url: "http://insecure.example/x" }], [{ url: "javascript:alert(1)" }]])(
  "BRA-326 settings: portal response %j does not navigate and shows the portal-unavailable error", async (response) => {
    const h = settingsHarness(); await pressManageBilling(h, Promise.resolve(response));
    expect(hrefs(h)).toEqual([]);
    expect(h.text()).toContain("app.billing.portalUnavailable");
    h.unmount();
  });
it("BRA-326 settings: a valid https address navigates exactly once and shows no error", async () => {
  const h = settingsHarness(); await pressManageBilling(h, Promise.resolve({ url: PORTAL_OK }));
  expect(hrefs(h)).toEqual([["href", PORTAL_OK]]);
  expect(h.text()).not.toContain("app.billing.portalUnavailable");
  h.unmount();
});
it("BRA-326 settings: a thrown request shows an error and does not navigate", async () => {
  const h = settingsHarness(); const rejected = Promise.reject(new Error("synthetic")); rejected.catch(() => {});
  await pressManageBilling(h, rejected);
  expect(hrefs(h)).toEqual([]);
  expect(h.text()).toContain("app.billing.portalUnavailable");
  h.unmount();
});
it("BRA-326 settings: a timed-out request shows an error and does not navigate", async () => {
  const h = settingsHarness(); const rejected = Promise.reject(Object.assign(new Error("t"), { name: "TimeoutError" })); rejected.catch(() => {});
  await pressManageBilling(h, rejected);
  expect(hrefs(h)).toEqual([]);
  expect(h.text()).toContain('"children":"timeout"');
  h.unmount();
});
it("BRA-326 settings: a second press while the request is in flight sends no second request, and the button works again after an error", async () => {
  const h = settingsHarness(), pending = deferred();
  h.pending.billingSubscription = Promise.resolve({ stripeCustomerId: "cus_synthetic" });
  h.pending.billingPortal = pending.promise;
  await h.mount(); await h.nav("navBilling");
  const first = h.button("app.settings.manageBilling").props.onClick(); h.render();
  expect(h.button("app.settings.manageBilling").props.disabled).toBe(true);
  const second = h.button("app.settings.manageBilling").props.onClick();
  pending.resolve({}); await first; await second; h.render();
  expect(h.calls.filter((c: any[]) => c[0] === "billingPortal")).toHaveLength(1);
  expect(h.button("app.settings.manageBilling").props.disabled).toBeFalsy();
  h.pending.billingPortal = Promise.resolve({ url: PORTAL_OK });
  await h.button("app.settings.manageBilling").props.onClick();
  expect(hrefs(h)).toEqual([["href", PORTAL_OK]]);
  h.unmount();
});
it("BRA-326 settings: the error is announced to assistive technology (role=alert)", async () => {
  const h = settingsHarness(); await pressManageBilling(h, Promise.resolve({}));
  const alert = h.find((n: any) => n.props?.role === "alert");
  expect(JSON.stringify(alert.props.children)).toContain("app.billing.portalUnavailable");
  h.unmount();
});

// BRA-145: run the Settings callbacks with synthetic responses and download links.
const part = (page: number, nextCursor: string | null) => ({
  profile: { id: "user-A" }, tenant: { id: "tenant-A" }, activity: [{ action: "test" }],
  exportedAt: "2026-01-01T00:00:00Z", notificationPreferences: null, skillPublisher: null,
  companyMemberships: [], approvalDecisions: [], devices: [], ownedRuns: [],
  subscription: { storeSubscriptions: [{ id: page }] },
  exportLimits: { page, perList: 1000, truncatedLists: nextCursor ? ["subscription.storeSubscriptions"] : [], nextCursor },
});
type ExportHarness = {
  calls: [string, string, string | null, AbortSignal][];
  pending: Record<string, Promise<unknown>>;
  button(key: string): { props: { onClick(): Promise<void> } };
  render(): void;
};
const exportCalls = (h: ExportHarness) => h.calls.filter(([name]) => name === "users.exportMyData");
async function download(h: ExportHarness, result: unknown, button = "exportMyData") {
  const press = h.button(`app.settings.${button}`).props.onClick;
  h.pending["users.exportMyData"] = result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
  await press();
  h.render();
}

it("downloads separate JSON parts, strips the continuation, and shows whether more data remains", async () => {
  const h = settingsHarness(); await h.mount();
  await download(h, part(1, "synthetic-cursor"));
  expect(h.text()).toContain("app.settings.exportMore");
  expect(h.text()).not.toContain("synthetic-cursor");
  expect(exportCalls(h)).toHaveLength(1);
  expect(h.downloads).toHaveLength(1);
  await download(h, part(2, null), "exportNext");
  expect(exportCalls(h).map(call => call[2])).toEqual([null, "synthetic-cursor"]);
  expect(h.text()).toContain("app.settings.exportComplete");
  expect(h.text()).not.toContain("app.settings.exportNext");
  expect(h.revoked).toHaveLength(2);
  expect(h.downloads).toHaveLength(2);
  for (const [i, file] of h.downloads.entries()) {
    expect(file.name.endsWith(`-part-${i + 1}.json`)).toBe(true);
    expect(file.name).not.toContain("synthetic-cursor");
    const saved = JSON.parse(await file.blob.text());
    expect(saved.exportLimits).not.toHaveProperty("nextCursor");
    expect(saved.exportLimits.page).toBe(i + 1);
    expect(saved.subscription.storeSubscriptions).toEqual([{ id: i + 1 }]);
  }
  h.unmount();
});

it("keeps the next part after throttling and restarts after an expired continuation", async () => {
  const h = settingsHarness(); await h.mount();
  await download(h, part(1, "retry"));
  await download(h, new ApiRequestError(429, "temporary"), "exportNext");
  expect(h.text()).toContain("app.settings.exportFailedToast");
  expect(h.text()).not.toContain("app.settings.exportMore");
  expect(h.feedback).not.toContainEqual(["app.settings.exportFailedToast", "error"]);
  await download(h, new ApiRequestError(400, "expired"), "exportNext");
  expect(h.text()).toContain("app.settings.exportRestart");
  expect(h.text()).not.toContain("app.settings.exportFailedToast");
  expect(h.downloads).toHaveLength(1);
  await download(h, part(1, null));
  expect(exportCalls(h).map(call => call[2])).toEqual([null, "retry", "retry", null]);
  h.unmount();
});

it.each([
  ["temporary", "exportFailedToast", "error"],
  ["expired", "exportRestart", "error"],
  ["complete", "exportComplete", "info"],
  ["more", "exportMore", "info"],
])("reports a late export result once outside the profile panel: %s", async (result, message, tone) => {
  const h = settingsHarness(); await h.mount();
  await download(h, part(1, "cursor"));
  const pending = deferred();
  h.pending["users.exportMyData"] = pending.promise;
  const action = h.button("app.settings.exportNext").props.onClick();
  await h.nav("navNotifications");
  if (result === "temporary") pending.reject(new Error("offline"));
  else if (result === "expired") pending.reject(new ApiRequestError(400, "expired"));
  else pending.resolve(part(2, result === "more" ? "another" : null));
  await action;
  expect(h.feedback).toEqual([[`app.settings.${message}`, tone]]);
  await h.nav("navProfile");
  expect(h.text()).toContain(`app.settings.${message}`);
  expect(h.feedback).toHaveLength(1);
  h.unmount();
});

it("blocks overlapping and stale downloads, dropping progress before the next session renders", async () => {
  const h = settingsHarness(); await h.mount();
  await download(h, part(1, "old"));
  const pending = deferred(); h.pending["users.exportMyData"] = pending.promise;
  const press = h.button("app.settings.exportNext").props.onClick;
  const first = press(); const second = press();
  expect(exportCalls(h)).toHaveLength(2);
  h.session.revision++; h.render();
  expect(h.text()).not.toContain("app.settings.exportNext");
  h.writes = [];
  pending.resolve(part(2, null)); await Promise.all([first, second]); await press();
  expect(h.downloads).toHaveLength(1);
  expect(exportCalls(h)).toHaveLength(2);
  expect(h.writes).toEqual([]);
  h.unmount();
});

it("still downloads older exports and warns about a truncated list with no continuation", async () => {
  const h = settingsHarness(); await h.mount();
  const { exportLimits, ...legacy } = part(1, null);
  await download(h, legacy);
  expect(h.text()).toContain("app.settings.exportRequested");
  expect(h.text()).not.toContain("app.settings.exportComplete");
  expect(JSON.parse(await h.downloads[0].blob.text())).toEqual(legacy);
  await download(h, { ...legacy, exportLimits: { perList: exportLimits.perList, truncatedLists: ["activity"] } });
  expect(h.downloads).toHaveLength(2);
  expect(h.text()).toContain("app.settings.exportPartial");
  expect(h.text()).not.toContain("app.settings.exportComplete");
  h.unmount();
});

it("cleans up a failed download without advancing, even across a token refresh", async () => {
  const h = settingsHarness(); await h.mount();
  await download(h, part(1, "continue"));
  h.rejectDownload = true;
  await download(h, part(2, null), "exportNext");
  expect(h.revoked).toHaveLength(2);
  expect(h.text()).not.toContain("app.settings.exportComplete");
  expect(h.text()).toContain("app.settings.exportFailedToast");
  h.session.token = "rotated"; h.render();
  h.rejectDownload = false;
  await download(h, part(2, null), "exportNext");
  expect(exportCalls(h).at(-1)?.slice(1, 3)).toEqual(["rotated", "continue"]);
  expect(h.text()).not.toContain("app.settings.exportFailedToast");
  expect(h.downloads).toHaveLength(2);
  h.unmount();
});

it("cancels the export on unmount and ignores a late result", async () => {
  const h = settingsHarness(); await h.mount();
  const pending = deferred(); h.pending["users.exportMyData"] = pending.promise;
  const action = h.button("app.settings.exportMyData").props.onClick();
  h.unmount(); h.writes = [];
  expect(exportCalls(h)[0][3].aborted).toBe(true);
  pending.resolve(part(1, "discard")); await action;
  expect(h.downloads).toEqual([]);
  expect(h.writes).toEqual([]);
  h.unmount();
});

it("retries owner verification on demand when the initial profile request failed", async () => {
  const h = settingsHarness(); const profile = deferred();
  h.pending["users.me"] = profile.promise;
  const mounted = h.mount(); profile.reject(new Error("offline")); await mounted;
  expect(h.button("app.settings.exportMyData").props.disabled).toBe(false);
  delete h.pending["users.me"];
  await download(h, part(1, null));
  expect(h.calls.filter(([name]: string[]) => name === "users.me")).toHaveLength(2);
  expect(h.downloads).toHaveLength(1);
  h.unmount();
});

it("does not save a malformed last part or report completion", async () => {
  const h = settingsHarness(); await h.mount();
  await download(h, part(1, "next"));
  await download(h, { ...part(2, null), subscription: {} }, "exportNext");
  expect(h.downloads).toHaveLength(1);
  expect(h.text()).toContain("app.settings.exportNext");
  expect(h.text()).not.toContain("app.settings.exportComplete");
  h.unmount();
});
