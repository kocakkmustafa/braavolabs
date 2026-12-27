# Ordered rules for connector tools (EK2-03)

A connector (MCP) tool has a mandatory floor: the issuer's baseline and restriction. A person's stored rule ("ask", "deny",
or "allow" = nothing on top) is evaluated after it and can only tighten. `deny` is stronger than `require-approval`; there is no
result that lets a call run without a person.

## Where the rules are asked

| Moment | Code | When refused |
|---|---|---|
| The tool is offered to a run | `pinRunTool` (`bindRunTools`) | the tool is not offered |
| The run asks for it, before the card | `pinRunTool` (`recheckRunTool`) | the call fails, no card |
| A client shows the card | `GET /api/v1/approvals/:id/ordered` | `effect: "deny"` |
| A person approves the card | `POST /api/v1/approvals/:id/decide` | 403 `ORDERED_RULES_REFUSED`; nothing is written, rejecting works |
| The approved call is about to be sent | `pinRunTool` (before the credential, and after the account check) | nothing is sent |

The last row is the enforcement for every channel. The reading and the decision only tell the person earlier.
`GET /api/v1/marketplace/tool-authority/ordered` gives the same verdict for a target of the caller.

## The reading of a card

`ordered-card.v1`, never cached:

- `state: "current"` with `effect`, `baseline`, `restriction`, `authorizationRevision`, `policyRevision`. A client checks for
  itself that `effect` is not weaker than `restriction`, nor `restriction` weaker than `baseline`.
- `state: "changed"`, `effect: "deny"`: the authority the card was asked under is gone or a different one. A renewed grant counts
  too (grants live five minutes at most), so an older card can never run; the run has to ask again.
- 404: switched off, not a waiting connector card, or not visible to the caller. 409: overtaken, read again.

The target comes from the scope the executor stamped on the card and from the person who started the run, never from the caller.

## The two revisions

`authorizationRevision` covers every input of one tool: person, membership, company, agent, connector, install, grant and rule.
It must stay the same from the offer to the dispatch. `policyRevision` is the epoch of the whole tenant and moves with any edit
of any agent or member. It is read again at each moment and is not pinned over the wait for a person: otherwise an unrelated edit
would end every waiting card.

An edit that commits during a reading ends that reading. It is started again from nothing, at most eight times with a short pause
(`orderedRead`); after that the caller refuses (`ORDERED_RULES_BUSY`, 503, on a decision).

## Switches

All off by default. `ENV/compose.prod.yaml` passes each of them to the API and to the worker. Turn on in this order, with the same
value in both:

1. `EXACT_ACTION_APPROVAL`, `MCP_AUTHORITY_READ`, `MCP_RUN_AUTHORITY` (with `MCP_TOOL_PREFERENCES` for stored rules)
2. `ORDERED_RULES_READ`

With `MCP_RUN_AUTHORITY` alone the decision still asks whether the permission of the card stands (`permissionStands`): a card whose
permission ended or was renewed takes no yes (the same 403), and with `APPROVALS_WAIT` its opening says `permission_over`. It stays
open for a no; nothing closes it by itself.

`ORDERED_RULES_READ` in the API alone checks the decision but not the run path. Without `MCP_RUN_AUTHORITY` no card carries a
scope, so it changes nothing. Way back: turn `ORDERED_RULES_READ` off; the run path still applies the restriction by itself.

Test with every switch on: `src/__tests__/db/ek2-03-whole-path.db.test.ts`.
