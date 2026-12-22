import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, rmSync, utimesSync, symlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import test from 'node:test';

const compose = readFileSync(new URL('../ENV/compose.prod.yaml', import.meta.url), 'utf8');
const backupAndOffsite = compose.split('\n  postgres-backup:\n')[1]?.split('\nvolumes:\n')[0];
assert.ok(backupAndOffsite, 'actual backup service exists');
// BRA-169/170: the dump service and the off-site copier are separate services.
const [dumpPart, offsiteBody] = backupAndOffsite.split('\n  postgres-backup-offsite:\n');
const service = dumpPart?.split('\n  # Off-site copy of the backups')[0]; // the dump service only, without the next service's comment block
const offsiteService = offsiteBody === undefined ? undefined : '\n' + offsiteBody;
assert.ok(service && offsiteService, 'dump service and off-site copier both exist');
const command = service.match(/    entrypoint: \|\n      sh -c '\n([\s\S]*?)\n      '\n/)?.[1];
assert.ok(command, 'test executes actual Compose shell body, not a parallel implementation');

function run(mode) {
  const dir = mkdtempSync(join(tmpdir(), 'braavo-backup-contract-'));
  const bin = join(dir, 'bin'); const backups = join(dir, 'backups');
  mkdirSync(bin); mkdirSync(backups);
  const exe = (name, body) => writeFileSync(join(bin, name), '#!/bin/sh\n' + body + '\n', { mode: 0o700 });
  // No command reaches a database, AWS, Docker, scheduler or user backup path.
  exe('pg_dump', 'case "$CASE" in dump-fail) exit 42;; partial-fail) printf "partial SQL"; exit 42;; *) printf "SELECT 1;\\n";; esac');
  exe('gzip', 'if [ "$CASE" = gzip-fail ]; then exit 43; fi\nif [ "$CASE" = integrity-fail ] && [ "${1:-}" = -t ]; then exit 44; fi\nexec /usr/bin/gzip "$@"');
  exe('aws', 'printf "upload\\n" >> "$RECORD"\n[ -f "$3" ] || exit 45\n/usr/bin/gzip -t "$3"');
  exe('mv', '[ ! -e "$2" ] || exit 46\nprintf "rename\\n" >> "$RECORD"\nexec /bin/mv "$@"');
  exe('date', 'printf "20260908-030000\\n"');
  exe('find', 'exit 0'); // Contract cases below do not delete; retention has its own cases (runRetention) with the real find.
  exe('sleep', 'exit 91'); // End precisely one real loop iteration, no waiting.
  const body = command.replaceAll('$$', '$').replaceAll('/backups', backups);
  const result = spawnSync('/bin/bash', ['-c', body], { encoding: 'utf8', timeout: 15000,
    env: { PATH: bin + ':/usr/bin:/bin', CASE: mode, RECORD: join(dir, 'events'), BACKUP_S3_BUCKET: 'fixture', AWS_ACCESS_KEY_ID: 'synthetic-not-a-key', BACKUP_S3_PREFIX: 'test/' } });
  try {
    assert.equal(result.error, undefined);
    assert.equal(result.status, 91, result.stderr);
    const files = readdirSync(backups);
    const events = (() => { try { return readFileSync(join(dir, 'events'), 'utf8'); } catch { return ''; } })();
    if (mode === 'success') {
      assert.match(result.stdout, /dump done/);
      assert.deepEqual(files, ['aicos_prod_20260908-030000.sql.gz']);
      assert.equal(events, 'rename\n', 'publish final name; the dump service never uploads (BRA-170: the off-site copier does)');
      const file = join(backups, files[0]);
      assert.equal(statSync(file).mode & 0o777, 0o600);
      assert.equal(gunzipSync(readFileSync(file)).toString(), 'SELECT 1;\n');
    } else {
      assert.doesNotMatch(result.stdout, /dump done|off-site sync done/);
      assert.match(result.stdout, /ERROR: backup creation failed/);
      assert.deepEqual(files, [], 'failed data never becomes a final backup; own partial removed');
      assert.equal(events, '', 'no rename or upload after any pipeline/integrity failure');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true }); // Exact test-created temporary directory only.
  }
}

