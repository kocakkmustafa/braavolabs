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

1. `skill-registry:recovery change --from <active public key> --file <copy of the standby> --out rotation.json` signs the statement `{version, kind, from, to, issuedAt}` **with the standby key**. A stolen active key cannot make it.
2. On the server, in one restart: `SKILL_REGISTRY_PRIVATE_KEY` becomes the standby key and `SKILL_REGISTRY_ROTATION` the printed base64 value. Both or neither. With only the statement the registry answers 503, signs nothing and says so in its log. With only the key the server cannot notice it: every client refuses its signatures. So check step 3 at once.
3. `GET /api/v1/skills/key-rotation` must now answer 200 with the statement (404: the value is missing). The command line and its daemon read it before they use the registry, check it against their two built-in keys and from then on trust only the standby.
4. Packages approved before the change stay installable: the server signs the same manifest bytes with the current key when it hands them out. The stored row is not changed.
5. The next release of the command line builds in the standby as active and a new standby. It ignores the old statement. Keep the value set as long as rows signed by the retired key exist. Before a second change those rows have to be signed again in the database: the server follows one change at a time.

Order of releases: the server with this code first, then a command line with two built-in keys.

The statement reaches a client only through the server. Somebody who holds the active key **and** controls the server or its connection can hide it from clients that have not read it yet. So after a theft a release of the command line with new built-in keys follows at once; the published statement only shortens the time until then.

If the active key was stolen, first check the approved versions in the database: step 4 trusts the rows of the registry, not the old signature alone.
