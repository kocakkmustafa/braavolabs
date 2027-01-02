/**
 * MAL-02 tests: runs the actual page, hook, dialog, plan flow and api source with a small controlled renderer (hooks, refs, focus,
 * clock and timers). Only fetch, the router and unrelated page parts are fakes. It is not a browser: layout, colours, the
 * native modal behaviour and real focus order are not proved here.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import * as core from "@ai-company-os/core";
import { createTranslator } from "next-intl";
import ts from "typescript";
import { vi } from "vitest";
import * as transport from "../api";
import * as auth from "../store";

const UI = resolve(__dirname, "../..");
export const messagesOf = (locale: string) => JSON.parse(readFileSync(resolve(UI, `messages/${locale}.json`), "utf8"));

/** Parts of the pages that have nothing to do with starting a run. */
const STUBS =
  /\/(ComparePanel|CompanySummaryCard|PilotEntryCard|DraftPreview|ComputerScopeCard|PipelineCanvas|BrandMotion|RunStepHeatmap|JobModes)$/;

const NOW = Date.parse("2026-12-23T12:00:00.000Z");
export const PIPELINE = "pipe-1";
export const PLAN_HASH = `v1:${"b".repeat(64)}`;

/** A quote as the server sends it, valid for five minutes of the harness clock. */
export function quoteOf(status: "verified" | "unverified" | "unbounded" = "verified", extra: Record<string, unknown> = {}) {
  const budget = status === "verified" ? "1234.500000" : status === "unverified" ? "3.000000" : null;
  return {
    version: "run-cost-quote.v1",
    pipelineId: PIPELINE,
    status,
    upperBoundUsd: status === "verified" ? budget : null,
    taskBudgetUsd: budget,
    enforcedBy: status === "verified" ? "provider-spend-cap" : null,
    unverifiedReasons: status === "unverified" ? ["spend-cap-off", "provider-new-kind"] : [],
    quoteId: createHash("sha256").update(randomUUID()).digest("hex"),
    validUntil: new Date(NOW + 300_000).toISOString(),
    ...extra,
  };
}
export const refusal = (quote: unknown, code = "cost-consent-required") => ({
  status: 409,
  body: { error: "Cost consent needed", code, details: { quote } },
});

type Call = { method: string; path: string; body: any };
type Reply = { status?: number; body?: unknown } | (() => Promise<{ status?: number; body?: unknown }>);
type Instance = { states: any[]; refs: any[]; memos: any[]; effects: any[]; el?: any };
export interface Host {
  type: string;
  props: any;
  children: any[];
  el: any;
}

export const isStart = (call: Call) => call.method === "POST" && /\/run$|\/jobs\/start$/.test(call.path);

