# The curated skill catalog (EK3-03, ENT-02)

`GET /api/v1/skills/catalog` answers a list signed with the registry key: `{version, kind: "skill-catalog", issuedAt, count, skills}`. It is off (404) until `SKILL_STORE=true`. The same key also signs manifests, the revocation list and statements about runs; the fields `kind` and `skills` keep these texts apart.

## What is in it

There is no hand-written list. The catalog is the newest approved version of every skill of an official or verified publisher, if it passes the same checks as all others at the time of the request:

| Check | Otherwise it stays out as |
|---|---|
| plain release number, publisher active, not revoked by version or by content | "name or version is not a plain release", "the publisher is suspended", "revoked" |
| the registry's signature verifies and covers exactly this package | "the registry's signature is missing or does not verify", "the package is not what was signed" |
| a person approved this version; automatic approvals stay out | "approved automatically; a person has not looked at this version" |
| signed with the level OFFICIAL or VERIFIED | "signed for a publisher that is not verified" |
| today's security scan does not refuse it | "today's security scan refuses it" |
| `license:` in SKILL.md is Apache-2.0, BSD-2-Clause, BSD-3-Clause, CC-BY-4.0, CC0-1.0, ISC or MIT | "SKILL.md names no licence", "the licence is not on the list" |
| `catalog.json` in the package is exactly `{"access":"free","sourceRef":"<40 hex>","sourceRepo":"<owner>/<repo>"}` | "catalog.json does not name the source repository and commit" |
| `sourceRepo` is the repository the version was published from | "catalog.json names another repository than the one it was published from" |

`sourceRef` is the commit the content was taken from. It is the publisher's own statement, checked by the person who approves; the registry does not fetch it.

A clean update of a verified publisher is released automatically and can be installed, but it stays out of the catalog until a person approves it. `GET /api/v1/skills/admin/queue` lists the newest release of each such skill under `unconfirmed` (at most 100; `moreUnconfirmed` says that there are more), and shows for every version its licence, the declared source and whether that is the repository it was published from. `POST /skills/<name>/versions/<version>/approve` confirms them; the signature does not change.

If the newest version fails or was revoked, an older one does not take its place ("revoked"). More than 500 skills in the catalog, or more than 5000 to look through: 503 for the list and for the report, never a shortened one; a failure is kept for a minute. The list is kept for five minutes; an approval, a revocation and a change of a publisher renew it at once on that server.

`GET /api/v1/skills/admin/catalog` (platform administrators, also with the switch off) shows both sides: `skills` and `excluded` with the reasons.

## Reading versions that are not offered

Two addresses, both there only with `SKILL_STORE=true` (404 otherwise), change nothing and count no download:

- `GET /api/v1/skills/publisher/versions?after=`: the signed-in publisher's own versions in every state, newest first, a hundred at a time: `{publisher: {handle, verified, status} | null, versions: [{name, version, state, sha256, publishedAt, findings, reasonFrom, reason}], next}`. `next` is the value for `after`, or `null` on the last page. Somebody who is no publisher gets `publisher: null` and an empty list.
- `GET /api/v1/skills/admin/skills/<name>/versions/<version>` (platform administrators): one version in any state: `{name, version, state, sha256, size, publishedAt, publisher, sourceRepo, sourceRef, license, declaredSource, sourceMatches, findings, reasonFrom, reason, files: [{path, content}]}`. Files that do not fit the digest are refused (409).

`reasonFrom` is `scan` (refused when it was published; `reason` joins the findings that refused it), `reviewer` (rejected by a person; `reason` is "reason not kept"), `revocation` (`reason` as in the public revocation list, or `null`), or `null` for a version that waits or is approved.

## Today

No skill has been released and signed yet: the registry has no key before the founder's key steps (`skill-registry-key-change.md`), and no package is delivered with the product. So the catalog is empty, and an empty signed list is what the address would answer.

## The command line

`braavo skills store`, with `BRAAVO_SKILL_STORE=1` and a build with a registry key: `docs/skill-catalog.md` in its repository.
