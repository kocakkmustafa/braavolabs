# Sealed relay frames (ONY-15)

Status: first increment, behind `RELAY_SEALED_ENVELOPE` (default OFF). Code: `packages/api/src/modules/relay/sealed.ts`.

## Goal
Private content passes between a local session (desktop or CLI) and the owner's paired phones as ciphertext. The relay stores and forwards it but cannot decrypt it. The relay never holds a private key.

## Keys
- **Identity:** the ES256 (P-256) device key from ONY-03 pairing. Peers trust each other's identity key through the owner-approved pairing.
- **Agreement:** a fresh X25519 key for each session and epoch. It is published with a binding, an ES256 signature (IEEE P1363, base64url) over
  `braavo.relay.agreement.v1\n<keyId>\n<agreementPub>\n<sessionId>\n<epoch>`.
  A peer that cannot verify the binding against the identity key it trusts rejects the key.
- **Content key:** 32 random bytes per epoch, chosen by the host. It is wrapped once for each paired phone:
  `kek = HKDF-SHA256(X25519(mine, theirs), salt = sessionId, info = wrapContext)`, then
  `AES-256-GCM(kek, nonce, contentKey, aad = wrapContext)`.
  `wrapContext` is `braavo.relay.sealed.v1/wrap\n<epoch>\n<senderKeyId>\n<recipientKeyId>`.
- **Command key:** each phone encrypts its commands to the host with a pairwise key, `HKDF-SHA256(X25519(phone, host), salt = sessionId, info = "braavo.relay.sealed.v1/commands\n<epoch>\n<phoneKeyId>\n<hostKeyId>")`. The host therefore knows which verified phone sent each command, and one phone cannot pose as another.
- **Frame:** `AES-256-GCM(key, random 12-byte nonce, JSON(inner), aad = frameContext)`. Events use the epoch content key and commands use the sender's command key. `frameContext` is `braavo.relay.sealed.v1/frame\n<sessionId>\n<events|commands>\n<epoch>\n<kid>\n<ctr>`, where `kid` is the sender's key id.
- **Inner value:** after decrypting, the receiver checks the inner value with the existing schemas. Only content may travel sealed: commands must be `steer`; events must not be `approval-request` or `status`. Approve, reject, kill, lifecycle and approval routing stay as cleartext frames, so the server keeps recording and enforcing them.
- **Replay and revocation on receipt:** `ctr` starts at 1 for each epoch and sender and must rise. A receiver rejects every frame from an epoch older than its own current epoch: the host's from the moment it rotates, the phone's once it has opened the newest key frame. A revoked phone therefore cannot keep writing with its old key, even before another phone writes. A command in flight across a rotation is lost and must be sent again in the new epoch; the relay's 202 confirms buffering, not end-to-end receipt. A sender that loses its counter (for example after an app restart) must not start again at 1: it re-announces and the host starts a new epoch.
- **Trust:** a peer's agreement key is used only when its binding verifies against the device key trusted from pairing for that exact key id. A key frame the relay injects or alters fails this check.
- **Residual (v1):** every phone of the epoch holds the content key. One of the owner's own paired phones could therefore forge a host event to another of the owner's phones. Events signed by the host are a later step.

## Wire frames
- `{"type":"sealed","v":1,"suite":"X25519-HKDF-SHA256-A256GCM","epoch","kid","ctr","nonce","ct"}`, in both directions. A command's `ct` is limited to 22,000 characters.
- `{"type":"sealed-key","v":1,"suite",...,"epoch","sender":{"keyId","agreementPub","binding"},"wraps":[{"keyId","nonce","ct"}]}`. The host sends it with up to 8 wraps. A companion sends it as a command with no wraps, to announce its own agreement key.

The schemas are strict, so any extra field is rejected and readable text cannot ride along next to the ciphertext. The relay re-serializes the parsed frame with its usual envelope (`sessionId`, `seq`, `ts`) added; clients remove those fields before strict parsing. It does not redact, decode or parse `ct`, which reaches the receiver unchanged. Companion event streams and polls, and the host command stream, deliver sealed frames only on opt-in (`include=sealed`) and only while the flag is on. A lost key frame or command returns 503 so the sender can retry; a key frame may already be buffered when 503 is returned, so a retry must resend the identical frame (same content key and wraps); a lost content event is best effort, like plaintext events. A sealed frame is never a Stop or an approval the server acts on: `kill`, `status` and approval routing ids stay as cleartext control frames.

## What the server still sees
Tenant, user, session, surface, direction, `seq`, `ts`, frame type, epoch, counter, sizes, key ids, public agreement keys and bindings, and the cleartext control frames.

## Rotation and revocation
The host starts a new epoch when a phone is revoked or paired, when the host restarts, and after a bound. It wraps the new key only for phones that are still paired. A revoked phone cannot open frames from later epochs.

## Contract vectors
`packages/api/src/modules/relay/__tests__/sealed-v1.json`. The client reference is `__tests__/sealed-reference.ts`, which is test-only. Every client must reproduce the agreement keys, the key-encryption key, the command key, the wrap and both frames byte for byte, and must verify both bindings.

## Not in this increment
- A host identity-key registry and a per-session sealed mode with no plaintext downgrade. Both need schema.
- Client wiring (CLI, desktop, mobile).
- A sealed approval dialog bound to the cleartext `actionId`.
- Device (H) and live (L) evidence.
