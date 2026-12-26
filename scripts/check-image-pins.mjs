#!/usr/bin/env node
// GUV-04: every container image this repository names is written as `name:tag@sha256:<64 hex>`.
// A tag can be pointed at other content; the digest cannot. The tag stays beside it for the reader.
// Read: Dockerfiles, Compose files, devcontainer.json, workflows and composite actions (`image:`, `container:`),
// `image=` of a build driver, and `docker run|pull|create` in workflow scripts and in every *.sh file. Zero dependencies, no network.
// Not read: a reference held in a shell variable or in the output of a step (the deploy script checks those digests
// itself), image names in documents, devcontainer features (packages, not images), and the image a tool picks by itself.
// An unquoted variable or a list ("${args[@]}") before the image can hold options, so the word after it is read as the
// image. A variable that is itself the image stands in quotes: `docker run "$image" sh`.
// Exempt: our own api and ui images in ENV/compose.prod.yaml; the release replaces them with the digest it built.
// Fail closed: a form this reader does not understand is refused, and so is a tree without one of the three main kinds.
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const PINNED = /^[a-z0-9][a-z0-9._-]*(?::\d+)?(?:\/[a-z0-9][a-z0-9._-]*)*:\w[\w.-]{0,127}@sha256:[0-9a-f]{64}$/;
const OWN_IMAGE = /^ghcr\.io\/kocakkmustafa\/braavolabs\/(?:api|ui):\$\{IMAGE_TAG:-latest\}$/;
const OWN_IMAGE_FILE = "ENV/compose.prod.yaml";
const SKIP_DIRS = new Set([".git", "node_modules", "dist", ".next", ".turbo", "coverage"]);
const NEWLINE = /\r\n|\n|\r/;

function kindOf(rel) {
  const name = basename(rel);
  if (/^(?:Dockerfile|Containerfile)(?:[.-].+)?$|\.(?:dockerfile|containerfile)$/i.test(name)) return "dockerfile";
  if (/(?:^|[._-])compose(?:[._-].+)?\.ya?ml$/i.test(name)) return "compose";
  if (/^\.github\/workflows\/[^/]+\.ya?ml$/.test(rel)) return "workflow";
  if (/^\.github\/actions\/(?:.+\/)?action\.ya?ml$/.test(rel)) return "action";
  if (/^\.?devcontainer\.json$/.test(name)) return "devcontainer";
  if (/\.sh$/.test(name)) return "shell";
  return null;
}

function listFiles(root) {
  const out = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = join(dir, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) walk(path);
        continue;
      }
      const rel = relative(root, path).split(sep).join("/");
      const kind = kindOf(rel);
      if (kind) out.push({ path, rel, kind });
    }
  };
  walk(root);
  return out;
}

