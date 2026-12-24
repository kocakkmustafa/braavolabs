# Signed packages (EK3-06)

A micro-app package (agents, jobs, requested connections, skills and plugins) that carries the registry's signature, and the one way to apply it. Off (404) until `SIGNED_BUNDLES=true`; without a registry key the addresses answer 503.

| Address | Who | What |
|---|---|---|
| `POST /api/v1/export/:companyId/micro-app/signed` | a member of the company | the same package as `POST …/micro-app`, as `{signedBundle, signature}` |
| `POST /api/v1/export/micro-app/apply` | who may manage connectors (administrator) | `{signedBundle, signature, confirm: true, bindings?}` creates a draft company |

`signedBundle` is the exact signed text: `{version: 1, kind: "micro-app-bundle", issuedAt, steps, manifest}`; `steps` holds the agent and the order of each step, which the manifest lacks. `kind`, and the missing name and hash at the top, keep it from being read as a manifest, a catalog, a revocation list or a run statement, which the same key signs. The signature says that Braavolabs exported exactly this text. It is no review of the content.

Export refuses (409 `bundle_not_portable`) what a package would lose or nobody could apply: a playbook (its spending limit does not travel), a step with a milestone or an approval before its stage, more than 50 jobs or 100 steps, two agents that a step cannot tell apart, a tool that no longer exists or costs money per call, plugins, a name that the command line takes for a secret. Left out without a refusal: instructions, descriptions, step risks, connector tools of the agents, schedule failure thresholds and ordered approvers; a name that is not a plain label becomes `Agent-1` or `Pipeline-1`. Whether a skill is released is checked when the package is applied.

What apply enforces:

- Only the current registry key counts. After a key change (`docs/skill-registry-key-change.md`) an older package has to be exported again.
- An agent gets the tools that the package names for it, each checked against the installer's role and plan like a tool that is typed in by hand. A package that names a connector tool on an agent is refused.
- A connector tool reaches an agent only through `bindings` (`[{agent, tools: ["mcp_<connector>_<tool>"]}]`), only when the package asked for that provider and scope, and only when the organization has it enabled. One tool outside refuses the whole request.
- Each skill has to be released, signed, clean in the scan and not revoked, and its signed permissions may not go beyond what the package says. It is not installed here: the command line does that, with its own approval.
- A package with plugins is refused: no registry could prove one.
- Every job is off, so nothing starts by itself; a person can still run one by hand.
- Every step is marked `needsApproval`. The mark is enforced only with `STEP_APPROVAL_GATE=true`; without it, only the approvals of the single tools remain. With it, a hierarchical job that has steps is refused when it is run, because that runner cannot hold a step.
- Instructions never travel. They are written again before a job is run.

Afterwards the company belongs to the installer: an administrator can give its agents other tools through the usual screens. A refusal creates nothing. A package has no end date and cannot be withdrawn alone: it stops being valid when the registry key changes or one of its skills is revoked. The receipt is `bundle.apply` in the activity log, with the hash of the signed text.

Client: `docs/signed-bundles.md` in the command line's repository.
