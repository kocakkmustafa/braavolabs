import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import test from 'node:test';

const compose = readFileSync(new URL('../ENV/compose.prod.yaml', import.meta.url), 'utf8');
const service = compose.split('\n  postgres-backup:\n')[1]?.split('\nvolumes:\n')[0];
assert.ok(service, 'actual backup service exists');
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
      assert.equal(events, 'rename\nupload\n', 'publish final name before uploading');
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
