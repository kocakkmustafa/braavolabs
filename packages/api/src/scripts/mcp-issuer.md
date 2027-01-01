# MCP binding operator

Leave MCP_AUTHORITY_READ and MCP_RUN_AUTHORITY off. This path supports only
API_KEY bearer credentials at https://api.githubcopilot.com/mcp/ with get_me
in scope. Real provider response compatibility and a controlled operator
deployment are unverified. A login, OAuth receipt or tools/list cannot enable it.

## Which runs get a connector tool

With MCP_RUN_AUTHORITY on, a step gets a connector tool only under a live binding of the person who started the run. What a step
goes without is said to the agent, in the reasoning of the step and in the activity of the run (`run.connector_withheld`,
modules/marketplace/withheld-tools.ts). All of these limits are deliberate:

| Run | Connector tools | Reason given |
|---|---|---|
| Started by a person after the switch (pipeline, planned job, Telegram), a live binding | given, each call is asked for | none |
| The same without a live binding, or a rule or the spending limit of the connector forbids the tool, or the check failed | none | `no_permission`, or `unreadable` when nothing could be read (then only the agent and the step say it, without an activity line) |
| The binding ends while the step works, or while its card waits | the call is not sent; the card takes only a no (with the switch off again a card of before may still take a yes, which then runs nothing; a card that waits without an end, APPROVALS_WAIT, takes only a no then too) | said in the step |
| Started by a schedule or a webhook | none; the members of the company also get a notice, once per pipeline in seven days | `no_person` |
| Begun before the switch, or handed to somebody else | none | `begun_before`, `starter_changed` |
| Begun under the switch, which is off again | none; start a new run | `switched_off` |
| One step run again after its run ended | none | `repeated_step` |
| Connector signed in with an account (OAuth) | none | `signed_in_connector` |
| Manager run (HIERARCHICAL) | none, with the switch or without it | nothing is said, nothing changes |

Before the switch goes on, list what it touches (ids and counts, read only):
`node packages/api/dist/scripts/connector-run-inventory.js --execute`. Schedules, webhooks and open runs are listed by id; pipelines that
people start by hand are counted only. With MCP_SPEND_PARITY on, a priced connector whose limit is used up is not offered to any run, as
before, and that is not said. With PROVIDER_SPEND_CAP and FREE_CONNECTOR_MARK on, neither is one without a limit that no administrator
marked as free; that is said (`not_free`). The API and the worker need the same values.

With the switch on, installing, testing or refreshing a connector that sends a credential works only for the address above.

## Operator

After database migration an administrator can provision the separate NOLOGIN
principal with packages/db/scripts/mcp-issuer-role.sql (psql, which includes
mcp-issuer-grants.sql). When the role already exists, run only
mcp-issuer-grants.sql after each migration that changes its privileges. Never grant this role
to application users. Only a trusted operator may enable login in an isolated
environment. Keep MCP_ISSUER_DATABASE_URL out of the API, workers and clients.
Use a verified database connection, a clean working directory without dotenv
files, and an audited operator channel. The issuer can read encrypted installation
credentials across tenants and write bindings. Restrict egress to the database
and the two fixed GitHub hosts. Never accept arbitrary forwarded requests.

Operators are designated per tenant by the database owner, never by the issuer
or the runtime: insert a row into mcp_issuer_operators (tenant_id, id,
provisioned_by) as the migration owner. Retire an operator by setting
revoked_at; never delete it. A revoked operator cannot issue or revoke, and
every live binding it granted stops applying at the next read or dispatch
recheck. Every issue and revoke appends one row to mcp_binding_grants in the
same transaction, stamped with database time. The issuer cannot choose the
ledger id or time, and cannot change or delete ledger rows. A binding applies
only while it equals the latest ledger entry for its target in every field
and does not outlive that entry.

Run the compiled packages/api/dist/scripts/mcp-issuer.js with Node. Send one
JSON object on stdin. Capture the result on stdout. Supply ENCRYPTION_KEY to
inspect or issue. Revoke requires only the dedicated database connection and a
designated operator.

1. Inspect with action "inspect" and target containing tenantId, accountId,
   companyId, agentId, installationId and toolName. Check the returned role,
   previous binding id (null initially) and sourceRevision against the intended
   assignment. Confirm the numeric GitHub user id independently.
2. Issue with action "issue", the same target, role, previous, sourceRevision,
   githubId, baseline, restriction, operator and grantRef. The operator is the
   designated id for this tenant and grantRef is the approval record for this
   exact grant (uppercase letters, digits and ._:/-), unique per tenant across
   all grants and revocations. Both are
   stored on the binding with a database-time timestamp, recorded in the
   ledger and bound into the authorization revision. Inspect shows the prior
   provenance of the latest grant or revocation. A binding applies only with a
   current operator and its exact ledger entry. Re-enabling an operator changes
   the authorization revision, so earlier pins never return. Both policy values must be "deny" or "require-approval". Retain the returned id and expiresAt in the operator
   record. Each renewal needs fresh inspection, authorization and proof.
3. Revoke with action "revoke", tenantId, bindingId, operator and a fresh
   grantRef. This records the revocation, rotates the id and
   expires the row. On conflict inspect again and reconcile the actual id.
   Do not retry an old decision against a replacement account.

The maximum normal lifetime is five minutes. An approval is still required.
A refusal or timeout gives no permission. Provider checks cannot recall an
action already sent. Test with an approved sandbox before enabling any flag.
