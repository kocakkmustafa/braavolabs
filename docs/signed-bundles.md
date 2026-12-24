# Signed packages (EK3-06)

A micro-app package (agents, jobs, requested connections, skills and plugins) that carries the registry's signature, and the one way to apply it. Off (404) until `SIGNED_BUNDLES=true`; without a registry key the addresses answer 503.

| Address | Who | What |
|---|---|---|
| `POST /api/v1/export/:companyId/micro-app/signed` | a member of the company | the same package as `POST …/micro-app`, as `{signedBundle, signature}` |
| `POST /api/v1/export/micro-app/apply` | who may manage connectors (administrator) | `{signedBundle, signature, confirm: true, bindings?}` creates a draft company |

`signedBundle` is the exact signed text: `{version: 1, kind: "micro-app-bundle", issuedAt, manifest}`. `kind`, and the missing name and hash at the top, keep it from being read as a manifest, a catalog, a revocation list or a run statement, which the same key signs. The signature says that Braavolabs exported exactly this text. It is no review of the content.

What apply enforces:

- Only the current registry key counts. After a key change (`docs/skill-registry-key-change.md`) an older package has to be exported again.
- An agent gets the tools that the package names for it, each checked against the installer's role and plan like a tool that is typed in by hand. A package that names a connector tool on an agent is refused.
- A connector tool reaches an agent only through `bindings` (`[{agent, tools: ["mcp_<connector>_<tool>"]}]`), only when the package asked for that provider and scope, and only when the organization has it enabled. One tool outside refuses the whole request.
- Each skill has to be released, signed, clean in the scan and not revoked, and its signed permissions may not go beyond what the package says. It is not installed here: the command line does that, with its own approval.
- A package with plugins is refused: no registry could prove one.
- Every step waits for an approval and every job is off. Instructions never travel; they are written again.

Afterwards the company belongs to the installer: an administrator can give its agents other tools through the usual screens. A refusal creates nothing. The receipt is `bundle.apply` in the activity log, with the hash of the signed text.

Client: `docs/signed-bundles.md` in the command line's repository.
