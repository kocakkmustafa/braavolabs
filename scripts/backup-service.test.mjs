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
const service = dumpPart?.split('\n\n  # Off-site copy of the backups')[0]; // the dump service only, without the next service's comment block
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
// stubbed `sleep` ends the loop). aws, curl, date and sleep are stubs; nothing
// reaches AWS, Sentry or a real backup path.
const offsiteCommand = offsiteService.match(/    entrypoint: \|\n      sh -c '\n([\s\S]*?)\n      '\n/)?.[1];
assert.ok(offsiteCommand, 'off-site copier body is extracted from the real Compose file');

function runOffsite({ aws = 'ok', loops = 1, env = {}, curl = true }) {
  const dir = mkdtempSync(join(tmpdir(), 'braavo-offsite-'));
  const bin = join(dir, 'bin'); const backups = join(dir, 'backups'); const status = join(dir, 'status');
  mkdirSync(bin); mkdirSync(backups);
  writeFileSync(join(backups, 'aicos_prod_20260908-030000.sql.gz'), 'seed');
  const exe = (name, body) => writeFileSync(join(bin, name), '#!/bin/sh\n' + body + '\n', { mode: 0o700 });
  for (const tool of ['cat', 'mkdir', 'rm']) symlinkSync(['/bin/', '/usr/bin/'].map((d) => d + tool).find(existsSync), join(bin, tool)); // hermetic PATH: no real curl/aws
  exe('aws', 'printf "%s\\n" "$*" >> "$RECORD_AWS"\n[ "$MODE" = ok ]');
  if (curl) exe('curl', 'printf "%s\\n" "$*" >> "$RECORD_CURL"\ncat >> "$RECORD_CURL_BODY"');
  exe('date', 'case "$1" in +%s) printf "1790000000\\n";; *) printf "2026-12-01T00:00:00+00:00\\n";; esac');
  exe('sleep', 'n=$(cat "$COUNT" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "$COUNT"; [ "$n" -ge "$LOOPS" ] && exit 91; exit 0');
  const body = offsiteCommand.replaceAll('$$', '$').replaceAll('/tmp/offsite', status).replaceAll('/backups', backups);
  const result = spawnSync('/bin/bash', ['-e', '-c', body], { encoding: 'utf8', timeout: 15000,
    env: { PATH: bin, MODE: aws, LOOPS: String(loops), COUNT: join(dir, 'count'),
      RECORD_AWS: join(dir, 'aws.log'), RECORD_CURL: join(dir, 'curl.log'), RECORD_CURL_BODY: join(dir, 'curl.body'), ...env } });
  const read = (f) => { try { return readFileSync(join(dir, f), 'utf8'); } catch { return ''; } };
  const out = { result, aws: read('aws.log'), curl: read('curl.log'), curlBody: read('curl.body'),
    files: readdirSync(backups) };
  const st = {};
  for (const f of ['last_ok', 'fails', 'unconfigured']) { try { st[f] = readFileSync(join(status, f), 'utf8').trim(); } catch { st[f] = null; } }
  out.status = (f) => st[f];
  try { assert.equal(result.error, undefined); assert.equal(result.status, 91, result.stderr); return out; }
  finally { rmSync(dir, { recursive: true, force: true }); } // Exact test-created temporary directory only.
}
const CONFIGURED = { BACKUP_S3_BUCKET: 'fixture-bucket', BACKUP_S3_PREFIX: 'fx/', AWS_ACCESS_KEY_ID: 'synthetic-id', AWS_SECRET_ACCESS_KEY: 'synthetic-secret' };

test('off-site: unconfigured means idle, no aws call, a single WARN, marker for the health check', () => {
  const r = runOffsite({ loops: 2 });
  assert.equal(r.aws, '');
  assert.equal((r.result.stdout.match(/WARN: BACKUP_S3_BUCKET/g) || []).length, 1);
  assert.equal(r.status('unconfigured'), '');
  assert.equal(r.status('last_ok'), null);
});

