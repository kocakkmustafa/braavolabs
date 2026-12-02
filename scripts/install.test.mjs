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
  exe('openssl', 'printf "test-placeholder\\n"');
  // git: clone fabricates a checkout; fetch/checkout fail when GIT_FAIL names them.
  exe('git', [
    'echo "git $*" >> "$RECORD"',
    'case "$1" in',
    '  clone) for last; do :; done; mkdir -p "$last/ENV" "$last/.git"; : > "$last/ENV/compose.yaml"; : > "$last/ENV/compose.prod.yaml";;',
    '  fetch|checkout) if [ "${GIT_FAIL:-}" = "$1" ]; then echo "fatal: simulated $1 failure" >&2; exit 128; fi;;',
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

test('pinned fresh install clones exactly that tag and writes a 0600 .env', () => {
  const sb = sandbox();
  const r = run(sb, { BRAAVOLABS_VERSION: 'v1.2.3' });
  assert.equal(r.status, 0, r.out);
  assert.match(r.calls, /git clone --quiet --depth 1 --branch v1\.2\.3 /);
  assert.match(r.calls, /docker compose -f compose\.yaml -f compose\.prod\.yaml up -d/);
  const env = join(sb.install, '.env');
  assert.equal(mode(env).toString(8), '600');
  assert.match(readFileSync(env, 'utf8'), /^POSTGRES_PASSWORD=/m);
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
