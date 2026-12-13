# External automation connections: https only (BRA-093)

Scope: the n8n, Make and generic-webhook adapters (`packages/api/src/modules/external/`). They send the tenant's API key or webhook secret to the URL the tenant typed in. Before BRA-093 that URL could be `http://`, so the key could travel unencrypted to a public server. From the release that contains this change, only `https://` is accepted.

## What changed
- `assertPublicUrl` (create-connection check and every adapter call) refuses `http://` with:
  `Plain http:// is not allowed for automation connections (the API key would travel unencrypted). Delete this connection and add it again with an https:// URL.`
- `externalFetch` re-checks the scheme itself, so no adapter can reach a socket with plain http even if a caller skipped `assertPublicUrl`.
- Redirects were already same-origin only (`lib/ssrf.ts`), so an https URL cannot be redirected to http.
- Local development only: `EXTERNAL_ALLOW_INSECURE_HTTP=true` also allows `http://` to a **loopback** host (`localhost`, `127.0.0.1`, `[::1]`). Private-network, link-local, metadata and public hosts over http stay refused whatever the flag says. Only the literal `true` counts. The flag is not passed by `ENV/compose.prod.yaml`, so it is unset in production; do not add it there.

## Existing connections saved with http://
- There is no automatic rewrite and no migration: a stored `http://` base URL is not changed.
- On the next poll the adapter refuses it before any request is made (the key is not sent), the connection goes to `ERROR` and `lastError` carries the message above, so the card in the app tells the user what to do. The poller keeps running for all other connections.
- There is no edit endpoint for `baseUrl`: the user deletes the connection and adds it again with an `https://` URL (the same API key works).
- Plain-http automation servers on a private network (e.g. an n8n on a LAN address) were already refused by the SSRF guard; nothing changes for them.

## Who is affected (read-only check, run by the owner of production access)
Count and list the affected rows without reading any credential column:

```sql
SELECT id, tenant_id, platform, label, status
FROM external_connections
WHERE btrim(base_url, E' \t\r\n') ILIKE 'http://%';
```

This runbook and the change itself touch no data and run no query. Running the SELECT on production is a live action that needs Orchestration approval; the output contains tenant identifiers, so keep it out of public places. If rows exist, tell the tenants (in-app `lastError` already does) before or at the release; the keys of those connections have been sent unencrypted in the past, so recommend rotating them after the switch to https.

## Rollback
Revert the change on `main` and release a new tag (see `deploy-rollback.md`, section 3: rollback is a revert plus a new release). Reverting re-opens plain http for automation connections.

## Tests
`packages/api/src/modules/external/__tests__/https-required.test.ts` (hermetic: DNS and transports mocked): http refused before DNS or socket for every adapter entry point, `externalFetch` scheme re-check, flag semantics (only `true`; loopback only; private/metadata/public/look-alike hosts and https-to-loopback still refused; no cross-origin redirect from the allowed local origin).
