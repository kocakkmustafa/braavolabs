# MCP binding operator

Leave MCP_AUTHORITY_READ and MCP_RUN_AUTHORITY off. This path supports only
API_KEY bearer credentials at https://api.githubcopilot.com/mcp/ with get_me
in scope. Real provider response compatibility and a controlled operator
deployment are unverified. A login, OAuth receipt or tools/list cannot enable it.

After database migration an administrator can provision the separate NOLOGIN
principal with packages/db/scripts/mcp-issuer-role.sql. Never grant this role
to application users. Only a trusted operator may enable login in an isolated
environment. Keep MCP_ISSUER_DATABASE_URL out of the API, workers and clients.
Use a verified database connection, a clean working directory without dotenv
files, and an audited operator channel. The issuer can read encrypted installation
credentials across tenants and write bindings. Restrict egress to the database
and the two fixed GitHub hosts. Never accept arbitrary forwarded requests.

Run the compiled packages/api/dist/scripts/mcp-issuer.js with Node. Send one
JSON object on stdin. Capture the result on stdout. Supply ENCRYPTION_KEY to
inspect or issue. Revoke requires only the dedicated database connection.

1. Inspect with action "inspect" and target containing tenantId, accountId,
   companyId, agentId, installationId and toolName. Check the returned role,
   previous binding id (null initially) and sourceRevision against the intended
   assignment. Confirm the numeric GitHub user id independently.
2. Issue with action "issue", the same target, role, previous, sourceRevision,
   githubId, baseline, restriction, operator and grantRef. The operator is
   the named person or role that approves the grant (lowercase id) and grantRef
   is the approval record for this exact grant. Both are stored with a
   database-time grant timestamp and bound into the authorization revision.
   A renewal must carry a new grantRef. Inspect shows the prior grant's
   provenance. A binding without provenance never grants anything. Both policy values must be "deny" or
   "require-approval". Retain the returned id and expiresAt in the operator
   record. Each renewal needs fresh inspection, authorization and proof.
3. Revoke with action "revoke", tenantId and bindingId. This rotates the id and
   expires the row. On conflict inspect again and reconcile the actual id.
   Do not retry an old decision against a replacement account.

The maximum normal lifetime is five minutes. An approval is still required.
A refusal or timeout gives no permission. Provider checks cannot recall an
action already sent. Test with an approved sandbox before enabling any flag.
