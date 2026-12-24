# Managed agent decisions (ENT-11)

On a managed computer a coding agent that runs under Braavolabs may do what needs a person's yes only when an administrator of the organization said so. The yes is a statement signed by the platform. The local daemon alone, the person at the computer and the paired phone can only say no.

Off (404) until `MANAGED_AGENT_DECISIONS=true`; without a registry key the address answers 503. Nothing else changes when it is switched on: a computer is managed only when its own setting says so (`docs/managed-agents.md` in the command line's repository).

## The address

`POST /api/v1/approvals/managed/sign` · signed-in administrator or owner (`approval:decide`, read again from the database) · 30 a minute for each person.

| Field | Meaning |
|---|---|
| `requestId` | the question, `ap_<uuid>` |
| `actionHash` | sha256 of the action that the administrator was shown |
| `challenge` | 32 random bytes that the asking computer made for this one question, base64url |

The answer is `{signedDecision, signature}`. `signedDecision` is the exact signed text:

`{version: 1, kind: "managed-agent-decision", organization, person, requestId, actionHash, challenge, decision: "allow", issuedAt}`

Keys are sorted, the signature is ed25519 with the registry key. `kind` keeps it apart from everything else that this key signs. Only a yes is signed; a no needs no signature.

## What the computer checks

The signature with the key built into the command line (or the key that replaced it, `docs/skill-registry-key-change.md`), `version`, `kind`, `decision`, its own organization, and that request, hash and challenge are those of the question that is waiting. The question is closed by its first answer, so a statement works once. No clock is compared: the challenge exists only while the question waits, at most ten minutes, and is lost when the daemon restarts.

## Receipt

One line `managed-agent.allow` in the activity log of the organization: who, which question, the hash. If the line cannot be written, no signature is given out. The platform never receives the command, the folder or the file names, so it cannot show them later.

## What this does not protect against

- Who controls the computer can start another daemon that is not managed, change the program, or use the saved sign-in of an administrator on that computer. This is a rule for people and agents who use Braavolabs as installed, not a lock against the owner of the machine.
- What the agent's own rules allow without a question, for example reading inside its folder, is not asked and not signed.
- The signature says that an administrator agreed to this action. It does not say that the action is harmless.
