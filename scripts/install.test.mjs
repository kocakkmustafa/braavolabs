// BRA-184: scripts/install.sh writes .env private (0600) and installs only a pinned release tag.
// The real script runs against stub docker/git/openssl/curl/sleep; nothing touches the network,
// Docker, or the home directory (HOME and the install dir live in a temp folder).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, statSync, existsSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const script = new URL('./install.sh', import.meta.url).pathname;

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'braavo-install-contract-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const record = join(dir, 'calls');
  const exe = (name, body) => writeFileSync(join(bin, name), '#!/bin/sh\n' + body + '\n', { mode: 0o700 });
  exe('docker', 'case "$1" in --version) echo "Docker version test";; compose) if [ "$2" = version ]; then echo "Compose test"; else echo "docker $*" >> "$RECORD"; fi;; esac');
  exe('curl', 'exit 0');
  exe('sleep', 'exit 0');
  // grep: GREP_FAIL=2 models a read error (exit 2, the case that must never replace .env); otherwise the real grep.
  exe('grep', 'if [ -n "${GREP_FAIL:-}" ]; then echo "grep: .env: simulated read error" >&2; exit "$GREP_FAIL"; fi; exec /usr/bin/grep "$@"');
  exe('openssl', 'printf "test-placeholder\\n"');
  // git: init/checkout fabricate a release checkout; fetch/checkout fail when GIT_FAIL names them.
  // ONLY_BRANCH=1 models a remote that has a branch named like the version but no such tag.
  exe('git', [
    'echo "git $*" >> "$RECORD"',
    'case "$1" in',
    '  init) for last; do :; done; mkdir -p "$last/.git";;',
    '  fetch) if [ "${GIT_FAIL:-}" = fetch ] || [ -n "${ONLY_BRANCH:-}" ]; then echo "fatal: couldn\'t find remote ref (simulated fetch failure)" >&2; exit 128; fi;;',
    '  checkout) if [ "${GIT_FAIL:-}" = checkout ]; then echo "fatal: simulated checkout failure" >&2; exit 128; fi; mkdir -p ENV; : > ENV/compose.yaml; : > ENV/compose.prod.yaml;;',
    'esac',
    'exit 0',
  ].join('\n'));
  return { dir, bin, record, install: join(dir, 'install') };
}

function run(sb, env = {}, umask = '077') {
  const result = spawnSync('/bin/sh', ['-c', `umask ${umask}; exec /bin/bash "$0"`, script], {
    encoding: 'utf8', timeout: 20000,
    env: { PATH: sb.bin + ':/usr/bin:/bin', HOME: sb.dir, RECORD: sb.record,
      BRAAVOLABS_INSTALL_DIR: sb.install, ...env },
  });
  const calls = existsSync(sb.record) ? readFileSync(sb.record, 'utf8') : '';
  return { ...result, calls, out: result.stdout + result.stderr };
}
const mode = (p) => statSync(p).mode & 0o777;

test('fresh install without a version is refused before anything is cloned or written', () => {
  const sb = sandbox();
  const r = run(sb);
  assert.notEqual(r.status, 0);
  assert.match(r.out, /BRAAVOLABS_VERSION/);
  assert.doesNotMatch(r.calls, /git clone/);
  assert.equal(existsSync(join(sb.install, '.env')), false);
});

test('a branch name or malformed tag is not a version', () => {
  for (const bad of ['main', 'v1.2', '1.2.3', 'v1.2.3-rc1', 'v1.2.3;id']) {
    const sb = sandbox();
    const r = run(sb, { BRAAVOLABS_VERSION: bad });
    assert.notEqual(r.status, 0, bad);
    assert.match(r.out, /release tag/, bad);
    assert.doesNotMatch(r.calls, /git /, bad);
  }
});

test('pinned fresh install fetches exactly the refs/tags/ ref and writes a 0600 .env', () => {
  const sb = sandbox();
  const r = run(sb, { BRAAVOLABS_VERSION: 'v1.2.3' });
  assert.equal(r.status, 0, r.out);
  assert.match(r.calls, /git fetch --quiet --depth 1 origin refs\/tags\/v1\.2\.3:refs\/tags\/v1\.2\.3/);
  assert.match(r.calls, /git checkout --quiet refs\/tags\/v1\.2\.3/);
  assert.doesNotMatch(r.calls, /git clone/, 'a --branch clone would also accept a branch named like the tag');
  assert.doesNotMatch(r.calls, /--branch/);
  assert.match(r.calls, /docker compose -f compose\.yaml -f compose\.prod\.yaml up -d/);
  const env = join(sb.install, '.env');
  assert.equal(mode(env).toString(8), '600');
  assert.match(readFileSync(env, 'utf8'), /^POSTGRES_PASSWORD=/m);
});

