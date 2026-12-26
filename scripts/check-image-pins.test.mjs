// GUV-04: the image pin gate refuses every form of an image without a digest, and this repository passes it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { checkImagePins } from "./check-image-pins.mjs";

const SCRIPT = fileURLToPath(new URL("./check-image-pins.mjs", import.meta.url));
const ROOT = resolve(dirname(SCRIPT), "..");
const A = `sha256:${"a".repeat(64)}`;
const B = `sha256:${"b".repeat(64)}`;
const roots = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

const base = {
  "ENV/Dockerfile": `FROM node:24@${A}\n`,
  "ENV/compose.yaml": `services:\n  r:\n    image: redis:7@${A}\n`,
  ".github/workflows/ci.yml": "jobs:\n  a:\n    steps:\n      - run: echo hi\n",
};
function tree(files, from = base) {
  const root = mkdtempSync(join(tmpdir(), "image-pins-"));
  roots.push(root);
  for (const [rel, text] of Object.entries({ ...from, ...files })) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}
const refused = (files) => checkImagePins(tree(files)).violations.map((v) => `${v.file}:${v.line}`);
const service = (value) => ({ "ENV/compose.yaml": `services:\n  r:\n    ${value}\n` });
const job = (text) => ({ ".github/workflows/ci.yml": `jobs:\n  a:\n${text}\n` });

test("this repository: every image carries a digest, the four services of production included", () => {
  const { violations, digests, missing } = checkImagePins(ROOT);
  assert.deepEqual(violations, []);
  assert.deepEqual(missing, []);
  for (const name of [
    "pgvector/pgvector:pg16",
    "redis:7-alpine",
    "postgres:16-alpine",
    "otel/opentelemetry-collector-contrib:latest",
    "node:24-alpine",
    "docker/dockerfile:1.7",
  ]) {
    assert.ok(digests.has(name), `${name} is pinned`);
  }
});

test("a pinned tree passes, quoted values, registries with a port and comments included", () => {
  assert.deepEqual(refused({}), []);
  assert.deepEqual(refused(service(`image: "localhost:5000/team/redis:7@${A}" # note`)), []);
  assert.deepEqual(refused(service("# image: redis:7\n    build: .")), []);
  assert.deepEqual(refused(service("build: .\n    image: mine:dev")), []);
});

for (const [name, value] of [
  ["a tag", "image: redis:7"],
  ["no tag at all", "image: redis"],
  ["a digest without its tag", `image: redis@${A}`],
  ["a short digest", "image: redis:7@sha256:abc"],
  ["an upper case digest", `image: redis:7@sha256:${"A".repeat(64)}`],
  ["a variable", "image: redis:${REDIS_TAG:-7}"],
  ["an anchor", "image: *redis"],
  ["a quoted key", '"image": redis:7'],
  ["nothing", "image:"],
  ["a folded value", "image: >-\n      redis:7"],
  ["our own image name outside the production file", "image: ghcr.io/kocakkmustafa/braavolabs/api:${IMAGE_TAG:-latest}"],
]) {
  test(`compose: refuses ${name}`, () => assert.deepEqual(refused(service(value)), ["ENV/compose.yaml:3"]));
}

test("compose: refuses an image inside a flow mapping", () => {
  assert.deepEqual(refused({ "ENV/compose.yaml": "services:\n  r: { restart: always, image: redis:7 }\n" }), ["ENV/compose.yaml:2"]);
});

test("compose: text inside a command block is not read as a key", () => {
  assert.deepEqual(refused(service(`image: redis:7@${A}\n    command: |\n      image: x`)), []);
});

test("our own two images are exempt only in the production file and only in their exact form", () => {
  const prod = (ref) => refused({ "ENV/compose.prod.yaml": `services:\n  a:\n    image: ${ref}\n` });
  assert.deepEqual(prod("ghcr.io/kocakkmustafa/braavolabs/api:${IMAGE_TAG:-latest}"), []);
  assert.deepEqual(prod("ghcr.io/kocakkmustafa/braavolabs/ui:${IMAGE_TAG:-latest}"), []);
  assert.deepEqual(prod("ghcr.io/kocakkmustafa/braavolabs/api:latest"), ["ENV/compose.prod.yaml:3"]);
  assert.deepEqual(prod("ghcr.io/kocakkmustafa/braavolabs/other:${IMAGE_TAG:-latest}"), ["ENV/compose.prod.yaml:3"]);
});

