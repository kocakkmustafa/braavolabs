# Repair rounds and merges: the contract (KOD-04 and KOD-13)

A repair round (KOD-04) happens on a person's computer: the CLI's agent proposes changes for a pull
request, and the person approves them. A merge record (KOD-13) is written here when GitHub reports
the merge. This is the smallest agreement that lets one name the other.

**The key is the pull request:** company, repository (`owner/name`, compared in lower case) and
number. Nothing else has to match. The two sides never wait for each other: they are joined when
somebody reads them, so a round reported after the merge is still shown.

## What the executor sends

`POST /companies/:id/repair-rounds`, once per finished round, by a signed-in member of the company:

| Field | Meaning |
|---|---|
| `version` | `repair-round.v1` |
| `roundId` | a random UUID made by the executor; sending the same round again is answered `duplicate`, other content under the same id (or another person's) is a 409 |
| `repository`, `prNumber` | the pull request |
| `headSha` | the head the round worked on |
| `cause` | `checks`, `review` or `conflict` |
| `outcome` | `edits_kept` (approved changes are in the person's checkout), `no_edits`, or `stopped` (ended by a limit, a refusal or an error) |

No text of the repository, of a check, of a remark or of the model is sent, and unknown fields are
refused. At most 200 rounds are kept per pull request (429 above).

## What the platform answers

`GET /companies/:id/deploy-health` (members; 25 records a page, `?before=<record id>` for the next):
merge and deployment records, newest first. Each carries `repairRounds` of its pull request, and
`runs`: the runs its delivery started, with their status, approvals and the agent's decision.

An agent run decides by ending its answer with a line `DEPLOY_DECISION: keep`, `watch` or
`roll_back`, optionally followed by ` - reason`. The binding is the run itself: the record names the
runs its own delivery started. The decision is shown to people; the platform does not act on it.

## What it does not prove

- A round is the member's own statement. `edits_kept` does not say that the changes were pushed or
  are part of the merge; `headSha` is the head before the round.
- A merge without rounds may still have had some: an executor that is signed out, or a platform with
  the switch off (404), reports nothing, and the round goes on without it.

Switch: `DEPLOY_HEALTH_CORRELATION` for all of it (merge records also need `TRIGGER_ORIGIN_GATE`).
