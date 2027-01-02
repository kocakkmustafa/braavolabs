/** BRA-326: the /billing page "Manage Billing" button. Handler-level evidence with the real page TSX
 * (deterministic hook/API boundaries); it does not claim browser rendering — see e2e/billing-portal-guard.spec.ts. */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { expect, it } from "vitest";
import * as refusal from "./refusal";

const PORTAL_OK = "https://billing.stripe.com/p/session/test_abc123";
function deferred() { let resolve!: (v: any) => void; const promise = new Promise<any>((y) => { resolve = y; }); return { promise, resolve }; }
async function settle() { for (let n = 0; n < 8; n++) await Promise.resolve(); }
function compile(relative: string, requireLocal: (n: string) => any, globals: any = {}) {
  const code = ts.transpileModule(readFileSync(resolve(process.cwd(), relative), "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const module = { exports: {} as any };
  runInNewContext("(function(require,module,exports){" + code + "\n})", { Intl, Date, Error, URL, URLSearchParams, console, setTimeout, clearTimeout, ...globals })(requireLocal, module, module.exports);
  return module.exports;
}

function billingHarness(portal: () => Promise<any>, subscription: () => Promise<any> = () => Promise.resolve({ stripeCustomerId: "cus_synthetic" })) {
  const h: any = { calls: [], hrefs: [], tree: null };
  const state: any[] = []; let index = 0; const refs: any[] = []; const effects: any[] = []; const queued: any[] = [];
  const hooks = {
    useState(initial: any) { const i = index++; if (!(i in state)) state[i] = typeof initial === "function" ? initial() : initial; return [state[i], (v: any) => { state[i] = typeof v === "function" ? v(state[i]) : v; }]; },
    useRef(initial: any) { const i = index++; return (refs[i] ??= { current: initial }); },
    useEffect(fn: any, deps: any[]) { const i = index++; const prev = effects[i]; if (!prev || prev.deps?.length !== deps?.length || deps.some((d: any, k: number) => !Object.is(d, prev.deps[k]))) { effects[i] = { deps }; queued.push(fn); } },
  };
  const api = new Proxy({}, { get: (_, key) => (...args: any[]) => { h.calls.push([String(key), ...args]); return key === "billingPortal" ? portal() : key === "billingSubscription" ? subscription() : Promise.resolve({}); } });
  const element = (type: any, props: any, key?: any) => ({ type, props: props ?? {}, key });
  const requireLocal = (name: string): any => {
    if (name === "react") return hooks;
    if (name.endsWith("/refusal")) return refusal;
    if (name === "react/jsx-runtime") return { jsx: element, jsxs: element };
    if (name === "next-intl") return { useLocale: () => "en", useTranslations: () => (key: string) => key };
    if (name.endsWith("/localized-error")) return compile("lib/localized-error.ts", requireLocal);
    if (name.endsWith("/billing-portal")) return compile("lib/billing-portal.ts", requireLocal);
    if (name.endsWith("/i18n/locales")) return { formatDateTime: () => "", currentTimeZone: () => "UTC" };
    if (name.endsWith("/api")) return { api };
    if (name.endsWith("/useAuthGuard")) return { useAuthGuard: () => ({ token: "synthetic", hydrated: true }) };
    if (name.endsWith("/AppSubscribeBox")) return { default: () => null, appSubscribeCopy: () => ({}) };
    if (name.endsWith("/PaymentFailedNotice")) return { default: () => null };
    if (name.endsWith("/PlanSummaryCard")) return { default: () => null };
    if (name.endsWith("/subscription-line")) return { subscriptionLine: () => null, subscriptionLineText: () => "", guardPlanView: (v: any) => v, planUnavailable: () => false, paymentNotice: () => null, stripeBlocked: (e: any) => e?.code === "STRIPE_EGRESS_DENIED" };
    if (name.endsWith("/TeamSeatsPanel")) return { default: () => null };
    if (name.endsWith("/plan-gate")) return { showAppSubscribeBox: () => false, planLabelView: () => ({ kind: "none" }) };
    if (name === "@ai-company-os/core") return { PLAN_LIMITS: { MANUAL_REVIEW: { maxRunsPerMonth: 1, maxCompanies: 1, channels: [], maxConnectedAutomations: 0 } }, PLAN_PRICING: {}, normalizePlanForEntitlement: () => "MANUAL_REVIEW" };
    throw new Error(`Unexpected Billing import: ${name}`);
  };
  const page = compile("app/billing/page.tsx", requireLocal, { window: { location: { set href(v: string) { h.hrefs.push(v); }, assign(v: string) { h.hrefs.push(v); } } } });
  function expand(node: any): any {
    if (Array.isArray(node)) return node.map(expand);
    if (!node || typeof node !== "object") return node;
    if (typeof node.type === "function") return expand(node.type(node.props));
    return { ...node, props: { ...node.props, children: expand(node.props.children) } };
  }
  h.render = () => { index = 0; h.tree = expand(page.default()); return h.tree; };
  h.mount = async () => { h.render(); while (queued.length) queued.shift()(); await settle(); h.render(); while (queued.length) queued.shift()(); await settle(); h.render(); };
  const walk = (node: any, pred: any): any => {
    if (Array.isArray(node)) { for (const c of node) { const f = walk(c, pred); if (f) return f; } return; }
    if (!node || typeof node !== "object") return;
    return pred(node) ? node : walk(node.props?.children, pred);
  };
  h.find = (pred: any) => { const n = walk(h.tree, pred); if (!n) throw new Error("control missing"); return n; };
  h.portalButton = () => h.find((n: any) => n.type === "button" && JSON.stringify(n.props.children).includes("mcceb0b8f209d"));
  h.text = () => JSON.stringify(h.tree);
  return h;
}

it.each([[{}], [{ url: "" }], [undefined], [{ url: "undefined" }], [{ url: "/settings/undefined" }], [{ url: "http://insecure.example/x" }], [{ url: "data:text/html,x" }]])(
  "BRA-326 billing: portal response %j does not navigate and shows the portal-unavailable error", async (response) => {
    const h = billingHarness(() => Promise.resolve(response)); await h.mount();
    await h.portalButton().props.onClick(); h.render();
    expect(h.hrefs).toEqual([]);
    expect(h.text()).toContain("app.billing.portalUnavailable");
  });
it("ONY-09 billing: says that the server's outbound rules blocked Stripe, and only then", async () => {
  const refused = billingHarness(() => Promise.resolve({}), () => Promise.reject(Object.assign(new Error("x"), { status: 503, code: "STRIPE_EGRESS_DENIED" })));
  await refused.mount();
  expect(refused.text()).toContain("app.billing.stripeBlocked");
  for (const read of [() => Promise.reject(new Error("offline")), () => Promise.resolve({ subscription: null })]) {
    const other = billingHarness(() => Promise.resolve({}), read); await other.mount();
    expect(other.text()).not.toContain("app.billing.stripeBlocked");
  }
});
it("BRA-326 billing: a valid https address navigates exactly once", async () => {
  const h = billingHarness(() => Promise.resolve({ url: PORTAL_OK })); await h.mount();
  await h.portalButton().props.onClick(); h.render();
  expect(h.hrefs).toEqual([PORTAL_OK]);
  expect(h.text()).not.toContain("app.billing.portalUnavailable");
});
it("BRA-326 billing: a thrown request shows an error and does not navigate", async () => {
  const h = billingHarness(() => Promise.reject(new Error("synthetic"))); await h.mount();
  await h.portalButton().props.onClick(); h.render();
  expect(h.hrefs).toEqual([]);
  expect(h.text()).toContain("app.billing.portalUnavailable");
});
it("BRA-326 billing: a timed-out request shows an error and does not navigate", async () => {
  const h = billingHarness(() => Promise.reject(Object.assign(new Error("t"), { name: "TimeoutError" }))); await h.mount();
  await h.portalButton().props.onClick(); h.render();
  expect(h.hrefs).toEqual([]);
  expect(h.text()).toContain('"children":"timeout"');
});
it("BRA-326 billing: double press sends one request; retry works after an error", async () => {
  const pending = deferred(); let next: () => Promise<any> = () => pending.promise;
  const h = billingHarness(() => next()); await h.mount();
  const first = h.portalButton().props.onClick(); h.render();
  expect(h.portalButton().props.disabled).toBe(true);
  const second = h.portalButton().props.onClick();
  pending.resolve({}); await first; await second; h.render();
  expect(h.calls.filter((c: any[]) => c[0] === "billingPortal")).toHaveLength(1);
  expect(h.portalButton().props.disabled).toBeFalsy();
  next = () => Promise.resolve({ url: PORTAL_OK });
  await h.portalButton().props.onClick();
  expect(h.hrefs).toEqual([PORTAL_OK]);
});
it("BRA-326 billing: the error is announced (role=alert)", async () => {
  const h = billingHarness(() => Promise.resolve({})); await h.mount();
  await h.portalButton().props.onClick(); h.render();
  expect(JSON.stringify(h.find((n: any) => n.props?.role === "alert").props.children)).toContain("app.billing.portalUnavailable");
});