test("a Compose file with another name in front is read too", () => {
  assert.deepEqual(refused({ "ENV/redis.compose.yaml": "services:\n  r:\n    image: redis:7\n" }), ["ENV/redis.compose.yaml:3"]);
});

test("one name and tag has one digest in all files", () => {
  assert.deepEqual(refused({ "compose.dev.yml": `services:\n  r:\n    image: redis:7@${B}\n` }), ["compose.dev.yml:3"]);
});

test("workflow: services, job containers and composite actions are read", () => {
  assert.deepEqual(refused(job("    services:\n      r:\n        image: redis:7")), [".github/workflows/ci.yml:5"]);
  assert.deepEqual(refused(job("    container: node:24")), [".github/workflows/ci.yml:3"]);
  assert.deepEqual(refused(job("    container:\n      image: node:24")), [".github/workflows/ci.yml:4"]);
  assert.deepEqual(refused(job(`    container:\n      image: node:24@${A}`)), []);
  const action = "runs:\n  using: composite\n  steps:\n    - run: docker pull alpine:3\n      shell: bash\n";
  assert.deepEqual(refused({ ".github/actions/x/action.yml": action }), [".github/actions/x/action.yml:4"]);
});

test("workflow: the output of a step is not an image name, the image of a build driver is", () => {
  assert.deepEqual(refused(job("    outputs:\n      image: ${{ steps.b.outputs.image }}")), []);
  assert.deepEqual(refused(job("    with:\n      container: web")), []);
  assert.deepEqual(refused(job('    steps:\n      - run: echo "image=$X" >> "$GITHUB_OUTPUT"')), []);
  assert.deepEqual(refused({ ".github/workflows/x.yml": "on:\n  workflow_dispatch:\n    inputs:\n      image:\n        type: string\n" }), []);
  assert.deepEqual(refused(job("    container: ${{ matrix.image }}")), [".github/workflows/ci.yml:3"]);
  assert.deepEqual(refused(job("    with:\n      driver-opts: image=moby/buildkit:latest")), [".github/workflows/ci.yml:4"]);
});

test("workflow and shell scripts: docker run, pull and create need a digest", () => {
  const step = (script) => refused(job(`    steps:\n      - run: |\n${script.replace(/^/gm, "          ")}`));
  const at = (line) => [`.github/workflows/ci.yml:${line}`];
  assert.deepEqual(step("set -e\ndocker pull alpine:3"), at(6));
  assert.deepEqual(step("docker run --rm -d --name x \\\n  -e A=\"b c\" -p 1:2 \\\n  alpine sh -c 'x'"), at(5));
  assert.deepEqual(step(`docker container run --rm alpine:3@${A} true`), []);
  assert.deepEqual(step('docker pull -- "$image"'), []);
  assert.deepEqual(step("# docker pull alpine:3"), []);
  assert.deepEqual(step("docker build -t mine:${{ github.sha }} .\ndocker run --rm mine:${{ github.sha }} || true"), []);
  assert.deepEqual(step('docker run -e "URL=postgres://h/db?a=1&b=2" postgres:16'), at(5));
  assert.deepEqual(step("docker run --oom-kill-disable redis:7"), at(5));
  assert.deepEqual(step("docker run -p8080:80 redis:7"), at(5));
  assert.deepEqual(step("docker run --rm"), at(5));
  assert.deepEqual(step(`docker run -dp 8080:80 -itv /a:/b redis:7@${A}`), []);
  assert.deepEqual(step("docker run -dp 8080:80 redis:7"), at(5));
  assert.deepEqual(step('echo "$(docker run --rm alpine:3 id)"'), at(5));
  assert.deepEqual(step("x=1 # then docker run the image"), []);
  const built = "      - uses: ./x\n        with:\n          tags: |\n            app:ci\n      - run: docker run --rm app:ci";
  assert.deepEqual(refused(job(`    steps:\n${built}`)), []);
  assert.deepEqual(step('echo "docker pull failed" >&2'), []);
  assert.deepEqual(refused({ "packages/db/scripts/x.sh": "set -e\ndocker run --rm alpine:3\n" }), ["packages/db/scripts/x.sh:2"]);
  assert.deepEqual(refused({ "scripts/x.sh": "docker create --name y alpine:3\n" }), ["scripts/x.sh:1"]);
});

