import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import vm from "node:vm";

const UI = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const req = createRequire(resolve(UI, "package.json"));
const ts = req("typescript");
const React = req("react");
const jsx = req("react/jsx-runtime");
const { createTranslator } = req("next-intl");
let parserRequire = req;
for (const name of ["next-intl", "use-intl", "intl-messageformat"]) parserRequire = createRequire(parserRequire.resolve(name));
const { parse } = await import(pathToFileURL(parserRequire.resolve("@formatjs/icu-messageformat-parser")).href);
const read = file => readFileSync(resolve(UI, file), "utf8");
const messages = code => JSON.parse(read(`messages/${code}.json`));
const compile = file => ts.transpileModule(read(file), {
  fileName: file,
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
}).outputText;
function load(file, boundaries = {}) {
  const exports = {};
  vm.runInNewContext(compile(file), { exports, Intl, Date, process: { env: {} },
    require: name => {
      if (name in boundaries) return boundaries[name];
      if (name === "react/jsx-runtime") return jsx;
      throw new Error(`Uncontrolled boundary: ${name} in ${file}`);
    }, ...boundaries.__globals,
  });
  return exports;
}
const locale = load("i18n/locales.ts");
const canonical = ["tr", "en", "es-419", "pt-BR", "de", "fr", "ja", "ar", "it", "ko", "id", "pl", "hi", "zh-Hans"];
const flatten = (value, prefix = "", result = {}) => {
  if (value && typeof value === "object") for (const [key, child] of Object.entries(value)) flatten(child, prefix ? `${prefix}.${key}` : key, result);
  else result[prefix] = value;
  return result;
};
function treeShape(value) {
  if (Array.isArray(value)) return value.map(treeShape);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, treeShape(child)]));
  return typeof value;
}
function duplicateJsonProperties(text) {
  const source = ts.parseJsonText("catalogue.json", text), duplicates = [];
  assert.equal(source.parseDiagnostics.length, 0, "JSON AST syntax");
  const visit = node => {
    if (ts.isObjectLiteralExpression(node)) {
      const seen = new Set();
      for (const property of node.properties) {
        const key = property.name?.text;
        if (seen.has(key)) duplicates.push(key);
        seen.add(key);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return duplicates;
}
function signature(text) {
  const args = new Set(), typedArguments = new Set(), tags = new Set();
  const visit = nodes => { for (const node of nodes) {
    if ([1, 2, 3, 4, 5, 6].includes(node.type)) { args.add(node.value); typedArguments.add(`${node.value}:${node.type === 6 ? "plural-number" : node.type}`); }
    if (node.type === 8) { tags.add(node.value); visit(node.children); }
    if (node.options) for (const option of Object.values(node.options)) visit(option.value);
  } };
  visit(parse(text));
  return { arguments: [...args].sort(), typedArguments: [...typedArguments].sort(), tags: [...tags].sort() };
}
test("the canonical contract exposes fourteen locales and only Arabic is RTL", () => {
  assert.deepEqual(Array.from(locale.locales), canonical);
  for (const code of canonical) assert.equal(locale.localeDirection(code), code === "ar" ? "rtl" : "ltr");
});
test("old Spanish cookies and regional tags resolve to supported canonical variants", () => {
  for (const [input, expected] of [["es", "es-419"], ["ES_419", "es-419"], ["es-MX", "es-419"], ["es-ES", "es-419"],
    ["pt", "pt-BR"], ["pt_br", "pt-BR"], ["pt-PT", "pt-BR"], ["en-GB", "en"], ["ja-JP", "ja"], ["ar-EG", "ar"]]) {
    assert.equal(locale.normalizeLocale(input), expected, input);
  }
  for (const invalid of [null, undefined, false, {}, "", " ", "../../en", "en;q=1", "en; Path=/", "xx", "*", "ja-", "x".repeat(100)]) assert.equal(locale.normalizeLocale(invalid), null);
});
test("negotiation respects quality, q=0, stable ties and saved preference", () => {
  assert.equal(locale.resolveLocale("es", "ja-JP, en;q=0.8"), "es-419");
  assert.equal(locale.resolveLocale("unknown", "fr;q=0.2, pt-BR;q=0.9, en;q=0.6"), "pt-BR");
  assert.equal(locale.resolveLocale(null, "ja;q=0, ar;q=0.7, en;q=0.5"), "ar");
  assert.equal(locale.resolveLocale(null, "de;q=0.8, fr;q=0.8"), "de");
  assert.equal(locale.resolveLocale(null, "zh-CN, ja;q=0.8"), "zh-Hans");
  assert.equal(locale.resolveLocale(null, "ar;q=invalid, pt;q=2, tr;q=0"), "en");
  assert.equal(locale.resolveLocale(null, null), "en");
});
test("canonical cookies retain preference scope and reject arbitrary strings", () => {
  assert.equal(locale.localeCookie("es", true), "NEXT_LOCALE=es-419; Path=/; Max-Age=31536000; SameSite=Lax; Secure");
  assert.equal(locale.localeCookie("pt_BR"), "NEXT_LOCALE=pt-BR; Path=/; Max-Age=31536000; SameSite=Lax");
  assert.equal(locale.localeCookie("en; domain=example.test"), null);
});
test("unknown numbers remain unknown; currency and caller-chosen time zone are preserved", () => {
  for (const value of [null, undefined, "", " ", false, {}, NaN, Infinity, "not-a-number"]) {
    assert.equal(locale.formatNumber(value, "tr"), "—"); assert.equal(locale.formatCurrency(value, "USD", "pt-BR"), "—");
  }
  assert.equal(locale.formatNumber(1234.5, "de"), new Intl.NumberFormat("de").format(1234.5));
  assert.equal(locale.formatCurrency("19", "USD", "pt-BR"), new Intl.NumberFormat("pt-BR", { style: "currency", currency: "USD" }).format(19));
  assert.equal(locale.formatCurrency(19, "../USD", "ja"), "—");
  assert.equal(locale.formatCurrency(0, "USD", "ja"), new Intl.NumberFormat("ja", { style: "currency", currency: "USD" }).format(0));
  const options = { timeZone: "UTC", dateStyle: "medium", timeStyle: "short" }, instant = "2026-10-19T23:40:00Z";
  for (const code of canonical) assert.equal(locale.formatDateTime(instant, code, options), new Intl.DateTimeFormat(code, options).format(new Date(instant)));
  assert.equal(locale.formatDateTime("invalid", "ja", options), "—"); assert.equal(locale.formatDateTime(null, "ar", options), "—");
});
const english = flatten(messages("en"));
for (const code of canonical) test(`${code}: complete catalogue, nonempty strings and ICU argument/tag parity`, () => {
  const translated = flatten(messages(code));
  assert.deepEqual(duplicateJsonProperties(read(`messages/${code}.json`)), []);
  assert.deepEqual(treeShape(messages(code)), treeShape(messages("en")), "objects and raw message arrays retain their shape");
  assert.deepEqual(Object.keys(translated).sort(), Object.keys(english).sort());
  for (const [key, text] of Object.entries(translated)) {
    assert.equal(typeof text, "string", `${code}:${key}`); assert.ok(text.trim(), `${code}:${key}:empty`);
    if (!key.startsWith("content.") && !key.startsWith("dataCopy.")) assert.deepEqual(signature(text), signature(english[key]), `${code}:${key}:typed ICU`);
  }
  for (const option of canonical) assert.ok(messages(code).language[option]);
});
test("legacy es remains compatible while es-419 uses Latin American cost terminology", () => {
  const legacy = flatten(messages("es")), latin = flatten(messages("es-419"));
  assert.deepEqual(Object.keys(legacy).sort(), Object.keys(latin).sort());
  assert.match(latin["features.items.governance.desc"], /costo/); assert.doesNotMatch(latin["features.items.governance.desc"], /\bcoste\b/);
});
test("actual next-intl handles plural branches and new transactional copy in all locales", () => {
  for (const code of canonical) {
    const t = createTranslator({ locale: code, messages: messages(code), onError: error => { throw error; } });
    for (const count of [0, 1, 2, 5, 21, 1.5]) {
      const result = t("app.dashboard.statusStreaming", { count }); assert.equal(typeof result, "string"); assert.ok(result.length > 0);
      assert.doesNotMatch(result, /\{count|\bplural\b|# /);
    }
    for (const key of ["app.exportBundle.plainConfigurationHelp", "static.contact.draftHelp", "auth.register.inferenceFunding"]) assert.notEqual(t(key), key);
    assert.ok(t("publicPreview.individualPeriod", { price: "USD 19" }).includes("USD 19"));
    // BRA-006: the single "subscribe in the app" box exists in every locale and carries the price.
    for (const key of ["appSubscribeTitle", "appSubscribeCta", "appSubscribeSignedIn"]) {
      const text = t(`publicPreview.${key}`); assert.ok(typeof text === "string" && text.trim().length > 0, `${code}: ${key}`);
    }
    assert.ok(t("publicPreview.appSubscribeBody", { price: "USD 19" }).includes("USD 19"), `${code}: appSubscribeBody price`);
    for (const key of ["teamPeriod", "unavailable", "unavailableLabel", "teamItems"]) assert.equal(messages(code).publicPreview[key], undefined, `${code}: retired ${key}`);
  }
});
test("actual request loads canonical messages for old cookies and header fallback", async () => {
  for (const [saved, header, expected] of [["es", "en", "es-419"], ["pt_br", "en", "pt-BR"], [null, "ja-JP", "ja"], ["bad", "ar", "ar"]]) {
    const module = load("i18n/request.ts", {
      "next-intl/server": { getRequestConfig: callback => callback },
      "next/headers": { cookies: async () => ({ get: () => saved ? { value: saved } : undefined }), headers: async () => ({ get: () => header }) },
      "./locales": locale, ...Object.fromEntries(canonical.map(code => [`../messages/${code}.json`, messages(code)])),
    });
    const result = await module.default(); assert.equal(result.locale, expected); assert.equal(result.messages.language.label, messages(expected).language.label);
  }
});
function elements(node) {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!React.isValidElement(node)) return [];
  return [node, ...elements(node.props.children)];
}
test("actual selector writes canonical cookie and refreshes without a full navigation", () => {
  const document = { cookie: "", documentElement: {} }, calls = [], window = { location: { protocol: "https:" } };
  const module = load("components/LanguageSwitcher.tsx", {
    react: { useTransition: () => [false, callback => callback()], useState: value => [value, () => {}], useId: () => "fixture-locale-error", useEffect: callback => callback() },
    "next/navigation": { useRouter: () => ({ refresh: () => calls.push("refresh") }) },
    "next-intl": { useLocale: () => "es", useTranslations: () => key => messages("es-419").language[key] },
    "../i18n/locales": locale, __globals: { document, window },
  });
  const select = elements(module.default()).find(node => node.type === "select"); assert.equal(select.props.value, "es-419");
  assert.equal(select.props["aria-label"], messages("es-419").language.label);
  assert.equal(select.props.style.outline, undefined, "the native keyboard focus outline is preserved");
  assert.equal(select.props.style.maxWidth, "min(100%, 14rem)");
  assert.deepEqual(elements(select).filter(node => node.type === "option").map(node => node.props.value), canonical);
  select.props.onChange({ target: { value: "pt-BR" } }); assert.match(document.cookie, /^NEXT_LOCALE=pt-BR;/); assert.match(document.cookie, /; Secure$/);
  assert.deepEqual(calls, ["refresh"]); select.props.onChange({ target: { value: "invalid" } }); assert.deepEqual(calls, ["refresh"]);
});
test("actual root layout keeps Arabic direction and supplies contact namespaces", async () => {
  const Provider = props => props.children;
  const module = load("app/layout.tsx", {
    "next/headers": { headers: async () => ({ get: key => key === "x-braavolabs-pathname" ? "/contact" : key === "x-braavolabs-surface" ? "public" : null }) },
    "next-intl": { NextIntlClientProvider: Provider }, "next-intl/server": { getLocale: async () => "ar", getMessages: async () => messages("ar"), getTranslations: async namespace => createTranslator({ locale: "ar", messages: messages("ar"), namespace }) },
    "./AuthLayout": { default: () => { throw new Error("Unexpected private route"); } },
    "../components/CookieConsent": { default: () => null },
    "../components/OptionalAnalytics": { default: () => null },
    "../components/LanguageSwitcher": { default: () => null },
    "../components/ThemeProvider": { default: () => null }, "../components/ThemeSelector": { default: () => null },
    "../lib/theme-preference": { THEME_INIT_SCRIPT: "fixture" }, "../components/SkipLink": { default: () => null }, "../lib/contact": load("lib/contact.ts"), "../lib/ux-inbox/flag": load("lib/ux-inbox/flag.ts"), "@fontsource-variable/inter/index.css": {}, "@fontsource-variable/space-grotesk/index.css": {}, "@fontsource-variable/material-symbols-outlined/fill.css": {}, "../lib/public-message-manifest.generated": load("lib/public-message-manifest.generated.ts"),
    "../components/Toast": { ToastProvider: props => props.children }, "../lib/surface-domain": { ...load("lib/surface-domain.ts"), surfaceForHost: () => "public" }, "./globals.css": {},
  });
  const tree = await module.default({ children: React.createElement("main", {}, "fixture") }); assert.equal(tree.props.lang, "ar"); assert.equal(tree.props.dir, "rtl");
  const payload = elements(tree).find(node => node.type === Provider).props.messages;
  for (const key of ["static.contact.topic", "static.contact.draftHelp", "static.changelog.title", "nav.features", "nav.pricing", "nav.signIn", "nav.dashboard", "auth.fields.fullName", "auth.fields.fullNamePlaceholder", "auth.fields.email", "auth.fields.emailPlaceholder", "footer.privacy", "footer.terms"]) assert.equal(typeof flatten(payload)[key], "string", key);
  assert.equal(payload.app, undefined, "public payload excludes private app namespaces");
});
test("public locale controls receive their catalogue on each public route without private namespaces", async () => {
  const Provider = props => props.children;
  for (const code of canonical) for (const pathname of ["/", "/pricing", "/contact", "/privacy"]) {
    const module = load("app/layout.tsx", {
      "next/headers": { headers: async () => ({ get: key => key === "x-braavolabs-pathname" ? pathname : key === "x-braavolabs-surface" ? "public" : null }) },
      "next-intl": { NextIntlClientProvider: Provider },
      "next-intl/server": { getLocale: async () => code, getMessages: async () => messages(code), getTranslations: async namespace => createTranslator({ locale: code, messages: messages(code), namespace }) },
      "./AuthLayout": { default: () => { throw new Error("Unexpected private route"); } },
      "../components/CookieConsent": { default: () => null },
    "../components/OptionalAnalytics": { default: () => null },
    "../components/LanguageSwitcher": { default: () => null },
    "../components/ThemeProvider": { default: () => null }, "../components/ThemeSelector": { default: () => null },
    "../lib/theme-preference": { THEME_INIT_SCRIPT: "fixture" }, "../components/SkipLink": { default: () => null }, "../lib/contact": load("lib/contact.ts"), "../lib/ux-inbox/flag": load("lib/ux-inbox/flag.ts"), "@fontsource-variable/inter/index.css": {}, "@fontsource-variable/space-grotesk/index.css": {}, "@fontsource-variable/material-symbols-outlined/fill.css": {}, "../lib/public-message-manifest.generated": load("lib/public-message-manifest.generated.ts"),
      "../components/Toast": { ToastProvider: props => props.children }, "../lib/surface-domain": { ...load("lib/surface-domain.ts"), surfaceForHost: () => "public" }, "./globals.css": {},
    });
    const tree = await module.default({ children: React.createElement("main", {}, "fixture") });
    assert.equal(tree.props.lang, code); assert.equal(tree.props.dir, locale.localeDirection(code));
    const payload = elements(tree).find(node => node.type === Provider).props.messages;
    const t = createTranslator({ locale: code, messages: payload, namespace: "language", onError: error => { throw error; } });
    for (const option of canonical) assert.equal(typeof t(option), "string", `${code}:${pathname}:${option}`);
    assert.equal(payload.app, undefined); assert.equal(payload.publicPreview, undefined, "server-rendered public copy does not inflate the client payload");
  }
});

test("new locale aliases preserve script distinctions and explicit preferences", () => {
  for (const [saved, expected] of [["it-IT", "it"], ["ko-KR", "ko"], ["id-ID", "id"], ["pl-PL", "pl"], ["hi-IN", "hi"], ["zh", "zh-Hans"], ["zh-CN", "zh-Hans"], ["zh-SG", "zh-Hans"], ["zh-Hans-TW", "zh-Hans"]]) assert.equal(locale.normalizeLocale(saved), expected);
  for (const unsupported of ["zh-Hant", "zh-TW", "zh-HK", "zh-MO", "zh-Hant-CN", "hi-Latn", "en-Arab", "ar-Latn"]) assert.equal(locale.normalizeLocale(unsupported), null, unsupported);
  assert.equal(locale.resolveLocale("hi", "en-US"), "hi");
  assert.equal(locale.resolveLocale(null, "zh-Hant, ko-KR;q=0.8"), "ko");
  for (const code of canonical) assert.equal(locale.readLocaleCookie(`other=fixture; NEXT_LOCALE=${code}`), code);
  for (const value of [null, "", "NEXT_LOCALE=%zz", "NEXT_LOCALE=zh-Hant", "NEXT_LOCALE=ja%0D%0AInjected=x"]) assert.equal(locale.readLocaleCookie(value), null);
});

// BRA-267: dead catalogue ids. The Team plan is no longer sold on the web, yet its copy ("Team collaboration",
// "Active-seat billing", "20 workspaces", the per-seat price suffixes) lived on in all 15 catalogues and, through
// the bare `runtime` namespace, in the browser payload of public pages such as /pricing.
const REMOVED_TEAM_PLAN_IDS = ["m10a01ee78fc0", "m6c35c098be76", "ma8499c1fc913", "m5ad4deeaabd5", "m3fcd392b558f"];
// Debt ratchet: hash ids that were already unreferenced when BRA-267 landed (old plan cards, cost-stop strings).
// The list may only shrink: a new dead id fails the second test, a cleaned-up one must leave this list.
const KNOWN_DEAD_ID_DEBT = [
  "m03899b81220f", "mc46ba3b782c7", "md8ec6425984e", "m6a7a58f3cdb0", "m3c85b69d5453", "m2fb2177fcf22", "m0a048a01849e",
  "m865128d3e4d4", "m81a36cd86bb2", "m70488646d660", "mc6572473d51f", "m18629becb717", "m9d2f4b435f53", "m55b34f1cdcf3",
  "m245c12189d91", "m671caa428e4c", "m9d5e808eecb2", "m26f640894104", "m5e369d5a7fd5", "mdd0763b9fc75", "m8502572a269d",
  "m8779b63b388b", "m739f35478664", "m4d03ba19634f", "m7ab3157462b0", "ma865952c238b",
];
// BRA-287: growth gate. The ratchet above only catches NEW dead ids; it did not stop someone from silently appending a new
// dead id to KNOWN_DEAD_ID_DEBT (the list is data in this file). The ceiling is the debt size as of BRA-287 and is pinned
// EXACTLY: removing an entry forces lowering the ceiling in the same change, adding one needs raising it (a visible,
// reviewable edit that the comment forbids). Never raise it: delete the dead catalogue id instead (see the test below).
const KNOWN_DEAD_ID_DEBT_CEILING = 26;
// Frozen copy of the debt as of BRA-287 (26 ids). NEVER edit this list: it is the identity freeze that
// KNOWN_DEAD_ID_DEBT is checked against (a subset is fine; anything outside it is red).
const KNOWN_DEAD_ID_DEBT_ORIGIN = [
  "m03899b81220f", "mc46ba3b782c7", "md8ec6425984e", "m6a7a58f3cdb0", "m3c85b69d5453", "m2fb2177fcf22", "m0a048a01849e",
  "m865128d3e4d4", "m81a36cd86bb2", "m70488646d660", "mc6572473d51f", "m18629becb717", "m9d2f4b435f53", "m55b34f1cdcf3",
  "m245c12189d91", "m671caa428e4c", "m9d5e808eecb2", "m26f640894104", "m5e369d5a7fd5", "mdd0763b9fc75", "m8502572a269d",
  "m8779b63b388b", "m739f35478664", "m4d03ba19634f", "m7ab3157462b0", "ma865952c238b",
];
const entriesOutsideOrigin = (list, origin) => list.filter(id => !origin.includes(id));
// BRA-287 r2 (second verification): a count ceiling alone is blind to a SWAP (clean one old debt id, append a new dead id:
// same size, gate stays green). The list is therefore also frozen by identity: every entry must be one of the ids that were
// already dead when this gate landed. Shrinking is free; a new entry (even replacing a removed one) is red.
test("BRA-287: the gate sees a swap (one old id removed, a new dead id added)", () => {
  const origin = ["m000000000001", "m000000000002", "m000000000003"];
  assert.deepEqual(entriesOutsideOrigin(origin, origin), []);
  assert.deepEqual(entriesOutsideOrigin(origin.slice(1), origin), [], "shrinking is allowed");
  const swapped = [...origin.slice(1), "m00000000000f"]; // same length as origin minus one + one new = a swap
  assert.equal(swapped.length, origin.length);
  assert.deepEqual(entriesOutsideOrigin(swapped, origin), ["m00000000000f"], "a swap must be reported as a new entry");
});
test("BRA-287: the dead-id debt list holds only ids that were already dead when the gate landed (identity freeze)", () => {
  const outside = entriesOutsideOrigin(KNOWN_DEAD_ID_DEBT, KNOWN_DEAD_ID_DEBT_ORIGIN);
  assert.deepEqual(outside, [], `new entries in KNOWN_DEAD_ID_DEBT: ${outside.join(", ")}. Delete the dead catalogue id instead of adding it to the debt; never edit KNOWN_DEAD_ID_DEBT_ORIGIN`);
});
test("BRA-287: the dead-id debt list can only shrink (growth gate)", () => {
  assert.equal(new Set(KNOWN_DEAD_ID_DEBT).size, KNOWN_DEAD_ID_DEBT.length, "KNOWN_DEAD_ID_DEBT has duplicate entries");
  assert.ok(KNOWN_DEAD_ID_DEBT.length <= KNOWN_DEAD_ID_DEBT_CEILING, `KNOWN_DEAD_ID_DEBT grew to ${KNOWN_DEAD_ID_DEBT.length} (ceiling ${KNOWN_DEAD_ID_DEBT_CEILING}): delete the dead catalogue id instead of adding it to the debt`);
  assert.equal(KNOWN_DEAD_ID_DEBT.length, KNOWN_DEAD_ID_DEBT_CEILING, "the debt shrank: lower KNOWN_DEAD_ID_DEBT_CEILING to the new size in the same change");
  assert.ok(KNOWN_DEAD_ID_DEBT.every(id => /^m[0-9a-f]{12}$/.test(id)), "debt entries must be catalogue hash ids");
});
const hashIds = catalogue => Object.keys(flatten(catalogue)).map(path => path.split(".").pop()).filter(id => /^m[0-9a-f]{12}$/.test(id));
const catalogueFiles = () => readdirSync(resolve(UI, "messages")).filter(name => name.endsWith(".json"));
function uiSourceText() {
  const skip = new Set(["node_modules", ".next", "messages", ".turbo", "dist"]);
  let text = "";
  (function walk(dir) {
    for (const entry of readdirSync(dir)) {
      if (skip.has(entry)) continue;
      const path = resolve(dir, entry);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(tsx?|jsx?|mjs)$/.test(entry) && entry !== "locales.test.mjs" && !entry.startsWith("public-message-manifest.generated")) text += `${readFileSync(path, "utf8")}\n`;
    }
  })(UI);
  return text;
}
test("BRA-267: removed Team-plan ids are gone from every catalogue and never referenced again", () => {
  const files = catalogueFiles();
  assert.ok(files.length >= canonical.length, "all catalogue files are scanned");
  for (const file of files) {
    const present = new Set(hashIds(JSON.parse(read(`messages/${file}`))));
    for (const id of REMOVED_TEAM_PLAN_IDS) assert.equal(present.has(id), false, `${file}: dead Team-plan id ${id} is back`);
  }
  const source = uiSourceText();
  for (const id of REMOVED_TEAM_PLAN_IDS) assert.equal(source.includes(id), false, `source references removed Team-plan id ${id}`);
});
test("BRA-267: every hash id in the catalogues is referenced in source (debt list may only shrink)", () => {
  const source = uiSourceText();
  const debt = new Set(KNOWN_DEAD_ID_DEBT);
  const referenced = new Map();
  const isReferenced = id => referenced.get(id) ?? (referenced.set(id, source.includes(id)), referenced.get(id));
  for (const file of catalogueFiles()) {
    const unreferenced = [...new Set(hashIds(JSON.parse(read(`messages/${file}`))))].filter(id => !isReferenced(id));
    assert.deepEqual(unreferenced.filter(id => !debt.has(id)), [], `${file}: new dead catalogue ids (delete them, or use them)`);
  }
  const live = new Set(hashIds(messages("en")));
  for (const id of KNOWN_DEAD_ID_DEBT) {
    assert.equal(live.has(id) && !source.includes(id), true, `${id} is no longer dead or no longer present: remove it from KNOWN_DEAD_ID_DEBT`);
  }
});
