# The skill registry key: recovery copy and key change (EK3-01)

The registry signs with one ed25519 key. The command line trusts two public keys that are built into it: the **active** one, and a **standby** whose private half is kept offline. Nothing here is on by itself: without `SKILL_REGISTRY_ROTATION` the server behaves as before, and a command line without built-in keys asks for nothing.

## A recovery copy

`pnpm --filter @ai-company-os/api skill-registry:recovery copy --key <private.pem> --out <copy.json>`

writes an encrypted file and shows a recovery code once. The code is random (136 bits), so it needs no strength rule; it is typed back from paper before the file is written, so a wrong note is noticed at once. File and code are useless without each other. `prove` opens the copy, checks that it holds the named public key and signs a random challenge, and shows only the public key. `restore` writes the private key back. `rehearse` runs all of it with throw-away keys in memory.

| Way of keeping a second copy | Protects against | Does not protect against |
|---|---|---|
| **Encrypted file in one place, code on paper in another (chosen)** | loss or theft of the computer, of the file or of the paper, one at a time | losing both; somebody finding both |
| Printed private key | loss of the computer | anybody who finds the paper has the key |
| Split into three shares, two restore it | loss or theft of any one share | needs trusted holders and one more tool on the recovery computer; can be added later by splitting the code |

The code is never an argument, never in the environment and never in a file; the tool refuses to run without a terminal. Key text in memory is not protected from other software running as the same user: use a trusted computer.

## Changing the key

1. `skill-registry:recovery change --from <active public key> --file <copy of the standby> --out rotation.json` signs the statement `{version, kind, from, to, issuedAt}` **with the standby key**. A stolen active key can neither make nor stop it.
2. On the server, in one restart: `SKILL_REGISTRY_PRIVATE_KEY` becomes the standby key and `SKILL_REGISTRY_ROTATION` the printed base64 value. Both or neither: with only one of them the registry answers 503 and says so in its log.
3. `GET /api/v1/skills/key-rotation` now returns the statement. The command line and its daemon read it before they use the registry, check it against their two built-in keys and from then on trust only the standby.
4. Packages approved before the change stay installable: the server signs the same manifest bytes with the current key when it hands them out. The stored row is not changed.
5. The next release of the command line builds in the standby as active and a new standby. It ignores the old statement.

If the active key was stolen, first check the approved versions in the database: step 4 trusts the rows of the registry, not the old signature alone.