const step = (script) => refused(job(`    steps:\n      - run: |\n${script.replace(/^/gm, "          ")}`));
const at5 = [".github/workflows/ci.yml:5"];

test("workflow: the image of a build driver in a block under its key", () => {
  const block = (head, ref) => refused(job(`    with:\n      ${head}\n        network=host\n        image=${ref}`));
  for (const head of ["driver-opts: |", "driver-opts: >-", "driver-opts: |- # note", '"driver-opts": |']) {
    assert.deepEqual(block(head, "moby/buildkit:latest"), [".github/workflows/ci.yml:6"], head);
    assert.deepEqual(block(head, `moby/buildkit:v1@${A}`), [], head);
  }
  assert.deepEqual(step('echo "image=$X" >> "$GITHUB_OUTPUT"'), []);
  assert.deepEqual(refused(job("    with:\n      driver-opts: |\n        # image=moby/buildkit:latest\n        network=host")), []);
  for (const value of ['image="moby/buildkit:latest"', `'image="moby/buildkit:latest"'`, `image=moby/buildkit:v1@${A},image=x:1`]) {
    assert.deepEqual(refused(job(`    with:\n      driver-opts: ${value}`)), [".github/workflows/ci.yml:4"], value);
  }
  assert.deepEqual(step("docker buildx create --use --driver-opt network=host,image=moby/buildkit:latest"), at5);
  assert.deepEqual(step(`docker buildx create --driver-opt "image=moby/buildkit:v1@${A}"`), []);
});

test("docker run: an unquoted variable or a list before the image does not hide it", () => {
  const plain = ["$OPTS", "${OPTS}", "${OPTS:-}", "$(opts)", "--rm $OPTS -p 1:2", "$A $B", '"$@"', '"${args[@]}"', "${{ env.OPTS }}"];
  const rare = ['${args[@]+"${args[@]}"}', '"${args[@]:1}"', "$(opts a)", "$(a | b)", "$A$B", '${A:+--name "$A"}', "${A:-${B}}"];
  for (const before of [...plain, ...rare]) {
    assert.deepEqual(step(`docker run ${before} redis:7 true`), at5, before);
    assert.deepEqual(step(`docker run ${before} redis:7@${A} true`), [], before);
    assert.deepEqual(step(`docker run ${before} "$image" true`), [], before);
  }
  // The image itself in a variable: quoted, or the last word. Unquoted with a command behind it cannot be told apart.
  assert.deepEqual(step('docker run --rm "$image" sh -c true'), []);
  assert.deepEqual(step("docker run --rm $image"), []);
  assert.deepEqual(step("docker pull $image || exit 1"), []);
  assert.deepEqual(step("docker pull $image 2>/dev/null\ndocker run --rm $image 2>&1\ndocker pull $image # don't"), []);
  assert.deepEqual(step("docker run --rm $image sh"), at5);
  assert.deepEqual(step('id=$(docker run -d "$image")\nid=`docker create "$image"`'), []);
  assert.deepEqual(step(`id=$(docker run -d redis:7@${A})`), []);
  assert.deepEqual(step("id=$(docker run -d redis:7)"), at5);
  assert.deepEqual(step("docker run $OPTS --new-flag redis:7"), at5);
});