export function mountScreen(
  file: string,
  {
    params = {},
    locale = "en",
    get = () => ({}),
    props = {},
    search = "",
  }: { params?: Record<string, string>; locale?: string; get?: (call: Call) => unknown; props?: any; search?: string } = {},
) {
  const clock = { now: NOW };
  const messages = messagesOf(locale);
  const h = {
    clock,
    params,
    /** The query of the address; a router call to another query changes it, as the browser does. */
    search,
    calls: [] as Call[],
    replies: [] as Reply[],
    pushed: [] as string[],
    tree: [] as any[],
    starts: () => h.calls.filter(isStart),
  };

  // ── Hooks ──
  const instances = new Map<string, Instance>();
  let seen = new Set<string>();
  let current: Instance;
  let cursor = { state: 0, ref: 0, memo: 0, effect: 0 };
  let dirty = false;
  let pending: (() => void)[] = [];
  const same = (a: any[] | undefined, b: any[] | undefined) => !!a && !!b && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));
  const hooks = {
    useState(initial: any) {
      const row = current;
      const i = cursor.state++;
      if (!(i in row.states)) row.states[i] = typeof initial === "function" ? initial() : initial;
      const set = (next: any) => {
        const value = typeof next === "function" ? next(row.states[i]) : next;
        if (!Object.is(value, row.states[i])) dirty = true;
        row.states[i] = value;
      };
      return [row.states[i], set];
    },
    useRef(initial: any) {
      const i = cursor.ref++;
      current.refs[i] ??= { current: initial };
      return current.refs[i];
    },
    useMemo(make: () => any, deps: any[]) {
      const i = cursor.memo++;
      if (!same(current.memos[i]?.deps, deps)) current.memos[i] = { deps, value: make() };
      return current.memos[i].value;
    },
    useCallback: (fn: any, deps: any[]) => hooks.useMemo(() => fn, deps),
    useId: () => hooks.useMemo(() => `id-${instances.size}`, []),
    useEffect(run: () => any, deps?: any[]) {
      const row = current;
      const i = cursor.effect++;
      if (same(row.effects[i]?.deps, deps)) return;
      pending.push(() => {
        row.effects[i]?.cleanup?.();
        row.effects[i] = { deps, cleanup: run() };
      });
    },
    forwardRef: (render: any) => (p: any) => render(p, null),
    Suspense: ({ children }: any) => children,
  };

  // ── A document with focus and native dialogs ──
  const body = { isConnected: true };
  const document = {
    body,
    activeElement: body as any,
    visibilityState: "visible",
    querySelector: () => all((n) => n.type === "dialog" && n.el.open)[0]?.el ?? null,
  };
  const makeElement = () => {
    const el: any = { isConnected: true, open: false, node: null };
    el.focus = () => {
      if (!el.node.props.disabled) document.activeElement = el;
    };
    el.showModal = () => {
      el.open = true;
    };
    el.scrollIntoView = () => {};
    el.close = () => {
      el.open = false;
    };
    el.querySelectorAll = () =>
      all((n) => (n.type === "button" || n.type === "input") && !n.props.disabled, el.node.children).map((n) => n.el);
    return el;
  };

  // ── Timers and clock ──
  let timers: { id: number; at: number; run: () => void }[] = [];
  let timerId = 0;
  const setTimer = (run: () => void, ms = 0) => {
    timers.push({ id: ++timerId, at: clock.now + ms, run });
    return timerId;
  };
  const clearTimer = (id: number) => {
    timers = timers.filter((x) => x.id !== id);
  };
  class FakeDate extends Date {
    constructor(...args: any[]) {
      super(...((args.length ? args : [clock.now]) as [number]));
    }
    static now() {
      return clock.now;
    }
  }

  // ── Modules ──
  const translate = new Map<string, any>();
  const translatorFor = (namespace?: string) => {
    const key = namespace ?? "";
    if (!translate.has(key)) {
      const onError = (error: Error) => {
        throw error;
      };
      translate.set(key, createTranslator({ locale, messages, namespace, onError } as any));
    }
    return translate.get(key);
  };
  const go = (to: string) => {
    h.pushed.push(to);
    h.search = to.split("?")[1] ?? "";
    dirty = true;
  };
  const router = { push: go, replace: go };
  const jsx = (type: any, p: any, key?: any) => ({ jsx: true, type, props: p ?? {}, key });
  const store = Object.assign((select: any) => select(auth.useAppStore.getState()), { getState: auth.useAppStore.getState });
  const cache = new Map<string, any>();
  function load(path: string): any {
    if (cache.has(path)) return cache.get(path).exports;
    const mod = { exports: {} as any };
    cache.set(path, mod);
    const code = ts.transpileModule(readFileSync(path, "utf8"), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
      },
    }).outputText;
    const local = (name: string): any => {
      if (name === "react") return hooks;
      if (name === "react/jsx-runtime") return { jsx, jsxs: jsx, Fragment: "Fragment" };
      if (name === "next-intl") return { useLocale: () => locale, useTranslations: translatorFor };
      if (name === "@ai-company-os/core") return core;
      if (name === "next/link") return { __esModule: true, default: "a" };
      if (name === "next/dynamic") return { __esModule: true, default: () => () => null };
      if (name === "next/navigation") return { useParams: () => h.params, useSearchParams: () => new URLSearchParams(h.search), useRouter: () => router };
      // A stream hands back its own end: a page calls it when it leaves a state.
      if (name.endsWith("/runStream")) return { __esModule: true, streamRun: () => () => {} };
      if (STUBS.test(name)) return new Proxy({ __esModule: true }, { get: (o: any, k) => (k in o ? o[k] : () => null) });
      if (name === "@/lib/model-lists") return load(resolve(UI, "lib/model-lists.ts"));
      if (name.endsWith("/Toast")) return { useToast: () => ({ toast() {} }) };
      if (name.endsWith("/lib/api") || (name === "./api" && dirname(path) === resolve(UI, "lib"))) return transport;
      if (name.endsWith("/lib/store")) return { ...auth, useAppStore: store };
      if (name.endsWith("/useAuthGuard")) return { useAuthGuard: () => ({ token: auth.useAppStore.getState().token, hydrated: true }) };
      if (name.endsWith(".json")) return JSON.parse(readFileSync(resolve(dirname(path), name), "utf8"));
      const found = [".ts", ".tsx"].map((ext) => resolve(dirname(path), name + ext)).find((p) => existsSync(p));
      if (!name.startsWith(".") || !found) throw new Error(`Uncontrolled import ${name} in ${path}`);
      return load(found);
    };
    const names = ["require", "module", "exports", "document", "Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"];
    new Function(...names, code)(
      local,
      mod,
      mod.exports,
      document,
      FakeDate,
      setTimer,
      clearTimer,
      () => 0,
      () => {},
    );
    return mod.exports;
  }

  // ── Rendering ──
  const instance = (path: string): Instance => {
    seen.add(path);
    let row = instances.get(path);
    if (!row) {
      row = { states: [], refs: [], memos: [], effects: [] };
      instances.set(path, row);
    }
    return row;
  };
  function expand(node: any, path: string): any[] {
    if (node === null || node === undefined || typeof node === "boolean") return [];
    if (Array.isArray(node)) return node.flatMap((child, i) => expand(child, `${path}/${child?.key ?? i}`));
    if (!node.jsx) return [String(node)];
    const at = `${path}:${typeof node.type === "function" ? node.type.name : node.type}#${node.key ?? ""}`;
    if (node.type === "Fragment") return expand(node.props.children, at);
    const row = instance(at);
    if (typeof node.type === "function") {
      const outer = { current, cursor };
      current = row;
      cursor = { state: 0, ref: 0, memo: 0, effect: 0 };
      const output = node.type(node.props);
      current = outer.current;
      cursor = outer.cursor;
      return expand(output, at);
    }
    row.el ??= makeElement();
    const host: Host = { type: node.type, props: node.props, children: expand(node.props.children, at), el: row.el };
    row.el.node = host;
    const { ref } = node.props;
    if (typeof ref === "function") ref(row.el);
    else if (ref) ref.current = row.el;
    return [host];
  }
  const Screen = load(resolve(UI, file)).default;
  function render() {
    dirty = false;
    seen = new Set();
    h.tree = expand(jsx(Screen, props), "root");
    for (const [path, row] of [...instances]) {
      if (seen.has(path)) continue;
      instances.delete(path);
      for (const effect of row.effects) effect?.cleanup?.();
      if (row.el) row.el.isConnected = false;
      if (document.activeElement === row.el) document.activeElement = body;
    }
    const effects = pending;
    pending = [];
    for (const run of effects) run();
  }
  async function settle() {
    for (let i = 0; i < 6; i++) {
      await new Promise((done) => setImmediate(done));
      for (let n = 0; dirty && n < 20; n++) render();
    }
  }
  function all(test: (n: Host) => boolean, nodes: any[] = h.tree): Host[] {
    return nodes.flatMap((n) => (typeof n === "string" ? [] : [...(test(n) ? [n] : []), ...all(test, n.children)]));
  }
  const text = (nodes: any[] = h.tree): string => nodes.map((n) => (typeof n === "string" ? n : text(n.children))).join(" ");
  const dialog = () => all((n) => n.type === "dialog" && n.el.open)[0];
  const button = (label: string, nodes?: any[]) => {
    const found = all((n) => n.type === "button" && text(n.children).includes(label), nodes);
    if (!found.length) throw new Error(`No button "${label}" in: ${text(nodes)}`);
    return found[0];
  };
  const event = (node: Host, extra = {}) => ({
    target: node.el,
    currentTarget: node.el,
    nativeEvent: {},
    preventDefault() {},
    stopPropagation() {},
    ...extra,
  });

  vi.stubGlobal("fetch", async (url: string, init: any) => {
    const call = {
      method: init.method ?? "GET",
      path: url.replace(transport.API_BASE, "").replace(/\?once=[0-9a-f-]{36}$/, ""), // the id of one press: paid-once.test.ts
      body: init.body ? JSON.parse(init.body) : undefined,
    };
    h.calls.push(call);
    let reply: any = isStart(call) ? h.replies.shift() : { body: await get(call) };
    if (typeof reply === "function") reply = await reply();
    if (!reply) throw new Error(`No reply for ${call.path}`);
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200 });
  });
  auth.useAppStore.getState().setAuth(randomUUID(), "tenant-a", randomUUID());

  return Object.assign(h, {
    document,
    settle,
    all,
    text: () => text(),
    textOf: (node: Host) => text(node.children),
    dialog,
    dialogText: () => {
      const node = dialog();
      return node ? text(node.children).replace(/\s+/g, " ") : null;
    },
    button,
    load: (path: string) => load(resolve(UI, path)),
    mount: async () => {
      render();
      await settle();
    },
    rerender: async () => {
      render();
      await settle();
    },
    /** Presses an enabled button the way a person does: it gets the focus first. */
    press: async (label: string, times = 1) => {
      const node = button(label, dialog() ? [dialog()] : undefined);
      if (node.props.disabled) throw new Error(`Button "${label}" is disabled`);
      node.el.focus();
      for (let i = 0; i < times; i++) node.props.onClick(event(node));
      dirty = true;
      await settle();
    },
    fire: async (node: Host, handler: string, extra = {}) => {
      node.props[handler](event(node, extra));
      dirty = true;
      await settle();
    },
    tick: async (ms = 0) => {
      const end = clock.now + ms;
      for (;;) {
        const next = timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        clearTimer(next.id);
        clock.now = Math.max(clock.now, next.at);
        next.run();
        await settle();
      }
      clock.now = end;
    },
    /** The person's clock moves on while no timer runs (a sleeping computer). */
    sleep: (ms: number) => {
      clock.now += ms;
    },
    unmount: async () => {
      for (const row of instances.values()) for (const effect of row.effects) effect?.cleanup?.();
      await new Promise((done) => setImmediate(done));
    },
  });
}
