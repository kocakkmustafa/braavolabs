# Agent memory

A memory item belongs to one company. It is a `CANDIDATE` when it is stored, `APPROVED` after a person's review, `DEPRECATED` when it is replaced, refused or not used for 90 days. Nothing writes `APPROVED` without that review.

| Switch (off unless `true`) | Where | What it opens |
|---|---|---|
| `MEMORY_CAPTURE_ASK` | API | the web asks a person before something is remembered (`GET /memory/options` says so); needs `MEMORY_CONSENT` and `MEMORY_SAVED_READ` first, without them what is stored can be neither decided nor opened in full |
| `MEMORY_CONSENT` | API | review of candidates |
| `MEMORY_SAVED_READ` | API | one saved item in full |
| `MEMORY_SAVED_EDIT` | API | a correction and its withdrawal; needs the two above |
| `MEMORY_EDIT_RECOVERY` | API | open corrections and the earlier version; needs the one above |
| `MEMORY_ROLE_LIMIT` | API | which agent roles read an item; needs `MEMORY_SAVED_READ` |
| `MEMORY_IN_PROMPT` | API and worker, same value | an agent gets the approved items of its company with a step; needs `MEMORY_CONSENT`, without it nothing is ever approved |

## Before something is remembered

`POST /memory/capture-consent` takes one yes for one item: for the exact text a person wrote, or for one tool and one kind in one run. It holds for five minutes and is used up by the first save. Without it nothing is stored. A client shows the question only where `GET /memory/options?companyId=&runId=` answers `capture: true`; `asks` names what the agents of that run could keep. That answer grants nothing, each route checks switch, role and membership again.

## What an agent gets

With `MEMORY_IN_PROMPT` a step that starts gets up to ten approved items behind the fence for foreign data. Every item gets its turn: never used comes first, then the longest unused. Together they stay within 6,000 characters; an item is never cut, one that does not fit any more is first in one of the next steps, and a longer one goes alone. An item above 10,000 characters does not come by itself, only when `recall_memory` finds it; the web says so at the item. The rights are those of the agent's own `recall_memory` call: the run was started by a member who is still in the company, and the agent lists the tool. So scheduled and webhook runs get nothing, and neither does a step with named reviewers, who did not read it. The run's activity names the items by id, never by text.

A use (here and in `recall_memory`) counts `useCount` and `lastUsedAt` and leaves `updatedAt` alone, because an open correction is bound to the version it was written for.

## Which agents read an item

An item without a limit is for every agent role of its company. One with a limit is only for the roles it names, letter for letter, and with none named for no agent. `withMemoryTool` in `access.ts` gives every use by an agent the share of its role, taken from the agent of the running step: `recall_memory`, `knowledge_base_search`, the memory that comes with a step, and `consolidate_memories`, which retires only items of that share. An agent is not told that there is more. `POST /memory/search` takes `agentRole` and answers with that share in its three modes, so a person can see what a role would find.

An owner of the company who is also owner or admin of the workspace sets it: `GET /memory/:id/roles?companyId=` answers `roles` (`null` is every role) and `companyRoles`, `POST /memory/:id/roles` takes `from`, what the person saw, and `to`. A choice made meanwhile answers 409. A role that no agent of the company has is refused, unless it already stands in the limit. A change is written to the activity log with the roles, never with the text.

- The switch opens the setting only. A stored limit holds with the switch off.
- A correction and a return to an earlier version have the roles of the entry, also when these change while it waits. `updatedAt` stays, because the text is the same.
- A correction, an approval and a change of roles lock the waiting correction first, then its entry (`lockEntry` in `edit.ts`).
- A waiting entry can be limited before it is allowed. A page does not take a yes for it while a choice of its roles is open. What an agent stores has no limit until a person sets one.
- The limit is for agents. Members of the company read every saved item, as before.
- It is about the item, not about what an agent writes from it: the next step of a run reads the output of the step before.
- A role is the text in the agent's `role`. Who renames it changes what the agent reads.
- An older server does not know the limit: before one runs again, limited items have to be retired or the limits taken back.

## The screens of the web

`packages/ui/lib/agent-memory` holds the steps without a screen, `packages/ui/components/memory` draws them. A company page shows only what `GET /memory/options` opens; while nothing is open it is the page it was before. Every change needs a second press on a screen with the exact text. A button of an earlier state and an answer that comes after the person has left do nothing, and no decision is sent a second time by itself. The steps of a correction are the ones of the phone (its `lib/memoryEdit.ts`), so both change together.

While a choice of agent roles is open beside an entry, nothing that closes the entry is pressed: not the yes to a waiting one, and not the decision about a correction. While that decision is on its way, no choice is opened.

The question of a run stands last on its page and keeps its height until the page is left, so no button of the run moves when it comes, changes or ends. Nothing may be put under it; `RunMemorySign`, in the free edge at the top of the page, leads to it. Its one button turns between the yes and taking it back: it takes no press for a second after it has turned or moved, and a held Enter is one press. A look at the questions that has no answer ends none and is made again.

Refusals with a code the screens have a sentence for: `MEMORY_USE_REQUIRED` (no finished runs of two companies have used the item yet) and `MEMORY_EDIT_PENDING`.