const unquote = (s) => /^(["'])(.*)\1$/.exec(s)?.[2] ?? s;
/** A YAML scalar on one line, without its comment and quotes. */
const scalar = (s) => unquote((/^\s*("[^"]*"|'[^']*')\s*(?:#.*)?$/.exec(s)?.[1] ?? s.replace(/(?:^|\s)#.*$/, "")).trim());
/** Quoted parts, `$(...)` and `${...}` may hold spaces. */
const words = (s) => s.match(/(?:\$\([^()]*\)|\$\{[^{}]*\}|"(?:[^"\\]|\\.)*"|'[^']*'|[^\s"'])+/g) ?? [];
/** A workflow expression holds spaces; here it only has to stay one word. */
const flatten = (s) => s.replace(/\$\{\{.*?\}\}/g, "$EXPR");

/** Joins lines that end in a backslash. Comment lines are dropped, also inside a continued instruction, as Docker does. */
function logicalLines(lines, first = 1) {
  const out = [];
  let open = null;
  lines.forEach((raw, i) => {
    if (/^\s*#/.test(raw)) return;
    const text = raw.replace(/\\\s*$/, " ");
    if (open) open.text += text;
    else open = { line: first + i, text };
    if (text === raw) {
      out.push(open);
      open = null;
    }
  });
  if (open) out.push(open);
  return out;
}

const BARE_FLAGS = new Set(
  "-- --rm --detach --init --interactive --tty --privileged --read-only --quiet --all-tags --no-healthcheck --publish-all --oom-kill-disable".split(" "),
);
const isBareFlag = (w) => w.includes("=") || BARE_FLAGS.has(w) || (/^-\w/.test(w) && !/^-[dqitPa]*[a-zA-Z]$/.test(w)) || /^-[dqitP]+$/.test(w);

// Every place in a text can be read in one way only, so that a long line stays quick.
const EXPANSION = String.raw`\$(?:\([^()]*\)|\{[^{}]*\})`;
const PART = String.raw`${EXPANSION}|"(?:[^"\\]|\\.)*"|'[^']*'|(?!${EXPANSION})`;
const WORD = String.raw`(?:${PART}[^\s;|&<>"'])+`;
const TAKES_VALUE = String.raw`-(?:-(?:context|host|config|log-level|tlscacert|tlscert|tlskey)|[A-Za-z]*[cHl])\s`;
/** `docker` with its own options before the command: `-D`, `--context x`, `--host=x`, or a variable that holds them. */
const DOCKER = String.raw`\bdocker\s+(?:${TAKES_VALUE}\s*${WORD}\s+|(?!${TAKES_VALUE})(?=-|["']?\$)${WORD}\s+)*`;
const DOCKER_IMAGE = String.raw`${DOCKER}(?:(?:container|image)\s+)?(?:run|pull|create)\s+((?:${PART}[^;|&<>"'])*)`;
const DOCKER_BUILD = new RegExp(String.raw`${DOCKER}(?:buildx\s+|image\s+)?build\b`);

/** Every call, also one inside the words of another. */
function dockerCalls(code) {
  const pattern = new RegExp(DOCKER_IMAGE, "g");
  const calls = [];
  for (let m = pattern.exec(code); m; m = pattern.exec(code)) {
    calls.push(m);
    pattern.lastIndex = m.index + "docker".length;
  }
  return calls;
}

/** A word the shell can turn into several words or none: `$opts`, `${a:+--name $a}`, `$(opts)`, `"$@"`, `"${args[@]}"`. */
function canBeOptions(word) {
  if (/^"?\$(?:@|\{@|\{\w+\[[@*]\])/.test(word)) return true;
  if (!word.startsWith("$")) return false;
  let rest = word;
  for (let before = ""; before !== rest; ) {
    before = rest;
    rest = rest.replace(/\$\([^()]*\)|\$\{[^{}]*\}|\$(?:\w+|\*)/g, "");
  }
  return rest === "";
}

/** `image=` of a build driver: on the line of `driver-opts:`, in the block under it, or after `--driver-opt`. */
function driverImages(text, line) {
  return [...text.matchAll(/(?:^|[\s"',])image=(?=\S)["']?([^\s"',]*)/g)].map((m) => ({ line, ref: m[1] || "<no image found>" }));
}

/** Images of `docker run|pull|create`. An image the same file builds has no digest yet and needs none. */
function shellImages(lines, first, built) {
  const found = [];
  for (const { line, text } of logicalLines(lines, first)) {
    const code = flatten(text).replace(/\s#[^"']*$/, "");
    for (const m of code.matchAll(/--driver-opt(?:=|\s+)(\S+)/g)) {
      found.push(...driverImages(m[1], line).filter((d) => !d.ref.startsWith("$")));
    }
    for (const m of dockerCalls(code)) {
      if (/\b(?:echo|printf)\b(?:(?!\$\()[^;|&`])*$/.test(code.slice(0, m.index))) continue; // words about docker, not a call
      const redirected = /[<>]/.test(code[m.index + m[0].length] ?? "");
      const all = words(redirected ? m[1].replace(/\s\d$/, "") : m[1]); // without the 2 of `2>/dev/null`
      const comment = all.findIndex((w) => w.startsWith("#"));
      const rest = comment < 0 ? all : all.slice(0, comment);
      let i = 0;
      // The last word is the image, also when it is a variable.
      while (i < rest.length && (rest[i].startsWith("-") || (canBeOptions(rest[i]) && i + 1 < rest.length))) {
        i += canBeOptions(rest[i]) || isBareFlag(rest[i]) ? 1 : 2;
      }
      const ref = unquote((rest[i] ?? "").replace(/[)`]+$/, "")); // the end of `x=$(docker run "$image")` is no part of the name
      if (ref.startsWith("$") || built.has(ref)) continue;
      found.push({ line, ref: ref || `<no image found> ${m[0].trim()}` });
    }
  }
  return found;
}

/** Names given with `docker build -t` or the `tags:` input of the build action. */
function builtImages(text) {
  const built = new Set();
  for (const m of flatten(text).matchAll(/^( *)tags:\s*\|[+-]?[^\S\n]*\n((?:\1 +\S.*\n?)+)/gm)) {
    for (const tag of m[2].trim().split(/\s+/)) built.add(tag);
  }
  for (const { text: line } of logicalLines(flatten(text).split(NEWLINE))) {
    if (DOCKER_BUILD.test(line)) {
      for (const m of line.matchAll(/\s(?:-t|--tag)(?:\s+|=)(\S+)/g)) built.add(unquote(m[1]));
    }
    const tags = /^\s*tags:\s+(\S+)\s*$/.exec(line);
    if (tags) built.add(unquote(tags[1]));
  }
  return built;
}

/** The lines beside line i: same column, same mapping. */
function siblings(lines, i, col) {
  const out = [];
  for (const step of [-1, 1]) {
    for (let j = i + step; j >= 0 && j < lines.length; j += step) {
      if (/^\s*(?:#|$)/.test(lines[j])) continue;
      const at = lines[j].length - lines[j].trimStart().length;
      if (at < col) break;
      if (at === col) out.push(lines[j].trim());
    }
  }
  return out;
}
/** The key that opens the mapping line i stands in. */
function parentKey(lines, i, col) {
  for (let j = i - 1; j >= 0; j--) {
    if (/^\s*(?:#|$)/.test(lines[j]) || lines[j].length - lines[j].trimStart().length >= col) continue;
    return /^\s*(?:-\s+)*(\w+):/.exec(lines[j])?.[1] ?? "";
  }
  return "";
}

function yamlImages(text, withScripts) {
  const lines = text.split(NEWLINE);
  const keys = withScripts ? "image|container" : "image";
  const ownLine = new RegExp(`^\\s*(?:-\\s+)*(["']?)(${keys})\\1\\s*:(?:\\s+(.*))?$`);
  const otherForm = new RegExp(`(?:[{,]\\s*|\\?\\s+)(["']?)(?:${keys})\\1\\s*(?::|$)`);
  const built = builtImages(text);
  const found = [];
  let block = null; // { col, first, body, code } while inside `key: |`
  const close = () => {
    if (block && withScripts) found.push(...shellImages(block.body, block.first, built));
    if (block && withScripts && !block.code) {
      block.body.forEach((l, n) => /^\s*#/.test(l) || found.push(...driverImages(l, block.first + n)));
    }
    block = null;
  };
  lines.forEach((line, i) => {
    if (block) {
      if (line.trim() === "" || line.length - line.trimStart().length > block.col) {
        block.body.push(line);
        return;
      }
      close();
    }
    if (/^\s*(?:#|$)/.test(line)) return;
    const prefix = /^\s*(?:-\s+)*/.exec(line)[0];
    const header = /(:|^\s*(?:-\s+)*-)\s+(?:[!&]\S+\s+)*[|>][0-9+-]*\s*(?:#.*)?$/.exec(line);
    if (header) {
      const code = /^(["']?)(?:run|script)\1\s*:/.test(line.slice(prefix.length));
      block = { col: header[1] === ":" ? prefix.length : prefix.trimEnd().length - 1, first: i + 2, body: [], code };
    }
    const key = ownLine.exec(line);
    if (key) {
      const ref = scalar(key[3] ?? "");
      if (withScripts) {
        // Without a value it opens a mapping (a container with its own `image:`, an input, a job); under `with:` it is an input.
        if (ref === "" || parentKey(lines, i, prefix.length) === "with") return;
      } else if (siblings(lines, i, prefix.length).some((l) => /^build:/.test(l))) {
        return; // Compose builds this one here and only names the result
      }
      if (withScripts && /^\$\{\{\s*(?:steps|needs|jobs)\.[^}]*\}\}$/.test(ref)) return; // the output of a step
      found.push({ line: i + 1, ref: ref || "<no value on this line>" });
    } else if (otherForm.test(line.replace(/\s#.*$/, ""))) {
      found.push({ line: i + 1, ref: `<write the image on a line of its own> ${line.trim()}` });
    } else if (withScripts && !/^\s*(?:-\s+)*run:/.test(line) && driverImages(line, i + 1).length > 0) {
      found.push(...driverImages(line, i + 1));
    } else if (withScripts) {
      const run = /^\s*(?:-\s+)*run:\s+(.+)$/.exec(line);
      if (run) found.push(...shellImages([run[1]], i + 1, built));
    }
  });
  close();
  return found;
}

/** Bodies of here-documents are data, not instructions. */
function blankHereDocuments(lines) {
  const ends = [];
  return lines.map((line) => {
    if (ends.length > 0) {
      if (line.replace(/^\t+/, "").trimEnd() === ends[0]) ends.shift();
      return "#";
    }
    if (/^\s*(?:RUN|COPY|ADD)\b/i.test(line)) for (const m of line.matchAll(/(?<!<)<<-?(["']?)([A-Za-z_]\w*)\1/g)) ends.push(m[2]);
    return line;
  });
}

function dockerfileImages(text) {
  const lines = text.split(NEWLINE);
  const found = [];
  for (const [i, line] of lines.entries()) {
    if (!/^\s*#/.test(line)) break; // parser directives stand only at the top
    const syntax = /^\s*#\s*syntax\s*=\s*(\S+)\s*$/i.exec(line);
    if (syntax) found.push({ line: i + 1, ref: syntax[1] });
  }
  const args = new Map();
  const stages = new Set();
  const named = [];
  for (const { line, text: instruction } of logicalLines(blankHereDocuments(lines))) {
    const [name = "", ...rest] = words(instruction);
    const op = name.toUpperCase();
    if (op === "ARG") {
      for (const a of rest) {
        const m = /^(\w+)=(.*)$/.exec(a);
        if (m) args.set(m[1], unquote(m[2]));
      }
    } else if (op === "FROM") {
      const at = rest.findIndex((w) => !w.startsWith("--"));
      named.push({ line, ref: rest[at] ?? "<FROM without an image>", stagesSoFar: new Set(stages) });
      if (/^as$/i.test(rest[at + 1] ?? "") && rest[at + 2]) stages.add(rest[at + 2].toLowerCase());
    } else if (op === "COPY" || op === "ADD" || op === "RUN") {
      for (const w of rest) {
        if (!w.startsWith("--")) break;
        const from = /^--from=(.+)$/.exec(w) ?? (w.startsWith("--mount=") ? /[=,]from=([^,]+)/.exec(w) : null);
        if (from) named.push({ line, ref: from[1], stagesSoFar: new Set(stages), index: true });
      }
    }
  }
  for (const { line, ref: raw, stagesSoFar, index } of named) {
    let ref = unquote(raw);
    const variable = /^\$(?:(\w+)|\{(\w+)\})$/.exec(ref);
    if (variable) ref = args.get(variable[1] ?? variable[2]) ?? `${ref} (no default in this file)`;
    if (ref === "scratch" || stagesSoFar.has(ref.toLowerCase()) || (index && /^\d+$/.test(ref))) continue;
    found.push({ line, ref });
  }
  return found;
}

function devcontainerImages(text) {
  return text.split(NEWLINE).flatMap((line, i) => {
    const m = /"image"\s*:\s*("[^"]*")?/.exec(line);
    return m ? [{ line: i + 1, ref: unquote(m[1] ?? "") || "<no value on this line>" }] : [];
  });
}

const READERS = {
  dockerfile: dockerfileImages,
  compose: (text) => yamlImages(text, false),
  workflow: (text) => yamlImages(text, true),
  action: (text) => yamlImages(text, true),
  devcontainer: devcontainerImages,
  shell: (text) => shellImages(text.split(NEWLINE), 1, builtImages(text)),
};

export function checkImagePins(root) {
  const kinds = new Set();
  const violations = [];
  const digests = new Map(); // name:tag -> { digest, at }
  let images = 0;
  for (const { path, rel, kind } of listFiles(root)) {
    kinds.add(kind);
    for (const { line, ref } of READERS[kind](readFileSync(path, "utf8"))) {
      images += 1;
      if (rel === OWN_IMAGE_FILE && OWN_IMAGE.test(ref)) continue;
      if (!PINNED.test(ref)) {
        violations.push({ file: rel, line, ref, reason: "image is not written as name:tag@sha256:<64 hex>" });
        continue;
      }
      const [name, digest] = ref.split("@");
      const seen = digests.get(name);
      if (!seen) digests.set(name, { digest, at: `${rel}:${line}` });
      else if (seen.digest !== digest) violations.push({ file: rel, line, ref, reason: `another digest than at ${seen.at}` });
    }
  }
  return { missing: ["dockerfile", "compose", "workflow"].filter((k) => !kinds.has(k)), images, violations, digests };
}

function main() {
  const { missing, images, violations } = checkImagePins(resolve(process.argv[2] ?? process.cwd()));
  if (missing.length > 0) console.error(`check-image-pins: found no ${missing.join(", no ")} (fail closed)`);
  for (const v of violations) console.error(`${v.file}:${v.line}: ${v.reason}: ${v.ref}`);
  if (missing.length > 0 || violations.length > 0) return 1;
  console.log(`check-image-pins: ok (${images} image references)`);
  return 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) process.exitCode = main();
