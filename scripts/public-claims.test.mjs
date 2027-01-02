import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOCALES = ["ar", "de", "en", "es", "fr", "tr"];

const ALLOWED_PUBLIC_SOURCE_PATHS = [
  "packages/ui/app/layout.tsx",
  "packages/ui/app/page.tsx",
  "packages/ui/app/pricing/page.tsx",
  "packages/ui/app/features/page.tsx",
  "packages/ui/app/docs/content.ts",
  "packages/ui/app/security/page.tsx",
];

// Keep this corpus broader than the write scope. A test that only inspects files
// the task may edit could claim GREEN while another reachable public route still
// publishes retired pricing, auth links, or unsupported delivery promises.
const PUBLIC_CORPUS_PATHS = [
  ...ALLOWED_PUBLIC_SOURCE_PATHS,
  "packages/ui/app/login/page.tsx",
  "packages/ui/app/login/layout.tsx",
  "packages/ui/app/about/page.tsx",
  "packages/ui/app/blog/[slug]/page.tsx",
  "packages/ui/app/blog/page.tsx",
  "packages/ui/app/blog/posts.ts",
  "packages/ui/app/changelog/page.tsx",
  "packages/ui/app/compare/page.tsx",
  "packages/ui/app/contact/page.tsx",
  "packages/ui/app/cookies/page.tsx",
  "packages/ui/app/cost-calculator/page.tsx",
  "packages/ui/app/docs/[slug]/page.tsx",
  "packages/ui/app/docs/page.tsx",
  "packages/ui/app/gdpr/page.tsx",
  "packages/ui/app/kvkk/page.tsx",
  "packages/ui/app/legal/account-deletion/page.tsx",
  "packages/ui/app/privacy/page.tsx",
  "packages/ui/app/status/page.tsx",
  "packages/ui/app/support/page.tsx",
  "packages/ui/app/terms/page.tsx",
  "packages/ui/messages/ar.json",
  "packages/ui/messages/de.json",
  "packages/ui/messages/en.json",
  "packages/ui/messages/es.json",
  "packages/ui/messages/fr.json",
  "packages/ui/messages/tr.json",
];

// Next.js merges route layouts after the root metadata function. Keep this
// corpus separate from visible copy so a nested apex canonical cannot silently
// override an otherwise-correct www root contract.
const PUBLIC_METADATA_LAYOUT_PATHS = [
  "packages/ui/app/about/layout.tsx",
  "packages/ui/app/blog/layout.tsx",
  "packages/ui/app/changelog/layout.tsx",
  "packages/ui/app/contact/layout.tsx",
  "packages/ui/app/cookies/layout.tsx",
  "packages/ui/app/cost-calculator/layout.tsx",
  "packages/ui/app/features/layout.tsx",
  "packages/ui/app/gdpr/layout.tsx",
  "packages/ui/app/kvkk/layout.tsx",
  "packages/ui/app/legal/account-deletion/layout.tsx",
  "packages/ui/app/pricing/layout.tsx",
  "packages/ui/app/privacy/layout.tsx",
  "packages/ui/app/status/layout.tsx",
  "packages/ui/app/terms/layout.tsx",
];

const APPROVED_TRUTH = [
  "Subscribe in the app",
  "Braavolabs subscriptions are sold only in the iOS app, through the App Store. Individual — $19.99/month (US price",
  "Inference is not included",
  "Private Mode — preview",
  "Cloud Agent Mode — in development",
  "Holding — premium/private preview",
  "Signed evidence — in development",
  "cross-vendor AI workbench and control plane",
];

const FORBIDDEN_PUBLIC_CLAIMS = [
  ["retired Free plan", /\bFree (?:plan|tier|forever)\b|\bfree tier\b/gi],
  ["retired Creator plan", /\bCreator\b/g],
  ["retired Pro plan", /\bPro\b/g],
  ["retired Business plan", /\bBusiness (?:plan|tier)\b|\bChoose Business\b/g],
  ["retired Enterprise plan", /\bEnterprise\b/g],
  ["retired free CTA", /\b(?:Start|Try)(?: Braavolabs)? free\b/gi],
  ["retired no-card CTA", /\bno (?:credit )?card(?: needed|required)?\b/gi],
  ["trial claim", /\btrial\b/gi],
  ["platform-funded inference", /\bplatform-owned Groq(?: pool)?\b/gi],
  ["retired four-tier catalog", /\bflat tiers?\s*[—-]\s*free\b/gi],
  ["unsupported saving", /\b38\s*%/g],
  ["fully replayable", /\bfully replayable\b/gi],
  ["fully offline", /\bfully offline\b/gi],
  ["on-device model", /\bon-device\b/gi],
  ["air-gapped", /\bair[ -]?gapped\b/gi],
  ["unverified provider count", /\b(?:12|14|twelve|fourteen)\s+providers?\b/gi],
  ["retired per-user price", /\$39\/user\/month\b/gi],
  ["unsupported end-to-end encryption guarantee", /\bend[ -]to[ -]end encrypt(?:ed|ion)\b/gi],
  ["unsupported cloud plaintext guarantee", /\b(?:Braavolabs )?cloud cannot read (?:the )?plaintext\b/gi],
  ["unsupported cloud-blindness guarantee", /\bcloud[ -]blind(?:ness)?\b/gi],
];

const UNSUPPORTED_METADATA_SOURCE_PATTERNS = new Map([
  [
    "packages/ui/app/cost-calculator/layout.tsx",
    [
      /\bper-task (?:automation|metering)\b/i,
      /\bcompetitor(?: figures?)?\b/i,
      /\b(?:run volume|slide your)\b/i,
      /\bcost difference\b/i,
    ],
  ],
  [
    "packages/ui/app/status/layout.tsx",
    [
      /\bpipeline worker\b/i,
      /\bwebhook delivery\b/i,
      /\bauthentication\b/i,
      /\bbilling\b/i,
      /\bincident (?:history|timeline)\b/i,
    ],
  ],
]);

// The structured-data sentence takes its price from the plan catalog (renderedEnglishPricing
// pins that figure); a figure typed into the page fails here.
function assertStructuredDataPrice(layout) {
  assert.ok(
    layout.includes("`Subscriptions are sold in the iOS app through the App Store. Individual $${PLAN_PRICING.INDIVIDUAL.monthlyUsd}/month (US). Inference is not included.`"),
    "layout: the structured-data price must come from PLAN_PRICING",
  );
  assert.match(layout, /import \{[^}]*\bPLAN_PRICING\b[^}]*\} from "@ai-company-os\/core"/);
  assert.doesNotMatch(layout, /19[.,]99/, "layout: typed price");
}

// No number of connectors is published: the catalog page counts the entries it lists itself.
const CONNECTOR_WORD = "(?:connector|integration|integraci|intégration|integrazion|integra[çc]|integracj|integrasi|entegrasyon|bağlayıcı|conector|connecteur|konnektor|connettor|konektor|интеграц|コネクタ|集成|连接器|커넥터|تكامل|موصل|कनेक्टर|एकीकरण)";
const TYPED_CONNECTOR_COUNT = new RegExp(
  `(?:\\p{Nd}+\\s*\\+?(?:['’]\\p{L}+)?(?:\\s*(?:[個件種个款개]|種類)(?:以上)?[の의]?)?|\\b(?:dozens|hundreds|thousands) of)\\s*(?:[\\p{L}\\p{M}-]+\\s+){0,2}${CONNECTOR_WORD}|${CONNECTOR_WORD}[\\p{L}\\p{M}]*\\s*[:：]\\s*\\p{Nd}+`,
  "giu",
);

function publishedWebFiles(directory) {
  return readdirSync(join(ROOT, directory), { withFileTypes: true }).flatMap((entry) => {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory()) return publishedWebFiles(path);
    return /\.(?:tsx?|json|mdx?|txt)$/.test(entry.name) && !/\.(?:test|spec)\./.test(entry.name) ? [path] : [];
  });
}

test("the web publishes no typed number of connectors", () => {
  const counts = (text) => [...text.matchAll(TYPED_CONNECTOR_COUNT)].map((match) => match[0]);
  for (const typed of ["50+ integrations", "Connect 12 ready connectors", "Integrations: 40", "Hundreds of integrations", "30 hazır entegrasyon", "50'den fazla entegrasyon", "30’dan fazla hazır entegrasyon", "20個のコネクタ"]) {
    assert.notDeepEqual(counts(typed), [], `the pattern misses ${typed}`);
  }
  for (const fine of ["{count} connected", "Integrations", "Connect your integrations"]) {
    assert.deepEqual(counts(fine), [], `the pattern takes ${fine}`);
  }
  const files = ["app", "components", "lib", "messages", "public"].flatMap((name) => publishedWebFiles(`packages/ui/${name}`));
  assert.ok(files.includes("packages/ui/messages/en.json") && files.includes("packages/ui/app/layout.tsx"), "corpus is incomplete");
  const violations = files.flatMap((path) => counts(read(path)).map((match) => `${path}: ${JSON.stringify(match)}`));
  assert.deepEqual(violations, [], `typed connector counts:\n${violations.join("\n")}`);
});

