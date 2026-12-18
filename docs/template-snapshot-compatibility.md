# Company template compatibility (BRA-367)

The catalog version identifies a publisher release. It cannot select the snapshot decoder.
The JSON schema marker is independent of the database schema and of CLI local storage.

| Stored snapshot | Detail and new publications | Install and moderation |
| --- | --- | --- |
| Marker absent (legacy) | Validate, sanitize and emit numeric schemaVersion 1 | Apply the same v1 checks |
| Numeric schemaVersion 1 | Revalidate and reproject as v1 | Apply the same v1 checks |
| Other marker, including null or a string | Reject with 400 on read | Reject review or install before writes |

Upgrade is lazy. Reads never backfill rows or change a pending revision. Publication writes
the projected v1 shape. Manager and step references, schedules, approval gates and tool
policy still apply. Installation creates disabled drafts. Sanitized data cannot restore
discarded prompts, memory or bindings.

For GET /marketplace/templates/:slug/review only, return the validated marker as
snapshotSchemaVersion on the response envelope. Keep the nested snapshot in its original
strict shape. Previous desktop builds ignore new envelope metadata. New builds accept
absence or numeric 1 and recheck the review before approval. A change during review
requires a fresh preview. Mobile and CLI do not consume this endpoint or the detail
snapshot. CLI local SQLite migrations remain independent.

## Rollout and rollback

Either component can upgrade first. To roll back the API, restore the previous DGR-01
reader. Its projection ignores the additive v1 marker and preserves the same definition
fields. No SQL or row rewrite is required. Desktop can roll back independently because
the moderation envelope retains the old nested shape. For a legacy JSON consumer,
validate and project first, then omit only the v1 marker as the moderation route does.
Never remove a marker from unknown input to force compatibility.

Before introducing a new incompatible version, ship compatible readers first and retain
a tested reverse projection or backup. Block rollback to readers that ignore markers
while incompatible rows exist. This contract covers only legacy and v1.
