// BRA-191: third-party images in the Compose files are pinned by digest, not by a movable tag.
// The application images (api, ui) are exempt: the deploy script overrides them with the digest it just built.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const files = ['compose.yaml', 'compose.prod.yaml'];
const images = new Map(); // file -> [image refs]
for (const file of files) {
  const text = readFileSync(new URL(`../ENV/${file}`, import.meta.url), 'utf8');
  images.set(file, [...text.matchAll(/^\s+image:\s*(\S+)\s*$/gm)].map((m) => m[1]));
}
const APP_IMAGE = /^ghcr\.io\/kocakkmustafa\/braavolabs\/(api|ui):\$\{IMAGE_TAG:-latest\}$/;
const PINNED = /^[a-z0-9./-]+:[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}$/;

test('every non-application image is name:tag@sha256:<64 hex>', () => {
  for (const [file, refs] of images) {
    assert.ok(refs.length > 0, `${file} declares images`);
    for (const ref of refs) {
      if (APP_IMAGE.test(ref)) continue;
      assert.match(ref, PINNED, `${file}: ${ref} must be pinned by digest`);
    }
  }
});

test('the same image carries the same digest in both Compose files', () => {
  const byName = new Map();
  for (const [file, refs] of images) {
    for (const ref of refs) {
      if (APP_IMAGE.test(ref)) continue;
      const [name, digest] = ref.split('@');
      if (byName.has(name)) assert.equal(byName.get(name), digest, `${file}: ${name} digest drifted`);
      else byName.set(name, digest);
    }
  }
  assert.ok(byName.has('pgvector/pgvector:pg16') && byName.has('redis:7-alpine'));
});

test('the four images named in BRA-191 are all pinned in the production file', () => {
  const prod = images.get('compose.prod.yaml');
  for (const name of ['pgvector/pgvector:pg16', 'redis:7-alpine', 'postgres:16-alpine', 'otel/opentelemetry-collector-contrib:latest']) {
    assert.ok(prod.some((ref) => ref.startsWith(`${name}@sha256:`)), `${name} pinned`);
  }
});