for (const mode of ['dump-fail', 'partial-fail', 'gzip-fail', 'integrity-fail', 'success']) {
  test('actual backup command: ' + mode, () => run(mode));
}
// Retention (BRA-162): runs the actual Compose shell body against a throw-away
// directory with the REAL find/ls/sort; only pg_dump, gzip failure modes, date and
// sleep are stubbed. Seeded files are named and dated consistently (age in hours).
function runRetention({ dump, ages, env = {}, extras = [] }) {
  const dir = mkdtempSync(join(tmpdir(), 'braavo-backup-retention-'));
  const bin = join(dir, 'bin'); const backups = join(dir, 'backups');
  mkdirSync(bin); mkdirSync(backups);
  const exe = (name, body) => writeFileSync(join(bin, name), '#!/bin/sh\n' + body + '\n', { mode: 0o700 });
  exe('pg_dump', 'if [ "$CASE" = dump-fail ]; then exit 42; fi\nprintf "SELECT 1;\\n"');
  exe('date', 'printf "20991231-235959\\n"'); // newer than every seeded name
  exe('sleep', 'exit 91'); // exactly one real loop iteration
  const now = Date.now();
  for (const hours of ages) {
    const when = new Date(now - hours * 3600 * 1000);
    const stamp = when.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    const name = 'aicos_prod_' + stamp + '.sql.gz';
    const file = join(backups, name);
    writeFileSync(file, 'seed');
    utimesSync(file, when, when);
  }
  for (const name of extras) { // files that are not backups: must never be touched
    const when = new Date(now - 400 * 24 * 3600 * 1000);
    writeFileSync(join(backups, name), 'seed');
    utimesSync(join(backups, name), when, when);
  }
  const body = command.replaceAll('$$', '$').replaceAll('/backups', backups);
  const result = spawnSync('/bin/bash', ['-c', body], { encoding: 'utf8', timeout: 15000,
    env: { PATH: bin + ':/usr/bin:/bin', CASE: dump, ...env } });
  try {
    assert.equal(result.error, undefined);
    assert.equal(result.status, 91, result.stderr);
    return { files: readdirSync(backups).sort(), stdout: result.stdout };
  } finally {
    rmSync(dir, { recursive: true, force: true }); // Exact test-created temporary directory only.
  }
}
const DAY = 24;
const oldAges = (days) => days.map((d) => d * DAY + 1); // +1 h keeps clear of the day boundary

test('retention: a failing dump never deletes anything, however old the files are', () => {
  const seeded = Array.from({ length: 10 }, (_, i) => 16 + i); // ten files, all older than 14 days
  const { files, stdout } = runRetention({ dump: 'dump-fail', ages: oldAges(seeded) });
  assert.equal(files.length, 10, 'no file removed after a failed dump');
  assert.match(stdout, /ERROR: backup creation failed, retention skipped/);
  assert.doesNotMatch(stdout, /retention: removed/);
});

test('retention: after a good dump only files beyond the newest 7 AND older than 14 days go', () => {
  const seeded = Array.from({ length: 10 }, (_, i) => 16 + i); // 16..25 days old
  const { files, stdout } = runRetention({ dump: 'ok', ages: oldAges(seeded) });
  assert.equal(files.length, 7, 'new dump + the six newest old files stay');
  assert.ok(files.includes('aicos_prod_20991231-235959.sql.gz'), 'the new dump is kept');
  assert.equal((stdout.match(/retention: removed/g) || []).length, 4);
});

test('retention: fewer than the minimum number of files are never removed, even when old', () => {
  const { files } = runRetention({ dump: 'ok', ages: oldAges([30, 40, 50]) });
  assert.equal(files.length, 4);
});

test('retention: recent files are kept even beyond the minimum count', () => {
  const { files } = runRetention({ dump: 'ok', ages: oldAges([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]) });
  assert.equal(files.length, 13, 'nothing is older than 14 days');
});