function read(path) {
  const absolute = join(ROOT, path);
  assert.ok(existsSync(absolute), `${path} must exist`);
  return readFileSync(absolute, "utf8");
}

function bundle(paths) {
  return paths.map((path) => `\n/* ${path} */\n${read(path)}`).join("\n");
}

function claimViolations(source) {
  return FORBIDDEN_PUBLIC_CLAIMS.flatMap(([label, pattern]) => {
    pattern.lastIndex = 0;
    const matches = [...source.matchAll(pattern)];
    return matches.map((match) => `${label}: ${JSON.stringify(match[0])}`);
  });
}

// Public copy now lives in the locale catalogs. A source file reaches only the
// subtrees named by its translation namespaces and literal key prefixes, so the
// claim corpus is that reachable copy, not unrelated authenticated namespaces.
const catalogs = new Map();
function catalog(locale) {
  if (!catalogs.has(locale)) catalogs.set(locale, JSON.parse(read(`packages/ui/messages/${locale}.json`)));
  return catalogs.get(locale);
}
function messageAt(messages, key) {
  return key.split(".").filter(Boolean).reduce((node, part) => (node && typeof node === "object" ? node[part] : undefined), messages);
}
function flattenCopy(node) {
  if (typeof node === "string") return [node];
  if (Array.isArray(node)) return node.flatMap(flattenCopy);
  return node && typeof node === "object" ? Object.values(node).flatMap(flattenCopy) : [];
}
function reachableCopy(path, locale = "en", source = read(path)) {
  const namespaces = [...source.matchAll(/Translations\(\s*"([^"]*)"\s*\)/g)].map((match) => match[1]);
  if (/Translations\(\s*\)/.test(source)) namespaces.push("");
  // Namespace arguments are not keys: never let `useTranslations("uiCopy")`
  // read as a root lookup of the whole uiCopy namespace.
  const keys = new Set([...source.replace(/Translations\(\s*"[^"]*"\s*\)/g, "Translations()").matchAll(/["'`]([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.?)(?=\$\{|["'`])/g)]
    .map((match) => match[1].replace(/\.$/, "")));
  const messages = catalog(locale);
  const copy = [];
  for (const namespace of new Set(namespaces)) {
    for (const key of keys) {
      const node = messageAt(messages, namespace ? `${namespace}.${key}` : key);
      if (node !== undefined && node !== messages) copy.push(...flattenCopy(node));
    }
  }
  return [...new Set(copy)].join("\n");
}
function withCopy(paths, locale = "en") {
  return paths.map((path) => `\n/* ${path} */\n${read(path)}\n/* ${path} ${locale} copy */\n${reachableCopy(path, locale)}`).join("\n");
}
// BRA-006: the web shows ONE price, inside the "Subscribe in the app" box. The
// box reads the Individual price from the core plan table and formats it with
// publicPreview.individualPeriod; reproduce the English rendering from those
// exact inputs. Every web surface (home, pricing, cost calculator, billing,
// settings) must use that one box so wording and price cannot drift.
function renderedEnglishPricing() {
  const plans = read("packages/core/src/constants/plans.ts");
  const usd = (id) => Number(plans.match(new RegExp(`${id}: \\{ monthlyUsd: (\\d+(?:\\.\\d+)?),`))?.[1]);
  const preview = catalog("en").publicPreview;
  const box = read("packages/ui/components/plan/AppSubscribeBox.tsx");
  assert.match(box, /PLAN_PRICING\.INDIVIDUAL\.monthlyUsd, "USD"/, "box: price comes from the core plan table");
  assert.doesNotMatch(box, /PLAN_PRICING\.TEAM|PLAN_PRICING\[/, "box: only the Individual price is ever shown");
  assert.match(box, /"individualPeriod"/, "box: period copy comes from publicPreview");
  assert.match(box, /apps\.apple\.com\/app\/id6771440905/, "box: App Store link");
  for (const path of ["packages/ui/app/page.tsx", "packages/ui/app/pricing/page.tsx", "packages/ui/app/cost-calculator/page.tsx", "packages/ui/app/billing/page.tsx", "packages/ui/app/settings/page.tsx"]) {
    assert.match(read(path), /<AppSubscribeBox /, `${path}: uses the one subscribe-in-the-app box`);
    // No web upgrade control in any form (the dead handler may stay defined, but nothing may call it),
    // no per-plan price lookup (a legacy Team tenant must not see "$39 / active seat" built at run time).
    assert.doesNotMatch(read(path), /(?<!function )handleUpgrade\(|upgradeTo|app\.billing\.comparePlans|PLAN_PRICING\[|PLAN_PRICING\.TEAM|m10a01ee78fc0/, `${path}: web upgrade control or Team price remains`);
  }
  // Signed-in pages offer the box only to a loaded, unsubscribed tenant (lib/plan-gate.ts, unit-tested).
  for (const path of ["packages/ui/app/billing/page.tsx", "packages/ui/app/settings/page.tsx"]) {
    assert.match(read(path), /showAppSubscribeBox\(/, `${path}: box is not gated on loaded usage and an unsubscribed plan`);
  }
  assert.equal(usd("INDIVIDUAL"), 19.99, "Individual price is 19.99 (owner decision Y18)");
  return `${preview.appSubscribeTitle}\n${preview.appSubscribeBody.replace("{price}", preview.individualPeriod.replace("{price}", `$${usd("INDIVIDUAL")}`))}`;
}

test("authorized public sources expose only the frozen contract", () => {
  const source = `${withCopy(ALLOWED_PUBLIC_SOURCE_PATHS)}\n${renderedEnglishPricing()}`;

  for (const sentence of APPROVED_TRUTH) {
    assert.ok(source.includes(sentence), `missing canonical truth: ${sentence}`);
  }

  const violations = claimViolations(source);
  assert.deepEqual(violations, [], `forbidden claims remain in authorized sources:\n${violations.join("\n")}`);

  const layout = read("packages/ui/app/layout.tsx");
  assert.doesNotMatch(layout, /name:\s*"(?:Free|Creator|Pro|Business|Enterprise)"/);
  assert.doesNotMatch(layout, /"@type":\s*"Offer"/);
  // JSON-LD: one subscription-channel line with the single Individual price; no Team plan.
  assertStructuredDataPrice(layout);
  assert.doesNotMatch(layout, /Team|\$39|Planned pricing|not currently purchasable|Pricing preview/);
});

test("source and structured-data source cannot publish unsupported shipped security guarantees", () => {
  const source = withCopy(ALLOWED_PUBLIC_SOURCE_PATHS);
  assert.match(source, /Private Mode — preview/);
  assert.match(source, /Cloud Agent Mode — in development/);
  assert.match(source, /Exact-action approval — in development/);
  assert.doesNotMatch(source, /broader exact-action binding is part of the governed control contract/i);
  assert.doesNotMatch(source, /\bend[ -]to[ -]end encrypt(?:ed|ion)\b/i);
  assert.doesNotMatch(source, /\b(?:Braavolabs )?cloud cannot read (?:the )?plaintext\b/i);
  assert.doesNotMatch(source, /\bcloud[ -]blind(?:ness)?\b/i);

  const layout = read("packages/ui/app/layout.tsx");
  assert.match(layout, /featureList/);
  assert.match(layout, /Private Mode — preview/);
  assert.match(layout, /Cloud Agent Mode — in development/);
});

test("web pricing says subscriptions are sold only in the iOS app, with one price and no Team plan", () => {
  const source = `${withCopy(ALLOWED_PUBLIC_SOURCE_PATHS)}\n${renderedEnglishPricing()}`;
  const layout = read("packages/ui/app/layout.tsx");
  // Page metadata replaces layout metadata, so each generateMetadata is checked
  // with only the English copy its own metadata function reaches.
  const metadataOf = (path) => {
    const source = read(path);
    const chunk = source.slice(0, source.indexOf("export default"));
    return `${chunk}\n${reachableCopy(path, "en", chunk)}`;
  };
  const pricingPage = metadataOf("packages/ui/app/pricing/page.tsx");
  const pricingLayout = metadataOf("packages/ui/app/pricing/layout.tsx");
  // New truth (BRA-006, owner decision 7a): purchase happens only in the iOS app.
  assert.match(source, /Subscribe in the app/);
  assert.match(source, /Individual — \$19\.99\/month \(US price/);
  assert.match(source, /sold only in the iOS app, through the App Store/);
  assert.match(source, /Web and Android purchase are not available yet/);
  // Owner decision 2026-10-27 (Y18): one Individual price, $19.99, on web and in the stores.
  assert.doesNotMatch(source, /\$19(?![.,]99)\b/);
  // Old claims must stay gone: no Team plan, no $39, no "planned"/"preview"/"not purchasable" wording.
  assert.doesNotMatch(source, /\$39|Team —|\bTeam\b/);
  assert.doesNotMatch(source, /not currently purchasable|Planned pricing|Pricing preview|Preview (?:Individual|Team)/i);
  assert.doesNotMatch(source, /\bChoose (?:Individual|Team)\b/);
  assert.doesNotMatch(source, /Public pricing contract/);
  assert.doesNotMatch(layout, /"@type":\s*"Offer"/);
  assertStructuredDataPrice(layout);
  assert.doesNotMatch(layout, /Team|\$39|Planned pricing|not currently purchasable/);

  for (const [path, metadata] of [
    ["packages/ui/app/pricing/page.tsx", pricingPage],
    ["packages/ui/app/pricing/layout.tsx", pricingLayout],
  ]) {
    assert.match(metadata, /Subscriptions are sold in the iOS app through the App Store\. Individual \$19\.99\/month \(US\)\./, `${path}: subscription channel missing`);
    assert.match(metadata, /inference is not included/i, `${path}: inference exclusion missing`);
    assert.doesNotMatch(metadata, /\bTeam\b|\$39|Planned pricing|not currently purchasable/i, `${path}: retired pricing wording remains`);
  }
});

test("public blog posts do not mention a Team subscription in any locale (BRA-006)", () => {
  const blogSources = [["packages/ui/app/blog/posts.ts", read("packages/ui/app/blog/posts.ts")]];
  for (const file of readdirSync(resolve(ROOT, "packages/ui/messages")).filter((name) => name.endsWith(".json"))) {
    const blog = JSON.parse(read(`packages/ui/messages/${file}`)).content?.blog;
    assert.ok(blog && Object.keys(blog).length > 0, `${file}: blog messages missing`);
    blogSources.push([`packages/ui/messages/${file} content.blog`, JSON.stringify(blog)]);
  }
  assert.equal(blogSources.length, 16, "blog scan covers posts.ts and all 15 locales");
  for (const [where, text] of blogSources) {
    assert.doesNotMatch(text, /\bTeam\b|\$39/, `${where}: Team plan or $39 mentioned`);
  }
  assert.match(blogSources[0][1], /The Individual subscription does not include inference\./);
});

test("README applies the public claims policy and qualifies purchases and approval coverage", () => {
  const text = read("README.md").replace(/[*_]{2}/g, "");
  assert.deepEqual(claimViolations(text), []);
  assert.doesNotMatch(text, /every (?:decision is logged|spend is approved|run is audited)|spend-approval gates for any action/i);
  assert.match(text, /sold only in the iOS app/i);
  assert.match(text, /web and Android purchases are unavailable/i);
  assert.match(text, /inference is not included/i);
  assert.match(text, /Zapier requires a JSON endpoint/i);
  for (const gate of ["EXACT_ACTION_APPROVAL", "STEP_APPROVAL_GATE", "IAP_SILENT_RESTORE_ENABLED"]) {
    assert.match(text, new RegExp(gate + "[^.\\n]*off by default", "i"), gate);
  }
});

test("README feature inventory links to the implementations in this checkout", () => {
  const inventory = read("README.md").split("## Feature inventory\n")[1]?.split("\n## ")[0];
  assert.ok(inventory, "missing feature inventory");
  const links = [...inventory.matchAll(/\]\((packages\/[^)#]+)\)/g)].map(match => match[1]);
  for (const area of ["pipeline", "run", "approval", "external", "billing/iap", "license"]) {
    assert.ok(links.some(path => path.startsWith(`packages/api/src/modules/${area}/`)), area);
  }
  for (const path of links) assert.ok(existsSync(join(ROOT, path)), path);
});

test("complete reachable public source corpus has zero retired claims", () => {
  assert.equal(new Set(PUBLIC_CORPUS_PATHS).size, PUBLIC_CORPUS_PATHS.length, "public corpus contains duplicate paths");
  assert.equal(PUBLIC_CORPUS_PATHS.length, 32, "public corpus sentinel changed without review");

  const violations = [];
  const sources = PUBLIC_CORPUS_PATHS.filter((path) => !path.endsWith(".json"));
  for (const path of PUBLIC_CORPUS_PATHS) {
    const locale = path.match(/messages\/([a-z]+)\.json$/)?.[1];
    // A locale catalog contributes exactly the copy the public corpus reaches.
    const text = locale ? sources.map((source) => reachableCopy(source, locale)).join("\n") : read(path);
    for (const violation of claimViolations(text)) {
      violations.push(`${path}: ${violation}`);
    }
  }

  assert.deepEqual(violations, [], `retired claims remain reachable:\n${violations.join("\n")}`);
});

test("machine-readable public source corpus is www-only and the unpublished installer is inert", () => {
  assert.equal(
    new Set(PUBLIC_METADATA_LAYOUT_PATHS).size,
    PUBLIC_METADATA_LAYOUT_PATHS.length,
    "metadata corpus contains duplicate paths",
  );
  assert.equal(PUBLIC_METADATA_LAYOUT_PATHS.length, 14, "metadata layout sentinel changed without review");

  const violations = [];
  for (const path of PUBLIC_METADATA_LAYOUT_PATHS) {
    const source = read(path);
    if (/https:\/\/braavolabs\.com\b/.test(source)) violations.push(`${path}: apex metadata remains`);
    if (!/https:\/\/www\.braavolabs\.com/.test(source)) violations.push(`${path}: www metadata missing`);
    for (const claim of claimViolations(source)) violations.push(`${path}: ${claim}`);
    for (const pattern of UNSUPPORTED_METADATA_SOURCE_PATTERNS.get(path) ?? []) {
      if (pattern.test(source)) violations.push(`${path}: unsupported metadata ${pattern}`);
    }
  }

  for (const path of ["packages/ui/app/robots.ts", "packages/ui/app/sitemap.ts"]) {
    const source = read(path);
    if (/https:\/\/braavolabs\.com\b/.test(source)) violations.push(`${path}: apex machine URL remains`);
    if (!/https:\/\/www\.braavolabs\.com/.test(source)) violations.push(`${path}: www machine URL missing`);
  }

  const installer = read("packages/ui/app/install/route.ts");
  if (/#!\/bin\/sh|npm install\s+-g|application\/x-sh/i.test(installer)) {
    violations.push("packages/ui/app/install/route.ts: executable installer source remains");
  }
  if (!/(?:status:\s*503|NextResponse\.redirect)/.test(installer)) {
    violations.push("packages/ui/app/install/route.ts: inert response contract missing");
  }

  assert.deepEqual(violations, [], `machine-readable/source drift remains:\n${violations.join("\n")}`);
});

test("features copy cannot render unresolved i18n keys", () => {
  const features = read("packages/ui/app/features/page.tsx");
  assert.doesNotMatch(features, /\bfeatures\.[a-zA-Z0-9_.-]+\b/, "unresolved features.* key remains in source");
  // Every literal key the page looks up must resolve to copy in every locale.
  const lookups = [
    ...[...features.matchAll(/\buiText\("([^"]+)"\)/g)].map((match) => `uiCopy.${match[1]}`),
    ...[...features.matchAll(/\bseo\("([^"]+)"\)/g)].map((match) => `seo.${match[1]}`),
  ];
  assert.ok(lookups.length > 10, "features page lookups were found");
  const capabilities = (features.match(/^  \{\n    label:/gm) ?? []).length;
  assert.ok(capabilities > 0, "features page capability source was found");
  for (const locale of LOCALES) {
    const messages = catalog(locale);
    for (const key of lookups) assert.equal(typeof messageAt(messages, key), "string", `${locale}: ${key} unresolved`);
    const translated = messageAt(messages, "dataCopy.capabilities");
    assert.ok(Array.isArray(translated) && translated.length === capabilities, `${locale}: capability copy count`);
    for (const entry of translated) {
      for (const field of ["label", "title", "copy"]) assert.ok(typeof entry[field] === "string" && entry[field].trim(), `${locale}: capability ${field}`);
    }
  }
});

test("public message pruning retains every namespace used by about and changelog in all locales", () => {
  const layout = read("packages/ui/app/layout.tsx");
  assert.match(layout, /selected\.about\s*=\s*staticMessages\.about/);
  assert.match(layout, /selected\.changelog\s*=\s*staticMessages\.changelog/);

  for (const locale of LOCALES) {
    const messages = JSON.parse(read(`packages/ui/messages/${locale}.json`));
    assert.ok(messages.static?.common, `${locale}: static.common missing`);
    assert.ok(messages.static?.about, `${locale}: static.about missing`);
    assert.ok(messages.static?.changelog, `${locale}: static.changelog missing`);
    assert.equal(messages.app?.billing?.planCreatorName, "Individual", `${locale}: billing Individual drift`);
    // BRA-288: the Team plan name key was dead (nothing referenced it) and said "Team" in every locale; it is gone.
    assert.equal(messages.app?.billing?.planProName, undefined, `${locale}: dead billing.planProName is back`);
    // BRA-288: old Individual-plan card copy in the bare `runtime` namespace shipped in the /pricing payload without being shown
    // ("5 workspaces", "Single account", "Tenant BYOK or local providers", "/month" ...). None of it may return.
    for (const id of ["m8502572a269d", "m4d03ba19634f", "m739f35478664", "m5e369d5a7fd5", "m8779b63b388b", "m7ab3157462b0", "m26f640894104", "m9d5e808eecb2", "mdd0763b9fc75", "ma865952c238b"]) {
      assert.equal(messages.runtime?.[id], undefined, `${locale}: dead Individual-plan runtime.${id} is back`);
    }
    // BRA-006: the retired 5-tier "pricing" namespace and the Team/preview plan copy are gone;
    // the single subscribe-in-the-app box copy exists in every locale and carries the price slot.
    assert.equal(messages.pricing, undefined, `${locale}: retired pricing namespace remains`);
    for (const key of ["teamPeriod", "teamItems", "unavailable", "unavailableLabel", "individualItems", "teamSummary", "teamAudience"]) {
      assert.equal(messages.publicPreview?.[key], undefined, `${locale}: retired publicPreview.${key} remains`);
    }
    for (const key of ["appSubscribeTitle", "appSubscribeBody", "appSubscribeCta", "appSubscribeSignedIn"]) {
      assert.ok(messages.publicPreview?.[key]?.trim(), `${locale}: publicPreview.${key} missing`);
    }
    assert.match(messages.publicPreview.appSubscribeBody, /\{price\}/, `${locale}: box body lost its price slot`);
  }
});

test("surface routing denies www authentication before tenant render", () => {
  const surface = read("packages/ui/lib/surface-domain.ts");
  const middleware = read("packages/ui/middleware.ts");

  assert.match(surface, /www\.braavolabs\.com/);
  assert.match(surface, /app\.braavolabs\.com/);
  assert.match(surface, /export function (?:classifySurfacePath|getSurfaceRedirect)/);
  assert.match(surface, /["']\/destek["']/);
  assert.match(surface, /["']\/legal\/privacy["']/);
  assert.match(surface, /["']\/legal\/terms["']/);
  assert.match(surface, /["']\/forge["']/);
  assert.match(surface, /["']\/forge-home["']/);
  assert.match(surface, /host\.includes\(["']@["']\)|candidate\.includes\(["']@["']\)/);
  assert.match(surface, /host\.includes\(["'],["']\)|candidate\.includes\(["'],["']\)/);
  assert.match(middleware, /status:\s*421/);
  assert.match(middleware, /x-forwarded-host/i, "Host and forwarded-host disagreement must fail closed");
  assert.match(middleware, /NextResponse\.redirect\([^\n]+308\)/, "wrong-surface redirect must be a canonical 308");
  assert.match(middleware, /x-braavolabs-surface/);
  assert.doesNotMatch(middleware, /request\.cookies\.set|response\.cookies\.set/);
  // Public /status probes the API health endpoint: HTTPS API origin only, never wss.
  // BRA-018: the public policy is produced by the nonce-aware generator `publicCsp(nonce)`.
  const publicCsp = middleware.match(/function publicCsp\([^)]*\)[^{]*\{([\s\S]*?)\n\}/)?.[1] ?? "";
  assert.match(publicCsp, /"connect-src 'self' https:\/\/api\.braavolabs\.com https:\/\/cloudflareinsights\.com https:\/\/plausible\.io"/);
  assert.doesNotMatch(publicCsp, /wss:/);
  const selfHostedPublic = middleware.match(/function selfHostedPublicCsp\([^)]*\)[^{]*\{([\s\S]*?)\n\}/)?.[1] ?? "";
  assert.match(selfHostedPublic, /filter\(\(source\) => source\.startsWith\("https:\/\/"\)\)/, "self-hosted public pages get the HTTPS API origin only");
  assert.doesNotMatch(middleware, /SELF_HOSTED_PUBLIC_CSP/);

  const publicSource = bundle(ALLOWED_PUBLIC_SOURCE_PATHS);
  assert.doesNotMatch(publicSource, /href\s*=\s*["']\/(?:login|register|signup|dashboard|runs)\b/);
  assert.match(publicSource, /https:\/\/app\.braavolabs\.com\/login/);
  assert.match(publicSource, /https:\/\/app\.braavolabs\.com\/register/);
});

test("production API origin matches the authenticated CSP contract", () => {
  const deploy = read(".github/workflows/deploy.yml");
  const middleware = read("packages/ui/middleware.ts");

  assert.match(deploy, /NEXT_PUBLIC_API_URL=https:\/\/api\.braavolabs\.com\/api\/v1/);
  assert.doesNotMatch(deploy, /NEXT_PUBLIC_API_URL=https:\/\/braavolabs\.com\/api\/v1/);
  assert.match(
    middleware,
    /connect-src[^\n]*https:\/\/api\.braavolabs\.com[^\n]*wss:\/\/api\.braavolabs\.com/,
  );
});

test("root layout inline scripts carry the middleware nonce (BRA-018)", () => {
  const layout = read("packages/ui/app/layout.tsx");
  assert.match(layout, /const nonce = requestHeaders\.get\("x-nonce"\) \?\? undefined;/);
  assert.match(layout, /<script id="braavo-theme-init" nonce=\{nonce\}/);
});

test("shared logo is an explicit exact surface asset", () => {
  const surface = read("packages/ui/lib/surface-domain.ts");
  assert.match(surface, /SHARED_EXACT_PATHS[^;]*["']\/braavolabs-logo\.png["']/s);
});

test("next config delegates canonical routing to fail-closed middleware", () => {
  const nextConfig = read("packages/ui/next.config.ts");
  const playwright = read("playwright.config.ts");

  assert.match(nextConfig, /skipTrailingSlashRedirect:\s*true/);
  assert.doesNotMatch(nextConfig, /async\s+redirects\s*\(/, "Next redirects must not preempt Host validation");
  for (const route of ["/destek", "/legal/privacy", "/legal/terms", "/forge", "/forge-home"]) {
    assert.ok(!nextConfig.includes(route), `next.config.ts duplicates middleware route ${route}`);
  }
  // CI must select the production standalone entry. A deliberately local-only
  // next-start fallback handles relocated pnpm stores without weakening Host
  // validation or replacing the real built application with a mock server.
  // The fallback binds loopback only, like the standalone HOSTNAME below.
  // BRA-UX-04: UI sunucusu `uiServer(port, env)` fabrikasından gelir (aynı komut, port parametreli); varsayılan UI bayrak KAPALI,
  // ikinci örnek (UI_LAB_PORT) aynı derlemeyi UX bayrakları AÇIK sunar.
  assert.match(playwright, /command: process\.env\.E2E_UI_STANDALONE\s*\? `node packages\/ui\/\.next\/standalone\/packages\/ui\/server\.js`\s*:\s*`pnpm --filter @ai-company-os\/ui exec next start --hostname 127\.0\.0\.1 --port \$\{port\}`/);
  assert.match(playwright, /uiServer\(UI_PORT, \{\}\)/);
  assert.match(playwright, /uiServer\(UI_LAB_PORT, \{ NEXT_PUBLIC_UX_INTENT: "1", NEXT_PUBLIC_UX_JOBS: "1", NEXT_PUBLIC_UX_WORKSPACE: "1", NEXT_PUBLIC_UX_APPROVALS: "1", NEXT_PUBLIC_UX_MODELS: "1", NEXT_PUBLIC_UX_COMPANY: "1", NEXT_PUBLIC_UX_CODE: "1"(?:, CSP_NONCE_MODE: "true")? \}\)/); // BRA-UX-05a: + Niyet Çubuğu; 05c: + İşler bayrağı; 05b: + iş sayfası bayrağı; 05i: + onay merkezi bayrağı; 05h: + modeller bayrağı; 05f: + şirket durumu bayrağı; 05e: + kod değişikliği kartı bayrağı
  // BRA-UX-05e: İşler + iş sayfası AÇIK ama kod değişikliği kartı bayrağı KAPALI örnek (UI_WS_PORT): CODE bayrağı burada OLMAMALI.
  assert.match(playwright, /uiServer\(UI_WS_PORT, \{ NEXT_PUBLIC_UX_JOBS: "1", NEXT_PUBLIC_UX_WORKSPACE: "1" \}\)/);
  assert.doesNotMatch(playwright.match(/uiServer\(UI_WS_PORT[^\n]*/)?.[0] ?? "", /NEXT_PUBLIC_UX_CODE/);
  const ci = read(".github/workflows/ci.yml");
  const e2e = ci.match(/^  e2e:\n([\s\S]*?)(?=^  [\w-]+:)/m)?.[1];
  assert.ok(e2e, "CI must have its real E2E job");
  assert.match(e2e, /^      E2E_UI_STANDALONE: "1"$/m);
  assert.equal((e2e.match(/E2E_UI_STANDALONE/g) ?? []).length, 1, "no per-step standalone override");
  assert.match(e2e, /run: pnpm exec playwright test/);
  assert.doesNotMatch(e2e, /continue-on-error:/);
  assert.match(playwright, /SELF_HOSTED_SURFACE_HOSTS: "operator\.example"/);
});

test("public legal and deletion copy exposes only canonical evidenced channels", () => {
  const legalPaths = [
    "packages/ui/app/contact/page.tsx",
    "packages/ui/app/cookies/page.tsx",
    "packages/ui/app/gdpr/page.tsx",
    "packages/ui/app/kvkk/page.tsx",
    "packages/ui/app/legal/account-deletion/page.tsx",
    "packages/ui/app/privacy/page.tsx",
    "packages/ui/app/support/page.tsx",
  ];
  const legalSource = bundle(legalPaths);
  const deletion = read("packages/ui/app/legal/account-deletion/page.tsx");
  const gdpr = withCopy(["packages/ui/app/gdpr/page.tsx"]);

  assert.doesNotMatch(legalSource, /href\s*=\s*["']\/account-deletion["']/);
  assert.match(legalSource, /href\s*=\s*["']\/legal\/account-deletion["']/);
  assert.match(deletion, /mailto:privacy@braavolabs\.com/);
  assert.doesNotMatch(deletion, /Settings\s*→\s*(?:Privacy\s*→\s*)?Delete account/i);
  assert.doesNotMatch(deletion, /\/contact\?topic=delete/);
  assert.doesNotMatch(deletion, /hot replica|90 days|synchronous|cascade completes|completes in seconds/i);
  // The GDPR page makes no transport/at-rest guarantee; privacy keeps the TLS truth.
  assert.match(gdpr, /does not establish certification, a complete offline guarantee or protection against every incident/);
  for (const locale of LOCALES) {
    assert.doesNotMatch(withCopy(["packages/ui/app/gdpr/page.tsx"], locale),
      /AES-256|role-based access control|RBAC|regular security reviews|kept for 12 months/i, `${locale}: gdpr security claims`);
  }

  for (const locale of LOCALES) {
    const messages = JSON.parse(read(`packages/ui/messages/${locale}.json`));
    const sections = messages.static?.legal?.privacy?.sections;
    assert.ok(Array.isArray(sections), `${locale} privacy sections must remain an array`);
    const security = sections.find((section) => /TLS 1\.2/.test(section?.body ?? ""))?.body ?? "";
    assert.match(security, /TLS 1\.2/);
    assert.match(security, /TLS 1\.3/);
    assert.doesNotMatch(security, /AES-256|role-based|RBAC|security reviews|security review/i);
  }
});

test("localized privacy and terms match platform data and billing truth", () => {
  const unsupportedLegalClaims = [
    /12\s+(?:months?|ay|mes(?:es)?|monate|mois|شهراً)/i,
    /(?:train(?:ing)?|entrenar|training|entraîner|eğit|تدريب)[^.]{0,80}(?:AI|IA|KI|yapay zekâ|الذكاء الاصطناعي)/i,
    /(?:encrypted PostgreSQL|PostgreSQL[^.]{0,40}(?:encrypted|cifrad|verschlüssel|chiffr|şifre|مشفّر))/i,
    /(?:all associated data|tüm ilişkili ver|todos los datos asociados|aller zugehörigen Daten|toutes les données associées|جميع البيانات المرتبطة)/i,
  ];

  const deviceNameTerms = {
    ar: /اسم الجهاز/, de: /Gerätename/, en: /device name/i, es: /nombre del dispositivo/,
    fr: /nom de l'appareil/, tr: /cihaz adı/,
  };

  const deletionParity = {
    ar: ["أعضاء آخرون", "مساحة العمل"],
    de: ["andere Mitglieder", "Workspace"],
    en: ["other members", "workspace"],
    es: ["otros miembros", "espacio de trabajo"],
    fr: ["d'autres membres", "espace de travail"],
    tr: ["diğer üyeler", "çalışma alanı"],
  };

  for (const locale of LOCALES) {
    const messages = JSON.parse(read(`packages/ui/messages/${locale}.json`));
    const privacy = messages.static?.legal?.privacy;
    const terms = messages.static?.legal?.terms;
    assert.equal(privacy?.sections?.length, 8, `${locale}: privacy structure drift`);
    assert.equal(terms?.sections?.length, 11, `${locale}: terms structure drift`);

    const privacyCopy = privacy.sections.map(({ body }) => body).join("\n");
    const termsCopy = terms.sections.map(({ body }) => body).join("\n");
    // The retired pricing FAQ (messages.pricing.faq) was never rendered; its promises are
    // covered by the privacy/terms checks below.
    const faqCopy = "";
    for (const vendor of ["Stripe", "Apple App Store", "Google Play", "Expo", "Sentry", "Anthropic", "Groq"]) {
      assert.match(privacyCopy, new RegExp(vendor), `${locale}: privacy omits ${vendor}`);
    }
    // The API no longer stores the user-set device name (Y17, 2026-10-27).
    assert.doesNotMatch(privacyCopy, deviceNameTerms[locale], `${locale}: privacy still lists the device name`);
    for (const vendor of ["Stripe", "Apple App Store", "Google Play"]) {
      // "App Store": some locales (ar) name Apple separately from the store, so match the store name.
      if (vendor !== "Stripe") assert.match(termsCopy, new RegExp(vendor.replace("Apple ", "")), `${locale}: terms omit ${vendor} billing`);
    }
    // BRA-006b: web checkout is not offered. Terms and cookies must not claim web sales, a Team price
    // or Stripe billing/cookies; Stripe survives only once in the privacy provider list ("not currently offered").
    const cookiesCopy = messages.static?.legal?.cookies?.sections?.map(({ body }) => body).join("\n") ?? "";
    assert.ok(cookiesCopy.length > 0, `${locale}: cookies copy missing`);
    assert.doesNotMatch(termsCopy, /Stripe|\$39|\bTeam\b/, `${locale}: terms still name Stripe, Team or $39`);
    assert.doesNotMatch(cookiesCopy, /Stripe/, `${locale}: cookies still describe Stripe Checkout`);
    assert.equal((privacyCopy.match(/Stripe/g) ?? []).length, 1, `${locale}: Stripe must appear exactly once in the privacy text`);
    for (const phrase of deletionParity[locale]) {
      assert.ok(privacyCopy.includes(phrase), `${locale}: tenant-bound deletion truth omits ${phrase}`);
    }
    for (const pattern of unsupportedLegalClaims) {
      assert.doesNotMatch(privacyCopy, pattern, `${locale}: unsupported privacy promise remains`);
      assert.doesNotMatch(faqCopy, pattern, `${locale}: unsupported FAQ promise remains`);
    }
    assert.doesNotMatch(faqCopy, /(?:never|asla|jamás|nie|jamais|أبدًا)[^.]{0,100}(?:share|paylaş|compart|teil|partag|نشارك)/i);
  }

  const english = JSON.parse(read("packages/ui/messages/en.json"));
  const englishPrivacy = english.static.legal.privacy.sections.map(({ body }) => body).join("\n");
  const englishTerms = english.static.legal.terms.sections.map(({ body }) => body).join("\n");
  assert.match(englishPrivacy, /push token, platform, and OS version/);
  // Owner decision K-13: AI transfers are either user-initiated (own key) or
  // processed by our service providers (our keys) — both named in plain words.
  assert.match(englishPrivacy, /With your own provider key, the transfer happens at your request to the provider you selected/);
  assert.match(englishPrivacy, /a key added to your workspace is resolved on our servers/);
  assert.match(englishPrivacy, /our service providers process the content on our behalf: Anthropic, and Groq for a limited number of starter runs in workspaces without a subscription/);
  assert.match(englishPrivacy, /product, transaction or purchase token, receipt, status, and subscription dates/);
  assert.match(englishPrivacy, /Sentry may receive crash, trace, and session diagnostic events/);
  // BRA-006b: the five legal sentences follow the iOS-only truth (owner decision 7a, legal answer "a").
  assert.doesNotMatch(englishTerms, /Web subscriptions are billed through Stripe|\$39|\bTeam\b|planned at/);
  assert.match(englishTerms, /Individual is sold in the iOS app through the App Store at the price shown there \(\$19\.99\/month in the US; local prices vary\)\. Web checkout is not available and inference is not included\./);
  assert.equal(english.static.legal.terms.sections[3].title, "4. Subscriptions");
  assert.match(englishPrivacy, /We use Apple App Store and Google Play for store billing; Stripe for web billing, which is not currently offered; Expo for push delivery/);
  assert.match(englishPrivacy, /cancelling an Apple App Store or Google Play subscription is a separate action/);
  assert.match(englishPrivacy, /We do not receive raw card details; store billing is handled by Apple or Google\./);
  assert.doesNotMatch(english.static.legal.cookies.sections.map(({ body }) => body).join("\n"), /Stripe Checkout/);
  assert.match(englishTerms, /In-app subscriptions are billed by Apple through the App Store or by Google through Google Play/);
  assert.match(englishTerms, /Cancellation does not itself delete your account or tenant workspace data/);
  // Apple 3.1.2: the App Store listing links these terms, so every locale
  // carries Apple's standard EULA clause (lawyer-approved A-18 wording).
  assert.match(englishTerms, /For the Braavolabs iOS app, Apple's standard Licensed Application End User License Agreement/);
  // BRAND-01b-2: "YULA Lab" here is the legal operator name, intentionally not "Yula Lab".
  assert.match(englishTerms, /between you and YULA Lab, the operator of Braavolabs, only; Apple has no obligation for maintenance, support, warranty or claims/);
  assert.match(englishTerms, /Apple and its subsidiaries are third-party beneficiaries of these terms/);
  for (const file of readdirSync(join(ROOT, "packages/ui/messages")).filter((name) => name.endsWith(".json"))) {
    const terms = JSON.parse(read(`packages/ui/messages/${file}`)).static.legal.terms;
    const clause = terms.sections.find(({ body }) => body.includes("https://www.apple.com/legal/internet-services/itunes/dev/stdeula/"));
    assert.ok(clause, `${file}: terms omit Apple's standard EULA`);
    assert.match(clause.title, /^10\. /, `${file}: EULA clause moved`);
    for (const name of ["Braavolabs", "YULA Lab", "Apple", "iOS"]) assert.ok(clause.body.includes(name), `${file}: EULA clause omits ${name}`);
    assert.match(terms.sections.at(-1).title, /^11\. /, `${file}: contact is no longer last`);
  }
  assert.equal(english.pricing, undefined, "retired pricing FAQ namespace remains");
});

test("BRAND-01b-2: legal operator name stays 'YULA Lab' (exempt from the 'Yula Lab' brand spelling)", () => {
  // Founder 2026-11-15 ("Evet, aynı"): the legal/publisher name is a registered
  // identity, not product copy. The Apple EULA operator clause, LICENSE and the
  // operator record keep "YULA Lab"; changing any of them must fail this test.
  const operator = read("packages/ui/lib/legal-operator.ts");
  assert.match(operator, /legalName: "YULA Lab",/);
  assert.match(operator, /controller: "YULA Lab — Mustafa Kaan Koçak",/);
  assert.match(read("LICENSE"), /^Copyright \(c\) 2026 YULA Lab$/m);
  for (const file of readdirSync(join(ROOT, "packages/ui/messages")).filter((name) => name.endsWith(".json"))) {
    const terms = JSON.parse(read(`packages/ui/messages/${file}`)).static.legal.terms;
    const clause = terms.sections.find(({ body }) => body.includes("https://www.apple.com/legal/internet-services/itunes/dev/stdeula/"));
    assert.ok(clause, `${file}: terms omit Apple's standard EULA`);
    assert.ok(clause.body.includes("YULA Lab"), `${file}: EULA operator must stay "YULA Lab"`);
    assert.ok(!clause.body.includes("Yula Lab"), `${file}: EULA operator must not use the brand spelling`);
  }
});

test("GDPR transfer copy cannot name unevidenced processors or legal mechanisms", () => {
  for (const locale of LOCALES) {
    const gdpr = withCopy(["packages/ui/app/gdpr/page.tsx"], locale);
    assert.doesNotMatch(
      gdpr,
      /\b(?:Stripe|SendGrid|HubSpot|Google|GitHub|Adyen|Braintree|PayPal)\b|Standard Contractual Clauses|\bSCCs?\b/,
      `${locale}: unevidenced processor or mechanism`,
    );
  }
  const gdpr = withCopy(["packages/ui/app/gdpr/page.tsx"]);
  assert.doesNotMatch(gdpr, /card details[^.]{0,120}\bhandles\b|\bhandles\b[^.]{0,120}card details/i);
  assert.match(gdpr, /The Privacy Policy lists our main service providers and what each one does/);
  assert.match(gdpr, /does not claim that an unverified provider agreement or safeguard is already in place/);
});

test("install and download edge behavior is fail-closed without changing their source routes", () => {
  const surface = read("packages/ui/lib/surface-domain.ts");
  const middleware = read("packages/ui/middleware.ts");
  assert.match(surface, /isPublicInstallerPath/);
  assert.match(surface, /normalized === ["']\/install["']/);
  assert.match(surface, /normalized === ["']\/install\.sh["']/);
  assert.match(surface, /normalized\.startsWith\(["']\/install\/["']\)/);
  assert.match(middleware, /isPublicInstallerPath\(request\.nextUrl\.pathname\)/);
  assert.match(surface, /isPublicDownloadPath/);
  assert.match(middleware, /status:\s*503/);
  assert.match(middleware, /not publicly available/i);
  assert.match(surface, /["']\/download["']/);
  assert.match(surface, /canonicalUrl\(PUBLIC_HOST,\s*["']\/docs\/getting-started["']/);
  assert.match(middleware, /308/);
});

test("edge proxy configs isolate cookies, CSP, and CORS", () => {
  const caddy = read("ENV/nginx/Caddyfile");
  const nginx = read("ENV/nginx/braavolabs.conf");

  assert.match(caddy, /header_down -Set-Cookie/, "www must not forward upstream cookies");
  assert.match(caddy, /https:\/\/api\.braavolabs\.com/, "app CSP must name the API origin");
  // Fonts are self-hosted: no edge or API policy may re-admit Google Fonts, and
  // public edge pages admit the API's HTTPS origin (the /status health probe), never wss.
  for (const [name, source] of [["Caddyfile", caddy], ["braavolabs.conf", nginx], ["api", read("packages/api/src/index.ts")]]) {
    assert.doesNotMatch(source, /fonts\.(?:googleapis|gstatic)\.com/, `${name} still allows Google Fonts`);
  }
  // Only the static-asset responses keep a proxy-set policy (see the HTML CSP test below).
  for (const [name, source, count] of [["Caddyfile", caddy, 1], ["braavolabs.conf", nginx, 1]]) {
    const publicPolicies = source.match(/connect-src 'self' https:\/\/api\.braavolabs\.com https:\/\/cloudflareinsights\.com https:\/\/plausible\.io[;"]/g) ?? [];
    assert.equal(publicPolicies.length, count, `${name} public connect-src`);
  }
  assert.match(nginx, /proxy_hide_header Set-Cookie/, "www must not forward upstream cookies");
  assert.match(nginx, /proxy_cookie_domain off/, "authenticated cookies must remain host-only");
  assert.doesNotMatch(caddy, /Access-Control-Allow-Origin\s+"https:\/\/app\.braavolabs\.com"/);
  assert.doesNotMatch(nginx, /add_header Access-Control-Allow-Origin/);
  // nginx has no off switch for limit_req (nginx -t fails); /health is exempt by omission.
  assert.doesNotMatch(nginx, /limit_req\s+off/);
  const health = nginx.match(/location = \/health \{([\s\S]*?)\n {4}\}/)?.[1] ?? "";
  assert.ok(health && !/limit_req/.test(health), "API /health has no edge rate limit");
  const api = nginx.slice(nginx.indexOf("server_name api.braavolabs.com;"));
  const locations = [...api.slice(0, api.indexOf("\n}\n")).matchAll(/^ {4}location ([^{]+) \{([\s\S]*?)\n {4}\}/gm)];
  assert.equal(locations.length, 5);
  assert.deepEqual(locations.filter((l) => !/^\s+limit_req zone=edge burst=50 nodelay;$/m.test(l[2])).map((l) => l[1]), ["= /health"],
    "every non-health API location keeps the edge limit");
  const middleware = read("packages/ui/middleware.ts");
  assert.match(middleware, /process\.env\.NODE_ENV\s*===\s*["']development["']/);
  assert.match(middleware, /unsafe-eval/);
});

test("edge proxies let the app CSP through on HTML and only pin static assets", () => {
  const nginx = read("ENV/nginx/braavolabs.conf");
  const caddy = read("ENV/nginx/Caddyfile");

  // nginx: outside the static-asset locations no CSP is added or hidden, so the
  // Next.js middleware policy (Sentry origin included) reaches the browser.
  const staticBlocks = [...nginx.matchAll(/location \/_next\/static\/ \{([\s\S]*?)^\s{4}\}/gm)];
  assert.equal(staticBlocks.length, 2);
  let nginxRest = nginx;
  for (const [block] of staticBlocks) nginxRest = nginxRest.replace(block, "");
  assert.doesNotMatch(nginxRest, /Content-Security-Policy/, "nginx HTML responses must not add or hide a CSP");
  for (const [index, [, body]] of staticBlocks.entries()) {
    assert.match(body, /proxy_hide_header Content-Security-Policy;/, `static block ${index + 1} must drop the upstream CSP so the strict proxy policy is the only one`);
    assert.match(body, /add_header Content-Security-Policy "[^"]+" always;/, `static block ${index + 1} keeps its strict CSP`);
  }
  // The first static block is the public www site: a child proxy_hide_header
  // replaces the server-level set, so the cookie and CORS hides must repeat.
  assert.match(staticBlocks[0][1], /proxy_hide_header Set-Cookie;/, "public static assets must not forward upstream cookies");
  assert.match(staticBlocks[0][1], /proxy_hide_header Access-Control-Allow-Origin;/, "public static assets must not forward a CORS grant");

  // Caddy: same shape, static handles carry the only proxy CSP.
  const caddyStatic = [...caddy.matchAll(/handle @nextStatic \{[\s\S]*?\n    \}/g)];
  assert.equal(caddyStatic.length, 2);
  let caddyRest = caddy;
  for (const [block] of caddyStatic) caddyRest = caddyRest.replace(block, "");
  assert.doesNotMatch(caddyRest, /Content-Security-Policy/, "Caddy HTML responses must not set a CSP");
  for (const [block] of caddyStatic) {
    assert.match(block, /header Content-Security-Policy "[^"]+"/);
    assert.match(block, /header_down -Content-Security-Policy/, "Caddy static handles must drop the upstream CSP");
  }
  assert.match(caddyStatic[0][0], /header_down -Set-Cookie/, "public static assets must not forward upstream cookies");
  assert.match(caddyStatic[0][0], /header_down -Access-Control-Allow-Origin/, "public static assets must not forward a CORS grant");
});

test("production API receives the explicit APP CORS default and the tested policy", () => {
  const compose = read("ENV/compose.prod.yaml");
  const apiService = compose.split(/^  api:\s*$/m)[1]?.split(/^  [\w-]+:\s*$/m)[0];
  assert.ok(apiService, "production Compose must define the API service");
  assert.match(
    apiService,
    /^      ALLOWED_ORIGINS: \$\{ALLOWED_ORIGINS-https:\/\/app\.braavolabs\.com\}$/m,
    "unset extras must default to APP; explicit empty must remain an opt-out",
  );
  const api = read("packages/api/src/index.ts");
  assert.match(api, /import \{ createCorsOptions \} from "\.\/lib\/cors"/);
  assert.match(api, /cors\(createCorsOptions\(env\.NODE_ENV, env\.APP_URL, process\.env\.ALLOWED_ORIGINS\)\)/);
  assert.equal((api.match(/\bcors\(/g) ?? []).length, 1, "no second untested CORS middleware");
});

test("nginx preserves raw request authority and rejects synthesized hosts", () => {
  const nginx = read("ENV/nginx/braavolabs.conf");
  assert.match(nginx, /map\s+["']\$host\|\$http_host["']\s+\$braavolabs_authority_valid\s*\{/);
  assert.equal(
    (nginx.match(/if\s*\(\$braavolabs_authority_valid\s*=\s*0\)\s*\{\s*return\s+421;\s*\}/g) ?? []).length,
    4,
    "every HTTP, public, API, and app server must reject missing or mismatched authority",
  );
  assert.doesNotMatch(nginx, /proxy_set_header\s+Host\s+\$host;/);
  assert.ok((nginx.match(/proxy_set_header\s+Host\s+\$http_host;/g) ?? []).length >= 7);
  assert.ok((nginx.match(/proxy_set_header\s+X-Forwarded-Host\s+\$host;/g) ?? []).length >= 7);
});

test("log format of the sample proxies: the path of a request, without query and referrer", () => {
  const nginx = read("ENV/nginx/braavolabs.conf").replace(/^\s*#.*$/gm, "");
  const format = nginx.match(/^log_format braavolabs_no_query ([\s\S]*?);$/m)?.[1] ?? "";
  assert.match(format, /\$request_method \$uri \$server_protocol/);
  assert.match(format, /\$upstream_status/, "a failed upstream is seen here, because the error log is quieter");
  assert.doesNotMatch(format, /\$(?:request|request_uri|args|query_string|is_args|http_referer|arg_\w+|http_cookie|http_authorization)\b/, "a variable that holds the query or a sign-in");
  const servers = nginx.split(/^server \{$/m).slice(1);
  assert.equal(servers.length, 4);
  for (const [i, server] of servers.entries()) {
    const own = server.slice(0, server.indexOf("\n}\n"));
    assert.deepEqual([...own.matchAll(/^\s+access_log ([^;]+);$/gm)].map((m) => m[1]),
      ["/var/log/nginx/access.log braavolabs_no_query", ...(own.includes("location = /health") ? ["off"] : [])], `server ${i + 1}: access log`);
    // Error log: only critical messages.
    assert.deepEqual([...own.matchAll(/^\s+error_log ([^;]+);$/gm)].map((m) => m[1]), ["/var/log/nginx/error.log crit"], `server ${i + 1}: error log`);
  }
  // Caddy: one log, no access log.
  const caddy = read("ENV/nginx/Caddyfile").replace(/^\s*#.*\n/gm, "");
  assert.deepEqual(caddy.match(/^\s*log\b.*$/gm), ["    log default {"], "one log, in the global options");
  assert.ok(caddy.indexOf("log default {") < caddy.indexOf("\n}\n"));
  assert.match(caddy, /^\s+request>uri regexp \\\?\.\* ""\n\s+request>headers>Referer delete$/m);
});

test("nginx static-asset cache headers cannot shadow parent security headers", () => {
  const nginx = read("ENV/nginx/braavolabs.conf");
  const staticBlocks = [...nginx.matchAll(/location \/_next\/static\/ \{([\s\S]*?)^\s{4}\}/gm)].map((match) => match[1]);
  assert.equal(staticBlocks.length, 2, "www and app must each define one static-asset location");

  for (const [index, block] of staticBlocks.entries()) {
    for (const header of [
      "Strict-Transport-Security",
      "X-Frame-Options",
      "X-Content-Type-Options",
      "Content-Security-Policy",
      "Cross-Origin-Resource-Policy",
    ]) {
      const line = block.split("\n").find((candidate) => new RegExp(`^\\s*add_header\\s+${header}\\s+`).test(candidate));
      assert.ok(line?.trim().endsWith(" always;"), `static block ${index + 1} drops ${header}`);
    }
    assert.match(block, /add_header\s+Cache-Control\b[^;]*;/);
  }

  for (const header of ["Referrer-Policy", "Permissions-Policy"]) {
    const line = staticBlocks[0].split("\n").find((candidate) => new RegExp(`^\\s*add_header\\s+${header}\\s+`).test(candidate));
    assert.ok(line?.trim().endsWith(" always;"), `www static block drops ${header}`);
  }
});

test("UI build keeps the Sentry upload token ephemeral", () => {
  const workflow = read(".github/workflows/deploy.yml");
  const dockerfile = read("ENV/Dockerfile.ui");
  assert.doesNotMatch(workflow, /^\s*SENTRY_AUTH_TOKEN=.*$/m);
  assert.doesNotMatch(dockerfile, /^ARG\s+SENTRY_AUTH_TOKEN\b/m);
  assert.doesNotMatch(dockerfile, /^ENV\s+SENTRY_AUTH_TOKEN\b/m);
  assert.match(workflow, /secrets:\s*\|[\s\S]*sentry_auth_token=\$\{\{\s*secrets\.SENTRY_AUTH_TOKEN\s*\}\}/);
  assert.match(dockerfile, /RUN\s+--mount=type=secret,id=sentry_auth_token\s+\\/);
  assert.doesNotMatch(dockerfile, /id=sentry_auth_token,required=true/);
  assert.match(dockerfile, /id=sentry_cli,target=\/run\/secrets\/sentry-cli,mode=0555/);
  assert.match(dockerfile, /\/run\/secrets\/sentry_auth_token/);
});

test("deploy workflow delegates one fail-closed release invocation", () => {
  const workflow = read(".github/workflows/deploy.yml");
  assert.match(workflow, /actions\/download-artifact@(?:v8|[0-9a-f]{40} # v8\.0\.2)/);
  assert.match(workflow, /scripts\/deploy-platform\.sh/);
  // One release invocation; BRA-096 adds one read-only --resolve-previous call before it.
  assert.equal((workflow.match(/scripts\/deploy-platform\.sh(?! --resolve-previous)/g) ?? []).length, 1);
  assert.equal((workflow.match(/scripts\/deploy-platform\.sh --resolve-previous/g) ?? []).length, 1);
  assert.ok(workflow.indexOf("--resolve-previous") < workflow.search(/scripts\/deploy-platform\.sh(?! --resolve-previous)/),
    "previous release is resolved before the release invocation");
  assert.match(workflow, /LIGHTSAIL_KNOWN_HOSTS/);
  assert.match(workflow, /LIGHTSAIL_HOST_KEY_SHA256/);
  assert.match(workflow, /SSH_KNOWN_HOSTS_FILE/);
  assert.match(workflow, /PREVIOUS_RELEASE_COMMIT:\s*\$\{\{ vars\.BRAAVOLABS_PREVIOUS_GOOD_COMMIT \}\}/);
  assert.match(workflow, /trap\s+cleanup\s+EXIT/);
  assert.match(workflow, /trap\s+signal_cleanup\s+HUP\s+INT\s+TERM/);
  assert.doesNotMatch(workflow, /ssh-keyscan/);
  assert.doesNotMatch(workflow, /StrictHostKeyChecking=no/);
  assert.doesNotMatch(workflow, /prisma migrate resolve/);
  assert.doesNotMatch(workflow, /prisma migrate deploy\s*\|\|/);
  assert.doesNotMatch(workflow, /migration step skipped|api restart skipped/);
});

// BRV-21: the published operator record has one source and matches the founder
// record byte for byte (publisher.json, sha256 below; the raw file is not committed).
test("legal pages render the single published operator record", async () => {
  const { createHash } = await import("node:crypto");
  const LOCALE_FILES = ["tr", "en", "es-419", "pt-BR", "de", "fr", "ja", "ar", "it", "ko", "id", "pl", "hi", "zh-Hans"]
    .map((locale) => `packages/ui/messages/${locale}.json`);
  const source = read("packages/ui/lib/legal-operator.ts");
  const field = (name) => source.match(new RegExp(`\\b${name}: "([^"]+)"`))?.[1];
  const record = { legalName: field("legalName"), controller: field("controller"), address: field("address"), country: field("country") };
  for (const [key, value] of Object.entries(record)) assert.ok(value, `LEGAL_OPERATOR.${key}`);
  const canonical = `{"legalName": ${JSON.stringify(record.legalName)}, "controller": ${JSON.stringify(record.controller)}, ` +
    `"address": ${JSON.stringify(record.address)}, "country": ${JSON.stringify(record.country)}}\n`;
  assert.equal(createHash("sha256").update(canonical).digest("hex"),
    "4404947fbca693a03c9a13ff36e07d3061a1818263f1ab28b48cbdfa2ae6795e", "operator strings differ from the founder record");

  // No page or catalogue repeats the record; every legal page renders the component.
  const pages = ["privacy", "terms", "kvkk", "gdpr", "legal/account-deletion"].map((route) => `packages/ui/app/${route}/page.tsx`);
  for (const page of pages) {
    const tsx = read(page);
    assert.match(tsx, /import LegalOperator from "(?:\.\.\/)+components\/LegalOperator";/, page);
    assert.match(tsx, /<LegalOperator \/>/, page);
  }
  for (const file of [...pages, ...LOCALE_FILES]) {
    assert.doesNotMatch(read(file), /Bülbül|Melikgazi|Mustafa Kaan/, `${file} hard-codes the operator record`);
  }
  for (const file of LOCALE_FILES) {
    const messages = JSON.parse(read(file));
    assert.deepEqual(Object.keys(messages.static.common.legalOperator).sort(), ["address", "controller", "operator"], file);
    const legal = messages.surface.legal;
    for (const text of [legal.previewNotice, legal.kvkk["veri-sorumlusu"].body, legal.gdpr["data-controller"].body]) assert.ok(text.trim(), file);
  }
  const en = JSON.parse(read("packages/ui/messages/en.json")).surface.legal;
  assert.doesNotMatch(`${en.previewNotice} ${en.kvkk["veri-sorumlusu"].body} ${en.gdpr["data-controller"].body}`,
    /responsible legal operator[^.]*must be identified|must identify the responsible legal operator|Responsible-operator details/);
  assert.match(en.previewNotice, /does not yet name the legal ground for every processing activity or the transfer safeguard for every provider/, "the open points stay named");
  // Registration is open, so no page may call itself a draft that must be completed first.
  for (const file of LOCALE_FILES) {
    const legal = JSON.parse(read(file)).surface.legal;
    assert.doesNotMatch(JSON.stringify(Object.values(legal)), /preview|must be finalized|must still be identified|önizleme|Vorschau|aperçu|vista previa|anteprima|pratinjau|podgląd|プレビュー|미리보기|معاينة|पूर्वावलोकन|预览/i, file);
  }
});

test("every product surface names the one shared support address", async () => {
  const { execFileSync } = await import("node:child_process");
  // Founder rule (2026-10-24): all Yula Lab products share support@yulalab.com. The legal
  // request channels (kvkk@ / gdpr@ / privacy@braavolabs.com) are a separate decision.
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" }).split("\0")
    .filter((path) => path && !path.startsWith("scripts/public-claims.test.mjs") && existsSync(join(ROOT, path)));
  const offenders = tracked.filter((path) => /\.(?:tsx?|jsx?|mjs|json|md|html|txt|conf)$/.test(path) && read(path).includes("support@braavolabs.com"));
  assert.deepEqual(offenders, [], "retired support address");
  for (const path of ["packages/ui/app/support/page.tsx", "packages/ui/app/error.tsx", "packages/ui/app/legal/account-deletion/page.tsx"]) {
    assert.match(read(path), /mailto:(?:support@yulalab\.com|\$\{SUPPORT_EMAIL\})/, path);
  }
  // One source: the constant in core holds the literal; product code imports it.
  assert.match(read("packages/core/src/constants/contact.ts"), /SUPPORT_EMAIL = "support@yulalab\.com"/);
  // The SSR harness cannot import core, so UI keeps a mirror; both must be equal.
  const value = (path) => read(path).match(/SUPPORT_EMAIL = "([^"]+)"/)?.[1];
  assert.equal(value("packages/ui/lib/contact.ts"), value("packages/core/src/constants/contact.ts"), "UI mirror equals core");
  assert.match(read("packages/ui/app/kvkk/page.tsx") + read("packages/ui/messages/tr.json"), /kvkk@braavolabs\.com/, "KVKK channel untouched");
  assert.match(read("packages/ui/app/gdpr/page.tsx") + read("packages/ui/messages/en.json"), /gdpr@braavolabs\.com/, "GDPR channel untouched");
  assert.match(read("LICENSE"), /^Copyright \(c\) 2026 YULA Lab$/m, "LICENSE names the published holder");
});
