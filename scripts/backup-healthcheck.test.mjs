// BRA-192: the postgres-backup container reports healthy only while a finished dump younger than 26 h exists.
// The real healthcheck command from ENV/compose.prod.yaml runs against a temp directory; no Docker, no database.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { readFileSync } from 'node:fs';

const compose = readFileSync(new URL('../ENV/compose.prod.yaml', import.meta.url), 'utf8');
const service = compose.split('\n  postgres-backup:\n')[1]?.split('\nvolumes:\n')[0];
assert.ok(service, 'actual backup service exists');
const block = service.match(/    healthcheck:\n([\s\S]*?)\n    profiles:/)?.[1];
assert.ok(block, 'backup service declares a healthcheck');
const probe = block.match(/test: \["CMD-SHELL", "(.*)"\]/)?.[1];
assert.ok(probe, 'healthcheck is a CMD-SHELL probe');

function check(files) {
  const dir = mkdtempSync(join(tmpdir(), 'braavo-backup-health-'));
  const now = Date.now() / 1000;
  for (const [name, ageHours] of Object.entries(files)) {
    const path = join(dir, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'x');
    utimesSync(path, now - ageHours * 3600, now - ageHours * 3600);
  }
  const body = probe.replaceAll('/backups', dir);
  return spawnSync('/bin/sh', ['-c', body], { encoding: 'utf8', timeout: 10000 }).status;
}

test('declares timings that cover the first dump and tolerate one missed probe', () => {
  assert.match(block, /interval: 10m/);
  assert.match(block, /timeout: 10s/);
  assert.match(block, /retries: 2/);
  assert.match(block, /start_period: 15m/);
});

test('healthy: a verified dump from the last hours exists', () => {
  assert.equal(check({ 'aicos_prod_20260908-030000.sql.gz': 2 }), 0);
});

test('healthy: the newest dump is under 26 h old even when older ones exist', () => {
  assert.equal(check({ 'aicos_prod_a.sql.gz': 200, 'aicos_prod_b.sql.gz': 25 }), 0);
});

test('unhealthy: only dumps older than 26 h (a day of failed dumps)', () => {
  assert.equal(check({ 'aicos_prod_a.sql.gz': 27, 'aicos_prod_b.sql.gz': 50 }), 1);
});

test('unhealthy: no backup yet', () => {
  assert.equal(check({}), 1);
});

test('unhealthy: a fresh in-flight .part file or an unrelated file is not a finished dump', () => {
  assert.equal(check({ 'aicos_prod_20260908-030000.sql.gz.part.1234': 0.1, 'notes.txt': 0.1 }), 1);
});

test('unhealthy: a fresh finished-looking dump in a subdirectory does not count (maxdepth 1)', () => {
  assert.equal(check({ 'old/aicos_prod_20260908-030000.sql.gz': 0.1 }), 1);
  assert.equal(check({ 'old/aicos_prod_a.sql.gz': 0.1, 'aicos_prod_b.sql.gz': 30 }), 1);
});

// BRA-192 r2: the probe test itself must run in the "Release contract regressions" CI step.
// If the file is dropped from that step the contract goes red (ci-test-coverage only requires
// that SOME node --test step names it).
test('ci.yml runs this file in the "Release contract regressions" step', () => {
  const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8').split('\n');
  const at = ci.findIndex((line) => /^\s*- name: Release contract regressions\s*$/.test(line));
  assert.ok(at >= 0, 'the "Release contract regressions" step exists');
  const run = ci.slice(at + 1).find((line) => /^\s*(- name:|run:)/.test(line));
  assert.match(run ?? '', /^\s*run: node --test /, 'the next key of the step is its node --test run line');
  assert.ok(run.trim().split(/\s+/).includes('scripts/backup-healthcheck.test.mjs'), 'scripts/backup-healthcheck.test.mjs is passed to that step');
});