test('a remote with only a branch named like the version is refused and nothing is started', () => {
  const sb = sandbox();
  const r = run(sb, { BRAAVOLABS_VERSION: 'v1.2.3', ONLY_BRANCH: '1' });
  assert.notEqual(r.status, 0);
  assert.match(r.out, /couldn't find remote ref/);
  assert.doesNotMatch(r.calls, /git checkout/);
  assert.doesNotMatch(r.calls, /docker compose -f/);
  assert.equal(existsSync(join(sb.install, '.env')), false);
});

test('the pinned version becomes IMAGE_TAG so the container images follow it', () => {
  const sb = sandbox();
  const r = run(sb, { BRAAVOLABS_VERSION: 'v1.2.3' });
  assert.equal(r.status, 0, r.out);
  const env = join(sb.install, '.env');
  const lines = readFileSync(env, 'utf8').split('\n').filter((l) => l.startsWith('IMAGE_TAG='));
  assert.deepEqual(lines, ['IMAGE_TAG=v1.2.3']);
  assert.equal(mode(env).toString(8), '600');
});

test('updating a pinned checkout rewrites IMAGE_TAG once and keeps the rest of the .env', () => {
  for (const before of ['KEEP=me\n', 'KEEP=me\nIMAGE_TAG=v0.9.0\nOTHER=1\n']) {
    const sb = sandbox();
    mkdirSync(join(sb.install, '.git'), { recursive: true });
    mkdirSync(join(sb.install, 'ENV'));
    writeFileSync(join(sb.install, 'ENV', 'compose.yaml'), '');
    writeFileSync(join(sb.install, 'ENV', 'compose.prod.yaml'), '');
    const env = join(sb.install, '.env');
    writeFileSync(env, before);
    chmodSync(env, 0o644);
    const r = run(sb, { BRAAVOLABS_VERSION: 'v1.2.3' });
    assert.equal(r.status, 0, r.out);
    const text = readFileSync(env, 'utf8');
    assert.equal(text.split('\n').filter((l) => l.startsWith('IMAGE_TAG=')).join('|'), 'IMAGE_TAG=v1.2.3');
    assert.match(text, /^KEEP=me$/m);
    if (before.includes('OTHER')) assert.match(text, /^OTHER=1$/m);
    assert.equal(mode(env).toString(8), '600');
    assert.equal(existsSync(join(sb.install, '.env.new')), false);
  }
});

test('.env stays 0600 even under a permissive umask', () => {
  const sb = sandbox();
  const r = run(sb, { BRAAVOLABS_VERSION: 'v1.2.3' }, '000');
  assert.equal(r.status, 0, r.out);
  assert.equal(mode(join(sb.install, '.env')).toString(8), '600');
});

test('an existing world-readable .env is tightened to 0600 and kept', () => {
  const sb = sandbox();
  mkdirSync(sb.install);
  writeFileSync(join(sb.install, 'compose.yaml'), '');
  writeFileSync(join(sb.install, 'compose.prod.yaml'), '');
  const env = join(sb.install, '.env');
  writeFileSync(env, 'KEEP=me\n');
  chmodSync(env, 0o644);
  const r = run(sb);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /version not enforced/);
  assert.equal(mode(env).toString(8), '600');
  assert.equal(readFileSync(env, 'utf8'), 'KEEP=me\n');
});

test('updating a git checkout fetches and checks out the pinned tag', () => {
  const sb = sandbox();
  mkdirSync(join(sb.install, '.git'), { recursive: true });
  mkdirSync(join(sb.install, 'ENV'));
  writeFileSync(join(sb.install, 'ENV', 'compose.yaml'), '');
  writeFileSync(join(sb.install, 'ENV', 'compose.prod.yaml'), '');
  const r = run(sb, { BRAAVOLABS_VERSION: 'v1.2.3' });
  assert.equal(r.status, 0, r.out);
  assert.match(r.calls, /git fetch --quiet origin refs\/tags\/v1\.2\.3:refs\/tags\/v1\.2\.3/);
  assert.match(r.calls, /git checkout --quiet refs\/tags\/v1\.2\.3/);
  assert.doesNotMatch(r.calls, /git pull/);
});

test('a real git failure stops the install instead of being reported as "not a git repo"', () => {
  for (const failing of ['fetch', 'checkout']) {
    const sb = sandbox();
    mkdirSync(join(sb.install, '.git'), { recursive: true });
    const r = run(sb, { BRAAVOLABS_VERSION: 'v1.2.3', GIT_FAIL: failing });
    assert.notEqual(r.status, 0, failing);
    assert.match(r.out, new RegExp(`simulated ${failing} failure`));
    assert.doesNotMatch(r.out, /not a git repo/);
    assert.doesNotMatch(r.calls, /docker compose -f/, 'nothing is started after a failed update');
    assert.equal(existsSync(join(sb.install, '.env')), false);
  }
});

test('updating a git checkout without a version is refused and changes nothing', () => {
  const sb = sandbox();
  mkdirSync(join(sb.install, '.git'), { recursive: true });
  const env = join(sb.install, '.env');
  writeFileSync(env, 'KEEP=me\n');
  chmodSync(env, 0o644);
  const r = run(sb);
  assert.notEqual(r.status, 0);
  assert.match(r.out, /BRAAVOLABS_VERSION/);
  assert.doesNotMatch(r.calls, /git /);
  assert.equal(mode(env).toString(8), '644', 'a refused run touches nothing');
});

