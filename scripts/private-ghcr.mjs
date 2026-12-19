// BRA-248 offline rehearsal. No environment switches, Docker, filesystem or network access.
import { createHash } from "node:crypto";

const legacy = "ghcr.io/kocakkmustafa/braavolabs";
const candidate = "ghcr.io/kocakkmustafa/braavolabs-private";
const roots = [legacy, candidate];
const services = ["api", "ui"];
const packages = {
  api: ["api", "db", "core", "braavo-core", "memory", "integrations", "connector-sdk"],
  ui: ["ui", "core"],
};
const common = ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "tsconfig.base.json"];

function requireProof(ok) {
  if (!ok) throw new Error("GHCR rehearsal blocked");
}

function digest(value) {
  requireProof(typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value));
  return value;
}

// approved is an independently reviewed, service-specific Map of path -> blob digest.
// Only return paths and counts. The caller must stage these exact bytes in an empty context.
export function buildPlan(service, approved, blobs) {
  requireProof(services.includes(service) && approved instanceof Map && blobs instanceof Map);
  const recipe = "ENV/Dockerfile." + service;
  const required = [...common, recipe, ...packages[service].flatMap(name =>
    ["package.json", "tsconfig.json", name === "db" ? "prisma/schema.prisma" :
      name === "ui" ? "app/layout.tsx" : "src/index.ts"].map(file => "packages/" + name + "/" + file))];
  requireProof(required.every(path => approved.has(path)) && approved.size === blobs.size);
  const context = [];
  for (const [path, hash] of approved) {
    requireProof(typeof path === "string" && /^[a-zA-Z0-9_@+.[\]()/~-]+$/.test(path));
    const parts = path.split("/");
    requireProof(parts.every(part => part && !part.startsWith(".") &&
      !/^(node_modules|dist|coverage|cache|secrets?|credentials?)(\.|$)/i.test(part)));
    requireProof(common.includes(path) || path === recipe ||
      (parts[0] === "packages" && packages[service].includes(parts[1]) &&
       /\.(tsx?|m?js|cjs|json|css|sql|prisma|toml|svg|png|webp|woff2?)$/.test(path)));
    const blob = blobs.get(path);
    requireProof(blob?.mode === "100644" && Buffer.isBuffer(blob.bytes) && blob.scannedClean === true);
    requireProof("sha256:" + createHash("sha256").update(blob.bytes).digest("hex") === digest(hash));
    context.push(path);
  }
  return { repository: candidate + "/" + service, recipe, context,
    builder: "fresh-disposable", noCache: true, cacheFrom: [], cacheTo: [], secrets: [],
    receipt: { service, verifiedFiles: context.length } };
}

// Project the two publisher outputs into digest-only Compose inputs.
export function privateImages(apiDigest, uiDigest, workerEnabled) {
  requireProof(typeof workerEnabled === "boolean");
  const api = candidate + "/api@" + digest(apiDigest);
  const ui = candidate + "/ui@" + digest(uiDigest);
  return workerEnabled ? { api, ui, worker: api } : { api, ui };
}

function pair({ api, ui }) {
  const root = roots.find(prefix => typeof api === "string" && api.startsWith(prefix + "/api@"));
  requireProof(root && typeof ui === "string" && ui.startsWith(root + "/ui@"));
  digest(api.slice((root + "/api@").length));
  digest(ui.slice((root + "/ui@").length));
  return root;
}

// Exact release labels plus an opaque, separately attested signing file identity.
// No signing path or contents are needed in this model.
function checkIdentity({ release, labels, signatureValid }, signingId) {
  requireProof(typeof release === "string" && /^[0-9a-f]{40}$/.test(release) && signatureValid === true);
  const root = "/opt/braavolabs/releases/" + release;
  const dir = root + "/input/ENV";
  const base = [dir + "/compose.prod.yaml", root + "/compose.digest-override.yaml"];
  for (const service of services) {
    const expected = service === "api" ? [...base, signingId] : base;
    const label = labels?.[service];
    requireProof(label?.workingDir === dir && label.canonical === true &&
      Array.isArray(label.files) && label.files.length === expected.length &&
      expected.every((file, i) => label.files[i] === file));
  }
}

function images(record) {
  pair(record);
  const { api, ui, worker } = record;
  if (worker === undefined) return { api, ui };
  requireProof(worker === api);
  return { api, ui, worker };
}

export function rehearse(current, next, signingId, previousGood, publisher) {
  for (const [observed, expected] of [[current, previousGood], [next, publisher]]) {
    requireProof(["release", "api", "ui", "worker"].every(key => observed[key] === expected?.[key]));
  }
  digest(signingId);
  checkIdentity(current, signingId);
  checkIdentity(next, signingId);
  requireProof(current.release !== next.release && pair(next) === candidate);
  const rollback = images(current);
  const cutover = images(next);
  requireProof(Boolean(rollback.worker) === Boolean(cutover.worker));
  const journal = { release: next.release, ...cutover, previousApi: rollback.api,
    previousUi: rollback.ui, ...(rollback.worker ? { previousWorker: rollback.worker } : {}) };
  return { cutover, rollback, journal, signing: { cutover: signingId, rollback: signingId } };
}

// Host inventory only. Protect by image ID across aliases, including stopped containers.
// Missing history, unresolved references and ambiguous rows must never yield a removal.
export function cleanupPlan(journals, rows, containerIds, previousGood) {
  requireProof(Array.isArray(journals) && journals.length > 0 && Array.isArray(rows) && Array.isArray(containerIds));
  const kept = new Set(containerIds.map(digest));
  function protect(ref) {
    const matches = rows.filter(row => row.ref === ref);
    requireProof(matches.length === 1);
    kept.add(digest(matches[0].id));
  }
  for (const ref of Object.values(images(previousGood))) protect(ref);
  for (const journal of journals) {
    const current = images(journal);
    const previous = images({ api: journal.previousApi, ui: journal.previousUi, worker: journal.previousWorker });
    requireProof(Boolean(current.worker) === Boolean(previous.worker));
    for (const ref of [current.api, current.ui, previous.api, previous.ui]) {
      protect(ref);
    }
  }
  return rows.filter(({ id, ref }) => {
    if (kept.has(digest(id)) || rows.filter(row => row.id === id || row.ref === ref).length !== 1) return false;
    return typeof ref === "string" && roots.some(root => services.some(service => {
      const prefix = root + "/" + service + "@";
      return ref.startsWith(prefix) && /^sha256:[a-f0-9]{64}$/.test(ref.slice(prefix.length));
    }));
  }).map(row => row.id);
}