test('retention: BACKUP_KEEP_MIN and BACKUP_RETENTION_DAYS are honoured', () => {
  const { files } = runRetention({
    dump: 'ok', ages: oldAges([1, 2, 3, 4, 5, 6]),
    env: { BACKUP_KEEP_MIN: '2', BACKUP_RETENTION_DAYS: '3' },
  });
  // newest 2 kept (new dump + the 1-day-old one); of the rest only those older than 3 days go
  assert.equal(files.length, 4, 'new, 1d, 2d, 3d remain; 4d, 5d, 6d are removed');
});

test('retention: only completed backup files are ever candidates (partial and foreign files stay)', () => {
  const extras = ['aicos_prod_20200101-000000.sql.gz.part.123', 'notes.txt', 'aicos_prod_20200101-000000.sql'];
  const { files } = runRetention({ dump: 'ok', ages: oldAges(Array.from({ length: 10 }, (_, i) => 16 + i)), extras });
  for (const extra of extras) assert.ok(files.includes(extra), extra + ' must stay');
  assert.equal(files.length, 7 + extras.length);
});

test('retention: an invalid setting falls back to the defaults, never to deleting everything', () => {
  const seeded = oldAges(Array.from({ length: 10 }, (_, i) => 16 + i));
  for (const bad of ['abc', '0', '7days', '']) {
    const { files } = runRetention({ dump: 'ok', ages: seeded, env: { BACKUP_KEEP_MIN: bad, BACKUP_RETENTION_DAYS: bad } });
    assert.equal(files.length, 7, 'setting "' + bad + '" behaves like the defaults');
  }
});

test('backup mutable storage is outside sealed release inputs', () => {
  assert.match(service, /- postgres_backup_data:\/backups/);
  assert.doesNotMatch(service, /- \.\/backups:\/backups/);
  assert.match(compose, /\nvolumes:\n(?:[\s\S]*\n)?  postgres_backup_data:\s*$/);
});

// ── Off-site copier (BRA-169, BRA-170) ─────────────────────────────────────────
// Runs the actual Compose shell body of postgres-backup-offsite (bash -e, so the
// stubbed `sleep` ends the loop; production has no `set -e`, which only makes the
// real script more tolerant). aws, curl, date, sleep and touch -d are stubs on a
// hermetic PATH; nothing reaches AWS, Sentry or a real backup path. The real image
// has bash as sh (checked in its layer listing), so bash is the right interpreter.
const offsiteCommand = offsiteService.match(/    entrypoint: \|\n      sh -c '\n([\s\S]*?)\n      '\n/)?.[1];
assert.ok(offsiteCommand, 'off-site copier body is extracted from the real Compose file');
const healthExpr = offsiteService.match(/\n      test: \["CMD-SHELL", "(.*)"\]\n/)?.[1];
assert.ok(healthExpr, 'off-site health check is extracted from the real Compose file');

const DUMP = (n) => 'aicos_prod_2026090' + n + '-030000.sql.gz';
const stamp = (d) => { const p = (x) => String(x).padStart(2, '0');
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + p(d.getHours()) + p(d.getMinutes()); };

function hermetic(dir, extra = {}) {
  const bin = join(dir, 'bin'); mkdirSync(bin);
  const exe = (name, body) => writeFileSync(join(bin, name), '#!/bin/sh\n' + body + '\n', { mode: 0o700 });
  for (const tool of ['cat', 'mkdir', 'rm', 'ls', 'sort', 'basename', 'grep', 'sed', 'mv']) {
    symlinkSync(['/bin/', '/usr/bin/'].map((d) => d + tool).find(existsSync), join(bin, tool));
  }
  // `touch -d '26 hours ago'` is GNU-only: the stub makes the reference file 26 h old on any OS.
  exe('touch', 'if [ "$1" = -d ]; then exec /usr/bin/touch -t "$REFSTAMP" "$3"; fi\nexec /usr/bin/touch "$@"');
  for (const [name, body] of Object.entries(extra)) exe(name, body);
  return bin;
}