test('a non-empty directory with no Braavolabs files is refused', () => {
  const sb = sandbox();
  mkdirSync(sb.install);
  writeFileSync(join(sb.install, 'unrelated.txt'), 'x');
  const r = run(sb, { BRAAVOLABS_VERSION: 'v1.2.3' });
  assert.notEqual(r.status, 0);
  assert.match(r.out, /holds no Braavolabs files/);
  assert.doesNotMatch(r.calls, /git clone/);
});

test('a non-git copy is used as it is: the image tag is not rewritten', () => {
  const sb = sandbox();
  mkdirSync(sb.install);
  writeFileSync(join(sb.install, 'compose.yaml'), '');
  writeFileSync(join(sb.install, 'compose.prod.yaml'), '');
  const env = join(sb.install, '.env');
  writeFileSync(env, 'KEEP=me\n');
  const r = run(sb, { BRAAVOLABS_VERSION: 'v1.2.3' });
  assert.equal(r.status, 0, r.out);
  assert.equal(readFileSync(env, 'utf8'), 'KEEP=me\n');
});

test('an unreadable .env is never replaced: IMAGE_TAG update fails and leaves it untouched', () => {
  const sb = sandbox();
  mkdirSync(join(sb.install, '.git'), { recursive: true });
  mkdirSync(join(sb.install, 'ENV'));
  writeFileSync(join(sb.install, 'ENV', 'compose.yaml'), '');
  writeFileSync(join(sb.install, 'ENV', 'compose.prod.yaml'), '');
  const env = join(sb.install, '.env');
  writeFileSync(env, 'POSTGRES_PASSWORD=test-placeholder\n');
  const r = run(sb, { BRAAVOLABS_VERSION: 'v1.2.3', GREP_FAIL: '2' });
  assert.notEqual(r.status, 0);
  assert.match(r.out, /could not read \.env/);
  assert.equal(readFileSync(env, 'utf8'), 'POSTGRES_PASSWORD=test-placeholder\n', '.env is exactly as it was');
  assert.equal(existsSync(join(sb.install, '.env.new')), false, 'no half-written file is left');
  assert.doesNotMatch(r.calls, /docker compose -f/, 'nothing is started');
});

test('an empty .env still gets its IMAGE_TAG (grep exit 1 is not an error)', () => {
  const sb = sandbox();
  mkdirSync(join(sb.install, '.git'), { recursive: true });
  mkdirSync(join(sb.install, 'ENV'));
  writeFileSync(join(sb.install, 'ENV', 'compose.yaml'), '');
  writeFileSync(join(sb.install, 'ENV', 'compose.prod.yaml'), '');
  const env = join(sb.install, '.env');
  writeFileSync(env, '');
  const r = run(sb, { BRAAVOLABS_VERSION: 'v1.2.3' });
  assert.equal(r.status, 0, r.out);
  assert.equal(readFileSync(env, 'utf8'), 'IMAGE_TAG=v1.2.3\n');
});

test('the .env it writes names only settings the compose files take, with every mail service', () => {
  const sb = sandbox();
  const r = run(sb, { BRAAVOLABS_VERSION: 'v1.2.3' });
  assert.equal(r.status, 0, r.out);
  const text = readFileSync(join(sb.install, '.env'), 'utf8');
  const names = [...text.matchAll(/^([A-Z][A-Z0-9_]+)=/gm)].map((m) => m[1]);
  const file = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
  const compose = (file('../ENV/compose.yaml') + file('../ENV/compose.prod.yaml')).replace(/^\s*#.*$/gm, '');
  // Set by the compose file itself or built into the web image: written for a start without these containers.
  const ownStart = ['NODE_ENV', 'DATABASE_URL', 'REDIS_URL', 'NEXT_PUBLIC_API_URL'];
  assert.deepEqual(names.filter((n) => !compose.includes(`\${${n}`)).sort(), [...ownStart].sort(), 'a name nobody reads promises a connection that never comes');
  assert.deepEqual(names.filter((n) => /MAIL|SENDGRID/.test(n)).sort(), ['EMAIL_API_KEY', 'EMAIL_PROVIDER', 'SENDGRID_API_KEY', 'SENDGRID_FROM_EMAIL']);
  assert.match(text, /^EMAIL_PROVIDER=$/m, 'empty: SendGrid, as before');
  assert.match(text, /^SENDGRID_FROM_EMAIL=$/m, 'no address of ours is written into it');
  for (const word of ['sendgrid', 'resend', 'postmark']) assert.match(text, new RegExp(`^# .*\\b${word}\\b`, 'mi'), word);
});

test('the last lines say how a changed .env takes effect: the containers are made again', () => {
  const sb = sandbox();
  const r = run(sb, { BRAAVOLABS_VERSION: 'v1.2.3' });
  assert.equal(r.status, 0, r.out);
  assert.doesNotMatch(r.out, /compose restart/, 'a restart keeps the old settings');
  assert.match(r.out, new RegExp(`cd ${sb.install} && docker compose -f compose\\.yaml -f compose\\.prod\\.yaml up -d$`, 'm'));
});