test('off-site: success syncs only completed dumps, never deletes, records last_ok', () => {
  const r = runOffsite({ env: CONFIGURED });
  assert.match(r.aws, /^s3 sync .*backups s3:\/\/fixture-bucket\/fx\/ --exclude \* --include aicos_prod_\*\.sql\.gz --only-show-errors\n$/);
  assert.doesNotMatch(r.aws, /--delete|\brm\b|\bmv\b/);
  assert.match(r.result.stdout, /off-site sync done/);
  assert.equal(r.status('last_ok'), '1790000000');
  assert.equal(r.status('fails'), null);
  assert.deepEqual(r.files, ['aicos_prod_20260908-030000.sql.gz'], 'local backups untouched');
});

test('off-site: a failed upload is an ERROR, counts, and raises one alarm (no repeat inside a day)', () => {
  const env = { ...CONFIGURED, SENTRY_DSN: 'https://publickey@sentry.example.invalid/42' };
  const r = runOffsite({ aws: 'fail', loops: 3, env });
  assert.match(r.result.stdout, /ERROR: off-site sync failed \(3 in a row\)/);
  assert.equal(r.status('fails'), '3');
  assert.equal(r.status('last_ok'), null);
  assert.equal((r.curl.match(/\/envelope\//g) || []).length, 1, 'alarm on the first failure only, 900 s interval');
  assert.match(r.curl, /https:\/\/sentry\.example\.invalid\/api\/42\/envelope\//);
  assert.match(r.curl, /sentry_key=publickey/);
  assert.match(r.curlBody, /"message":"off-site backup sync failing: 1 consecutive failures"/);
  assert.doesNotMatch(r.curlBody, /fixture-bucket|synthetic-secret|synthetic-id/, 'no bucket name or key in the alarm');
  assert.deepEqual(r.files, ['aicos_prod_20260908-030000.sql.gz'], 'a failed upload keeps the local copy');
});

test('off-site: with a daily interval every failure alarms; success clears the failure count', () => {
  const env = { ...CONFIGURED, SENTRY_DSN: 'https://k@h.example.invalid/7', BACKUP_OFFSITE_INTERVAL: '86400' };
  assert.equal((runOffsite({ aws: 'fail', loops: 2, env }).curl.match(/\/envelope\//g) || []).length, 2);
  assert.equal(runOffsite({ aws: 'ok', loops: 1, env }).status('fails'), null);
});

test('off-site: no Sentry DSN or no curl never stops the loop; the failure is still logged', () => {
  const a = runOffsite({ aws: 'fail', env: CONFIGURED });
  assert.equal(a.curl, ''); assert.match(a.result.stdout, /ERROR: off-site sync failed/);
  const b = runOffsite({ aws: 'fail', curl: false, env: { ...CONFIGURED, SENTRY_DSN: 'https://k@h.example.invalid/7' } });
  assert.match(b.result.stdout, /WARN: no curl in this image/);
  assert.match(b.result.stdout, /ERROR: off-site sync failed/);
});

test('off-site: an invalid interval falls back to 900 s', () => {
  for (const bad of ['abc', '0', '']) {
    const env = { ...CONFIGURED, SENTRY_DSN: 'https://k@h.example.invalid/7', BACKUP_OFFSITE_INTERVAL: bad };
    assert.equal((runOffsite({ aws: 'fail', loops: 2, env }).curl.match(/\/envelope\//g) || []).length, 1, 'interval "' + bad + '" behaves like 900');
  }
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
  assert.match(service, /\n      postgres-backup-offsite:\n        condition: service_started\n/, 'deploy `up -d postgres-backup` starts the copier too');
  for (const text of [service, offsiteService]) assert.match(text, /\n    profiles:\n      - backup\n/);
  assert.match(offsiteService, /healthcheck:[\s\S]*93600/, 'unhealthy after 26 h without a successful sync');
  assert.match(offsiteService, /AWS_DEFAULT_REGION: \$\{BACKUP_S3_REGION:-\$\{AWS_DEFAULT_REGION:-eu-central-1\}\}/, 'BRA-172: default region is Frankfurt');
});