function runOffsite({ aws = 'ok', failOn = '', loops = 1, env = {}, curl = true, dumps = [DUMP(1)], uploaded = null, priorFails = 0 }) {
  const dir = mkdtempSync(join(tmpdir(), 'braavo-offsite-'));
  const backups = join(dir, 'backups'); const state = join(dir, 'state');
  mkdirSync(backups); mkdirSync(state);
  if (priorFails) writeFileSync(join(state, 'fails'), String(priorFails) + '\n');
  for (const d of dumps) writeFileSync(join(backups, d), 'seed');
  if (uploaded) writeFileSync(join(state, 'uploaded'), uploaded.join('\n') + (uploaded.length ? '\n' : ''));
  const stubs = {
    aws: 'printf "%s\\n" "$*" >> "$RECORD_AWS"\ncase "$*" in *"$FAIL_ON"*) [ -n "$FAIL_ON" ] && exit 1;; esac\n[ "$MODE" = ok ]',
    date: 'case "$1" in +%s) printf "1790000000\\n";; *) printf "2026-12-01T00:00:00+00:00\\n";; esac',
    sleep: 'n=$(cat "$COUNT" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "$COUNT"; [ "$n" -ge "$LOOPS" ] && exit 91; exit 0',
  };
  if (curl) stubs.curl = 'printf "%s\\n" "$*" >> "$RECORD_CURL"\ncat >> "$RECORD_CURL_BODY"';
  const bin = hermetic(dir, stubs);
  const body = offsiteCommand.replaceAll('$$', '$').replaceAll('/state', state).replaceAll('/backups', backups);
  const result = spawnSync('/bin/bash', ['-e', '-c', body], { encoding: 'utf8', timeout: 20000,
    env: { PATH: bin, MODE: aws, FAIL_ON: failOn, LOOPS: String(loops), COUNT: join(dir, 'count'), REFSTAMP: stamp(new Date()),
      RECORD_AWS: join(dir, 'aws.log'), RECORD_CURL: join(dir, 'curl.log'), RECORD_CURL_BODY: join(dir, 'curl.body'), ...env } });
  const read = (f, base = dir) => { try { return readFileSync(join(base, f), 'utf8'); } catch { return null; } };
  const out = { result, aws: read('aws.log') ?? '', curl: read('curl.log') ?? '', curlBody: read('curl.body') ?? '',
    files: readdirSync(backups).sort(), uploaded: (read('uploaded', state) ?? '').split('\n').filter(Boolean),
    st: null };
  const stv = {};
  for (const f of ['last_ok', 'fails', 'unconfigured']) { const v = read(f, state); stv[f] = v === null ? null : v.trim(); }
  out.st = (f) => stv[f];
  try { assert.equal(result.error, undefined); assert.equal(result.status, 91, result.stderr); return out; }
  finally { rmSync(dir, { recursive: true, force: true }); } // Exact test-created temporary directory only.
}
const CONFIGURED = { BACKUP_S3_BUCKET: 'fixture-bucket', BACKUP_S3_PREFIX: 'fx/', AWS_ACCESS_KEY_ID: 'synthetic-id', AWS_SECRET_ACCESS_KEY: 'synthetic-secret' };
const DSN = { SENTRY_DSN: 'https://publickey@sentry.example.invalid/42' };
const envelopes = (r) => (r.curl.match(/\/envelope\//g) || []).length;

test('off-site: unconfigured means idle, no aws call, a single WARN, marker for the health check', () => {
  const r = runOffsite({ loops: 2 });
  assert.equal(r.aws, '');
  assert.equal((r.result.stdout.match(/WARN: BACKUP_S3_BUCKET/g) || []).length, 1);
  assert.equal(r.st('unconfigured'), '');
  assert.equal(r.st('last_ok'), null);
});

test('off-site: each finished dump is copied once with PutObject-only `s3 cp`; a second cycle copies nothing', () => {
  const r = runOffsite({ env: CONFIGURED, loops: 2, dumps: [DUMP(1), DUMP(2)] });
  const lines = r.aws.trim().split('\n');
  assert.equal(lines.length, 2, 'two dumps, two copies, none in the second cycle');
  assert.match(lines[0], new RegExp('^s3 cp .*backups/' + DUMP(2).replace(/\./g, '\\.') + ' s3://fixture-bucket/fx/' + DUMP(2).replace(/\./g, '\\.') + ' --only-show-errors$'), 'newest dump first');
  assert.match(lines[1], new RegExp(DUMP(1).replace(/\./g, '\\.') + ' s3://fixture-bucket/fx/' + DUMP(1).replace(/\./g, '\\.')));
  assert.doesNotMatch(r.aws, /\bsync\b|\bls\b|--delete|\brm\b|\bmv\b/, 'no ListBucket-requiring or deleting call');
  assert.deepEqual([...r.uploaded].sort(), [DUMP(1), DUMP(2)]);
  assert.equal(r.st('last_ok'), '1790000000');
  assert.equal(r.st('fails'), null);
  assert.deepEqual(r.files, [DUMP(1), DUMP(2)], 'local backups untouched');
});

test('off-site: names already recorded are skipped; names of removed dumps are forgotten', () => {
  const r = runOffsite({ env: CONFIGURED, dumps: [DUMP(1), DUMP(2)], uploaded: [DUMP(1), 'aicos_prod_20250101-000000.sql.gz'] });
  assert.equal(r.aws.trim().split('\n').length, 1);
  assert.match(r.aws, new RegExp(DUMP(2).replace(/\./g, '\\.')));
  assert.deepEqual(r.uploaded, [DUMP(1), DUMP(2)], 'the removed dump is dropped from the list, the new one recorded');
});

test('off-site: a failed copy is an ERROR, counts, alarms once a day, marks nothing, keeps local files, retries next cycle', () => {
  const r = runOffsite({ aws: 'fail', loops: 3, env: { ...CONFIGURED, ...DSN } });
  assert.match(r.result.stdout, /ERROR: off-site copy failed \(3 cycles in a row\)/);
  assert.equal(r.st('fails'), '3');
  assert.equal(r.st('last_ok'), null);
  assert.deepEqual(r.uploaded, []);
  assert.equal(r.aws.trim().split('\n').length, 3, 'one attempt per cycle');
  assert.equal(envelopes(r), 1, 'alarm on the first failure only, 900 s interval');
  assert.match(r.curl, /https:\/\/sentry\.example\.invalid\/api\/42\/envelope\//);
  assert.match(r.curl, /sentry_key=publickey,/);
  assert.match(r.curlBody, /"message":"off-site backup copy failing: 1 consecutive failed cycles"/);
  assert.match(r.curlBody, /"timestamp":1790000000/);
  assert.doesNotMatch(r.curlBody + r.curl, /fixture-bucket|synthetic-secret|synthetic-id/, 'no bucket name or key in the alarm');
  assert.deepEqual(r.files, [DUMP(1)], 'a failed copy keeps the local file');
});

test('off-site: a file that keeps failing never blocks the others (newest first); the cycle is not clean', () => {
  const oldFails = runOffsite({ env: CONFIGURED, dumps: [DUMP(1), DUMP(2)], failOn: DUMP(1) });
  assert.deepEqual(oldFails.uploaded, [DUMP(2)], 'the newest dump goes even though an older one fails');
  assert.equal(oldFails.st('fails'), '1');
  assert.equal(oldFails.st('last_ok'), null);
  const newFails = runOffsite({ env: CONFIGURED, dumps: [DUMP(1), DUMP(2)], failOn: DUMP(2) });
  assert.deepEqual(newFails.uploaded, [DUMP(1)]);
  assert.equal(newFails.st('fails'), '1');
});

test('off-site: with a daily interval every failed cycle alarms; a clean cycle clears the count', () => {
  const env = { ...CONFIGURED, ...DSN, BACKUP_OFFSITE_INTERVAL: '86400' };
  assert.equal(envelopes(runOffsite({ aws: 'fail', loops: 2, env })), 2);
  assert.equal(runOffsite({ aws: 'ok', loops: 1, env, priorFails: 2 }).st('fails'), null);
});

test('off-site: an invalid interval falls back to 900 s', () => {
  for (const bad of ['abc', '0', '']) {
    const env = { ...CONFIGURED, ...DSN, BACKUP_OFFSITE_INTERVAL: bad };
    assert.equal(envelopes(runOffsite({ aws: 'fail', loops: 2, env })), 1, 'interval "' + bad + '" behaves like 900');
  }
});

test('off-site: no Sentry DSN or no curl never stops the loop; the failure is still logged', () => {
  const a = runOffsite({ aws: 'fail', env: CONFIGURED });
  assert.equal(a.curl, ''); assert.match(a.result.stdout, /ERROR: off-site copy failed/);
  const b = runOffsite({ aws: 'fail', curl: false, env: { ...CONFIGURED, ...DSN } });
  assert.match(b.result.stdout, /WARN: no curl in this image/);
  assert.match(b.result.stdout, /ERROR: off-site copy failed/);
});

test('off-site: DSN parsing drops a legacy secret, keeps a path prefix, ignores a malformed DSN', () => {
  const legacy = runOffsite({ aws: 'fail', env: { ...CONFIGURED, SENTRY_DSN: 'https://pubkey:legacysecret@h.example.invalid/7' } });
  assert.match(legacy.curl, /sentry_key=pubkey,/);
  assert.doesNotMatch(legacy.curl + legacy.curlBody, /legacysecret/, 'a legacy secret never reaches the command line');
  const prefixed = runOffsite({ aws: 'fail', env: { ...CONFIGURED, SENTRY_DSN: 'https://k@h.example.invalid/pfx/9' } });
  assert.match(prefixed.curl, /https:\/\/h\.example\.invalid\/pfx\/api\/9\/envelope\//);
  const bad = runOffsite({ aws: 'fail', env: { ...CONFIGURED, SENTRY_DSN: 'https://k@h.example.invalid' } });
  assert.equal(bad.curl, ''); assert.match(bad.result.stdout, /ERROR: off-site copy failed/);
});

test('off-site: BACKUP_OFFSITE_TEST_ALARM sends one test event without any failure', () => {
  const r = runOffsite({ env: { ...CONFIGURED, ...DSN, BACKUP_OFFSITE_TEST_ALARM: '1' }, loops: 2 });
  assert.equal(envelopes(r), 1);
  assert.match(r.curlBody, /off-site backup alarm test \(not a failure\)/);
  assert.equal(r.st('fails'), null);
});

function runHealth({ unconfigured = false, lastOkAgeSec = null, dumpAgeHours = null, fails = 0 }) {
  const dir = mkdtempSync(join(tmpdir(), 'braavo-offsite-health-'));
  const backups = join(dir, 'backups'); const state = join(dir, 'state'); const tmp = join(dir, 'tmp');
  mkdirSync(backups); mkdirSync(state); mkdirSync(tmp);
  const now = Math.floor(Date.now() / 1000);
  if (unconfigured) writeFileSync(join(state, 'unconfigured'), '');
  if (fails) writeFileSync(join(state, 'fails'), String(fails) + '\n');
  if (lastOkAgeSec !== null) writeFileSync(join(state, 'last_ok'), String(now - lastOkAgeSec) + '\n');
  if (dumpAgeHours !== null) { const f = join(backups, DUMP(1)); writeFileSync(f, 'seed');
    const t = new Date(Date.now() - dumpAgeHours * 3600 * 1000); utimesSync(f, t, t); }
  const bin = hermetic(dir);
  symlinkSync(['/bin/', '/usr/bin/'].map((d) => d + 'date').find(existsSync), join(bin, 'date'));
  const expr = healthExpr.replaceAll('\\"', '"').replaceAll('$$', '$')
    .replaceAll('/state', state).replaceAll('/backups', backups).replaceAll('/tmp/dumpref', join(tmp, 'dumpref'));
  const result = spawnSync('/bin/bash', ['-c', expr], { encoding: 'utf8', timeout: 15000,
    env: { PATH: bin, REFSTAMP: stamp(new Date(Date.now() - 26 * 3600 * 1000)) } });
  try { assert.equal(result.error, undefined); return result.status; }
  finally { rmSync(dir, { recursive: true, force: true }); } // Exact test-created temporary directory only.
}

test('off-site health: healthy when unconfigured, or when a clean cycle AND a fresh dump exist; unhealthy otherwise', () => {
  assert.equal(runHealth({ unconfigured: true }), 0);
  assert.equal(runHealth({ lastOkAgeSec: 600, dumpAgeHours: 2 }), 0);
  assert.equal(runHealth({ lastOkAgeSec: 27 * 3600, dumpAgeHours: 2 }), 1, 'no clean cycle for 26 h');
  assert.equal(runHealth({ lastOkAgeSec: 600, dumpAgeHours: 30 }), 1, 'copier is fine but no dump for 26 h: the dump service is broken');
  assert.equal(runHealth({ lastOkAgeSec: 600 }), 1, 'no dump at all');
  assert.equal(runHealth({ dumpAgeHours: 2 }), 1, 'never completed a clean cycle');
});

test('BRA-169: a recent success cannot mask a later upload failure', () => {
  const fresh = { lastOkAgeSec: 600, dumpAgeHours: 2 };
  assert.equal(runHealth({ ...fresh, fails: 1 }), 1, 'unhealthy from the first failed cycle');
  assert.equal(runHealth({ ...fresh, fails: 2, unconfigured: true }), 0, 'idle copier ignores persisted failures');
  assert.equal(runHealth(fresh), 0, 'healthy after a clean cycle clears the failure marker');
});

test('BRA-170: the tool comes from a pinned image, nothing is installed or downloaded at start-up', () => {
  assert.match(offsiteService, /\n    image: amazon\/aws-cli:\d+\.\d+\.\d+@sha256:[0-9a-f]{64}\n/);
  for (const text of [service, offsiteService]) {
    assert.doesNotMatch(text.replace(/^\s*#.*$/gm, ''), /apk (add|update)|pip3? install|npm (i|install)|yum |dnf |apt(-get)? |curl[^\n]*\|\s*(ba)?sh|wget /);
  }
});

test('BRA-169/170: separation of duties between the dump service and the off-site copier', () => {
  assert.doesNotMatch(service, /AWS_|BACKUP_S3_|aws s3/, 'the service holding the DB password has no S3 keys');
  assert.doesNotMatch(offsiteService, /PGPASSWORD|POSTGRES_|PGHOST|depends_on/, 'the copier has no database access');
  assert.match(offsiteService, /- postgres_backup_data:\/backups:ro\n/, 'the copier sees backups read-only');
  assert.match(offsiteService, /- postgres_backup_offsite_state:\/state\n/);
  assert.match(compose, /\nvolumes:\n(?:[\s\S]*\n)?  postgres_backup_offsite_state:\n/);
  assert.match(service, /\n      postgres-backup-offsite:\n        condition: service_started\n/, 'a hand-made `up -d postgres-backup` starts the copier too');
  for (const text of [service, offsiteService]) assert.match(text, /\n    profiles:\n      - backup\n/);
  assert.match(offsiteService, /AWS_DEFAULT_REGION: \$\{BACKUP_S3_REGION:-\$\{AWS_DEFAULT_REGION:-eu-central-1\}\}/, 'BRA-172: default region is Frankfurt');
});

test('BRA-170: the pinned copier image is pre-pulled by the deploy script (it pre-pulls every `backup`-profile image before cut-over)', () => {
  const deploy = readFileSync(new URL('./deploy-platform.sh', import.meta.url), 'utf8');
  assert.match(deploy, /--profile backup config --images/, 'the deploy script lists the images of the whole backup profile');
  assert.match(offsiteService, /\n    profiles:\n      - backup\n/, 'the copier is in that profile, so its image is pulled before the cut-over');
  assert.match(offsiteService, /\n    image: amazon\/aws-cli:[^\n]*@sha256:[0-9a-f]{64}\n/);
});

test('BRA-254: the backup container memory ceiling is 384M, within sane bounds, and the other services are untouched', () => {
  const limit = service.match(/\n    deploy:\n      resources:\n        limits:\n(?:          #[^\n]*\n)*          memory: (\d+)M\n/);
  assert.ok(limit, 'the backup service has a deploy.resources.limits.memory in M');
  assert.equal(Number(limit[1]), 384);
  assert.ok(Number(limit[1]) >= 256 && Number(limit[1]) <= 1024, 'between the old limit and the postgres ceiling');
  assert.doesNotMatch(service, /reservations:/, 'a ceiling, not a reservation');
  // the other services keep their ceilings (this change touches only the backup container)
  const limitsOf = (name, next) => compose.split(`\n  ${name}:\n`)[1].split(`\n  ${next}:\n`)[0].match(/limits:\n\s+memory: (\w+)/)?.[1];
  assert.equal(limitsOf('postgres', 'redis'), '1G');
  assert.equal(limitsOf('redis', 'api'), '512M');
  assert.equal(limitsOf('api', 'ui'), '1G');
  assert.equal(limitsOf('ui', 'otel-collector'), '512M');
  assert.equal(limitsOf('otel-collector', 'postgres-backup'), '256M');
});

// BRA-197: every production service caps its Docker json-file log so a chatty container cannot fill the disk.
// Text-level parse (no YAML dependency): the shared anchor must be json-file with max-size + max-file, and every
// service block (including any added later) must reference it or carry its own bounded logging block.
const serviceBlocks = (text) => {
  const body = text.slice(text.indexOf('\nservices:\n') + '\nservices:\n'.length);
  const out = {};
  let name = null;
  for (const line of body.split('\n')) {
    const head = line.match(/^  ([a-z][a-z0-9_-]*):\s*$/);
    if (head) { name = head[1]; out[name] = ''; continue; }
    if (/^\S/.test(line)) break; // next top-level key ends the services map
    if (name) out[name] += line + '\n';
  }
  return out;
};
const boundedLogging = (text) =>
  /driver: json-file/.test(text) && /max-size: "?\d+[kmg]"?/i.test(text) && /max-file: "?[1-9]\d*"?/.test(text);
const missingLogging = (text) =>
  Object.entries(serviceBlocks(text)).filter(([, block]) => {
    const ref = /^    logging: \*default-logging\s*$/m.test(block);
    const own = /^    logging:\s*\n(?:      .*\n)+/m.test(block) && boundedLogging(block);
    return !(ref || own);
  }).map(([n]) => n);

test('BRA-197: a shared x-logging anchor defines a bounded json-file driver', () => {
  const anchor = compose.match(/^x-logging: &default-logging\n((?:  .*\n)+)/m);
  assert.ok(anchor, 'x-logging: &default-logging block at the top of the file');
  assert.ok(boundedLogging(anchor[1]), 'json-file with max-size and max-file');
});

test('BRA-197: every production service has bounded json-file logging', () => {
  const names = Object.keys(serviceBlocks(compose));
  for (const expected of ['postgres', 'redis', 'api', 'ui', 'otel-collector', 'postgres-backup']) {
    assert.ok(names.includes(expected), `${expected} is parsed as a service`);
  }
  assert.deepEqual(missingLogging(compose), [], 'services without a bounded log cap');
});

test('BRA-197: the scan flags a service added later without logging', () => {
  const extra = compose.replace('\nservices:\n', '\nservices:\n  newcomer:\n    image: example/new:1\n\n');
  assert.ok(missingLogging(extra).includes('newcomer'));
});
