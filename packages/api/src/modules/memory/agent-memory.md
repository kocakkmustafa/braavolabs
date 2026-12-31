# Agent memory

A memory item belongs to one company. It is a `CANDIDATE` when it is stored, `APPROVED` after a person's review, `DEPRECATED` when it is replaced, refused or not used for 90 days. Nothing writes `APPROVED` without that review.

| Switch (off unless `true`) | Where | What it opens |
|---|---|---|
| `MEMORY_CAPTURE_ASK` | API | the web asks a person before something is remembered (`GET /memory/options` says so) |
| `MEMORY_CONSENT` | API | review of candidates |
| `MEMORY_SAVED_READ` | API | one saved item in full |
| `MEMORY_SAVED_EDIT` | API | a correction and its withdrawal; needs the two above |
| `MEMORY_EDIT_RECOVERY` | API | open corrections and the earlier version; needs the one above |
| `MEMORY_IN_PROMPT` | worker | an agent gets the approved items of its company with a step |

## Before something is remembered

`POST /memory/capture-consent` takes one yes for one item: for the exact text a person wrote, or for one tool and one kind in one run. It holds for five minutes and is used up by the first save. Without it nothing is stored. A client shows the question only where `GET /memory/options?companyId=&runId=` answers `capture: true`; `asks` names what the agents of that run could keep. That answer grants nothing, each route checks switch, role and membership again.

## What an agent gets

With `MEMORY_IN_PROMPT` a step that starts gets up to ten approved items behind the fence for foreign data. Every item gets its turn: never used comes first, then the longest unused. Together they stay within 6,000 characters; an item is never cut, one that does not fit any more is first in one of the next steps, and a longer one goes alone. An item above 10,000 characters does not come by itself, only when `recall_memory` finds it; the web says so at the item. The rights are those of the agent's own `recall_memory` call: the run was started by a member who is still in the company, and the agent lists the tool. So scheduled and webhook runs get nothing, and neither does a step with named reviewers, who did not read it. The run's activity names the items by id, never by text.

A use (here and in `recall_memory`) counts `useCount` and `lastUsedAt` and leaves `updatedAt` alone, because an open correction is bound to the version it was written for.

## The screens of the web

`packages/ui/lib/agent-memory` holds the steps without a screen, `packages/ui/components/memory` draws them. A company page shows only what `GET /memory/options` opens; while nothing is open it is the page it was before. Every change needs a second press on a screen with the exact text. A button of an earlier state and an answer that comes after the person has left do nothing, and no decision is sent a second time by itself. The steps of a correction are the ones of the phone (its `lib/memoryEdit.ts`), so both change together.

Refusals with a code the screens have a sentence for: `MEMORY_USE_REQUIRED` (no finished runs of two companies have used the item yet) and `MEMORY_EDIT_PENDING`.