test("docker: options before the command do not hide it", () => {
  for (const o of ["-D", "--debug", "--context x", "--context=x", "-c x", "-H tcp://h:1 --tls", '--config "a b"', "-l debug -D", "$OPTS", '"${args[@]}"', "--context $X"]) {
    assert.deepEqual(step(`docker ${o} run --rm redis:7`), at5, o);
    assert.deepEqual(step(`docker ${o} image pull redis:7`), at5, o);
    assert.deepEqual(step(`docker ${o} run --rm redis:7@${A}`), [], o);
    assert.deepEqual(step(`docker ${o} compose run api sh`), [], o);
  }
  assert.deepEqual(step("docker --context x build -t mine:1 .\ndocker --context x run mine:1"), []);
  assert.deepEqual(step("docker --context $(docker context show) run redis:7"), at5);
  // A call inside the words of another one is read too.
  assert.deepEqual(step('docker --context x run "$image" "$(docker run redis:7 date)"'), at5);
  assert.deepEqual(step('docker run --rm "$image" sh -c "docker run redis:7"'), at5);
  assert.deepEqual(step("docker --context build run -t redis:7 true\ndocker run redis:7"), [...at5, ".github/workflows/ci.yml:6"]);
  const start = Date.now();
  for (const part of ["-c $X a ", "-c ", "docker -c ", 'docker -c "', "$(a)", "$(", "-D "]) step(`docker ${part.repeat(2000)}`);
  assert.ok(Date.now() - start < 5000, "a long line is read in bounded time");
});

test("Dockerfile: base images, copied-from images, mounts and the syntax line", () => {
  const file = (text) => refused({ "x/Dockerfile.web": text });
  const at = (line) => [`x/Dockerfile.web:${line}`];
  assert.deepEqual(file("FROM node:24"), at(1));
  assert.deepEqual(file("FROM --platform=linux/amd64 node:24 AS b"), at(1));
  assert.deepEqual(file(`# syntax=docker/dockerfile:1\nFROM node:24@${A}`), at(1));
  assert.deepEqual(file(`FROM node:24@${A} AS b\nCOPY --from=nginx:1 /a /b`), at(2));
  assert.deepEqual(file(`FROM node:24@${A}\nRUN --mount=type=bind,from=alpine:3,target=/x true`), at(2));
  assert.deepEqual(file(`FROM node:24@${A} AS b\nFROM b\nCOPY --chown=1 --from=B /a /b\nCOPY --from=0 /a /b\nFROM scratch`), []);
});

test("Dockerfile: a variable is followed to its default, and a here-document is not an instruction", () => {
  const file = (text) => refused({ "x/Dockerfile": text });
  const at = (line) => [`x/Dockerfile:${line}`];
  assert.deepEqual(file(`ARG B=one\nFROM node:24@${A} AS one\nFROM \${B}`), []);
  assert.deepEqual(file("ARG B=node:24\nFROM $B"), at(2));
  assert.deepEqual(file("ARG B\nFROM $B"), at(2));
  assert.deepEqual(file("ARG V=24\nFROM node:$V"), at(2));
  assert.deepEqual(file(`FROM node:24@${A}\nRUN <<'EOT'\nFROM x\nEOT\nCOPY --from=x:1 a b`), at(5));
  assert.deepEqual(file(`FROM node:24@${A}\nRUN echo $((1 << 3)) && cat <<< x\nFROM nginx:1`), at(3));
  // A stage name counts only after its stage: before that Docker would pull an image of this name.
  assert.deepEqual(file(`FROM later\nFROM node:24@${A} AS later`), at(1));
});

test("devcontainer: an image needs a digest", () => {
  assert.deepEqual(refused({ ".devcontainer/devcontainer.json": '{\n  "image": "node:24"\n}\n' }), [".devcontainer/devcontainer.json:2"]);
});

test("command line: exit 0 on a pinned tree, 1 with file and line, 1 when a kind of file is missing", () => {
  const run = (root) => spawnSync(process.execPath, [SCRIPT, root], { encoding: "utf8" });
  assert.equal(run(tree({})).status, 0);
  const bad = run(tree(service("image: redis:7")));
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /^ENV\/compose\.yaml:3: .*redis:7$/m);
  const { "ENV/Dockerfile": _, ...without } = base;
  const missing = run(tree({}, without));
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /found no dockerfile/);
});
