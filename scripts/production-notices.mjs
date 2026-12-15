// BRA-023. Offline evidence for the installed workspace, including platform-specific
// optional packages. Keep pnpm's machine-local paths out of both artifacts.
import { isUtf8 } from "node:buffer";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";

const out = process.argv[2];
const store = resolve("node_modules/.pnpm");
const filePattern = /^(?:licen[cs]e|copying|notice|thirdparty(?:notices?|noticetext)|copyrightnotice)(?:[._-].*)?$/i;
const sha256 = data => createHash("sha256").update(data).digest("hex");

function readFile(path) {
  if (!lstatSync(path).isFile() || realpathSync(path) !== path) {
    throw new Error("Expected an unlinked regular package file");
  }
  const bytes = readFileSync(path);
  if (!isUtf8(bytes)) throw new Error("Invalid UTF-8 in package evidence");
  return bytes.toString();
}

const groups = JSON.parse(execFileSync("pnpm", ["licenses", "list", "--prod", "--json"], {
  encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
}));
const packages = new Map();
for (const { name, versions, paths } of Object.values(groups).flat()) {
  if (typeof name !== "string" || !name.trim() || !Array.isArray(versions) || !versions.length || !Array.isArray(paths)) {
    throw new Error("Incomplete pnpm license row");
  }
  const missing = new Set(versions);
  for (const dir of paths) {
    if (resolve(dir) !== dir || !dir.startsWith(store + sep) || realpathSync(dir) !== dir) {
      throw new Error("Expected an installed package in the workspace pnpm store");
    }
    // A pnpm row can span multiple versions. Match each manifest by identity,
    // independent of the order of the paths and versions arrays.
    const manifest = JSON.parse(readFile(join(dir, "package.json")));
    const { version, license } = manifest;
    if (manifest.name !== name || typeof version !== "string" || !version.trim() || !versions.includes(version)) {
      throw new Error("Package manifest does not match pnpm license row");
    }
    missing.delete(version);
    const id = name + "@" + version;
    const declared = typeof license === "string" && license.trim() ? license : "UNKNOWN";
    const files = readdirSync(dir).filter(file => filePattern.test(file)).sort()
      .map(file => ({ file, text: readFile(join(dir, file)) }));
    const entry = { name, version, declared, files };
    if (packages.has(id) && JSON.stringify(packages.get(id)) !== JSON.stringify(entry)) {
      throw new Error("Conflicting evidence for " + id);
    }
    packages.set(id, entry);
  }
  if (missing.size) throw new Error("Missing installed version for " + name);
}
if (!packages.size) throw new Error("Empty production dependency inventory");

const inventory = [];
const notice = ["Braavolabs — installed production dependencies (pnpm --prod)",
  "Declared licenses and package-root texts for review. Coverage depends on installation platform."];
for (const id of [...packages.keys()].sort()) {
  const { name, version, declared, files } = packages.get(id);
  inventory.push({ name, version, declared, files: files.map(({ file, text }) => ({ file, sha256: sha256(text) })) });
  notice.push("", "=== " + id + " ===", "Declared license: " + declared);
  if (!files.length) notice.push("No matching package-root text found. Review required.");
  for (const { file, text } of files) notice.push("--- " + file + " ---", text);
}
writeFileSync(join(out, "licenses.json"), JSON.stringify(inventory, null, 2) + "\n", { flag: "wx" });
writeFileSync(join(out, "NOTICE.txt"), notice.join("\n") + "\n", { flag: "wx" });
console.log(inventory.length + " production dependency versions, " +
  inventory.filter(entry => !entry.files.length).length + " without matching package-root text");
