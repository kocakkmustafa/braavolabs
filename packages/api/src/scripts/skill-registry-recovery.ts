/**
 * Recovery copies of a registry key, and the statement of a key change. Run by the operator, on a
 * trusted computer, in a terminal (docs/skill-registry-key-change.md):
 *
 *   pnpm --filter @ai-company-os/api skill-registry:recovery copy    --key <private.pem> --out <copy.json>
 *   pnpm --filter @ai-company-os/api skill-registry:recovery prove   --file <copy.json> [--public <base64>]
 *   pnpm --filter @ai-company-os/api skill-registry:recovery restore --file <copy.json> --out <private.pem>
 *   pnpm --filter @ai-company-os/api skill-registry:recovery change  --from <old public key> (--key <new.pem> | --file <copy.json>) --out <rotation.json>
 *   pnpm --filter @ai-company-os/api skill-registry:recovery rehearse
 *
 * The recovery code is shown once on the terminal's second screen (it does not stay in the
 * scrollback) and typed without echo. It is never an argument, never in the environment and never
 * in a file. An existing file is never overwritten.
 */
import { generateKeyPairSync, sign } from "node:crypto";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { parseArgs } from "node:util";
import { makeRecoveryCopy, newRecoveryCode, openRecoveryCopy, readPrivateKey, RecoveryError } from "../modules/skills-registry/recovery-copy";
import { isRegistryPublicKey, publicKeyB64, readRotation, signRotation, verifyCanonical } from "../modules/skills-registry/signing";

export interface Terminal {
  /** Shows the code and returns when the person has written it down; leaves nothing in the scrollback. */
  showCode(code: string): Promise<void>;
  askCode(): Promise<string>;
  say(line: string): void;
}

const USAGE = "usage: skill-registry:recovery copy --key <private.pem> --out <copy.json> | prove --file <copy.json> [--public <base64>] | restore --file <copy.json> --out <private.pem> | change --from <old public key> (--key <new.pem> | --file <copy.json>) --out <rotation.json> | rehearse";

function readFile(path: string, secret: boolean): string {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile()) throw new RecoveryError(`${path} is not a file.`);
  if (stat.size > 16_384) throw new RecoveryError(`${path} is too large to be a key or a recovery copy.`);
  if (secret && process.platform !== "win32" && (stat.mode & 0o077) !== 0) throw new RecoveryError(`Other users of this computer can read ${path}. Set it to owner-only (chmod 600) first.`);
  return readFileSync(path, "utf8");
}
const mustBeNew = (path: string) => {
  if (lstatSync(path, { throwIfNoEntry: false })) throw new RecoveryError(`${path} already exists; it is not overwritten.`);
};

export async function recovery(argv: string[], term: Terminal): Promise<void> {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: { key: { type: "string" }, file: { type: "string" }, out: { type: "string" }, public: { type: "string" }, from: { type: "string" } } });
  } catch { throw new RecoveryError(USAGE); }
  const { values: v, positionals } = parsed;
  const action = positionals.length === 1 ? positionals[0] : "";
  if (v.public !== undefined && !isRegistryPublicKey(v.public)) throw new RecoveryError("The value after --public is not a registry public key.");

  if (action === "copy" && v.key && v.out) {
    mustBeNew(v.out);
    const key = readPrivateKey(readFile(v.key, true));
    const code = newRecoveryCode();
    const copy = makeRecoveryCopy(key, code);
    await term.showCode(code);
    term.say("Now type the code from your paper. The copy is written only when it opens with what you typed.");
    openRecoveryCopy(copy, await term.askCode(), publicKeyB64(key));
    writeFileSync(v.out, copy, { mode: 0o600, flag: "wx" });
    term.say(`Recovery copy written: ${v.out}`);
    term.say(`It holds the key with this public key: ${publicKeyB64(key)}`);
    term.say("Keep the file and the paper in different places, both away from this computer.");
    return;
  }
  if (action === "prove" && v.file) {
    const key = openRecoveryCopy(readFile(v.file, false), await term.askCode(), v.public);
    term.say(`The copy opens and signs. Public key: ${publicKeyB64(key)}`);
    if (!v.public) term.say("Compare this public key with the one the registry uses.");
    return;
  }
  if (action === "restore" && v.file && v.out) {
    mustBeNew(v.out);
    const key = openRecoveryCopy(readFile(v.file, false), await term.askCode(), v.public);
    writeFileSync(v.out, key.export({ type: "pkcs8", format: "pem" }), { mode: 0o600, flag: "wx" });
    term.say(`Private key restored: ${v.out} (owner-only). Public key: ${publicKeyB64(key)}`);
    return;
  }
  if (action === "change" && v.from && v.out && !v.key !== !v.file) {
    mustBeNew(v.out);
    if (!isRegistryPublicKey(v.from)) throw new RecoveryError("The value after --from is not a registry public key.");
    const next = v.key ? readPrivateKey(readFile(v.key, true)) : openRecoveryCopy(readFile(v.file!, false), await term.askCode(), v.public);
    if (publicKeyB64(next) === v.from) throw new RecoveryError("The old and the new key are the same key.");
    const statement = signRotation(v.from, next);
    writeFileSync(v.out, `${JSON.stringify(statement)}\n`, { mode: 0o644, flag: "wx" });
    term.say(`Key change written: ${v.out}. It holds no secret; people without a network can use it with: braavo skills rotate <file>`);
    term.say(`Value for SKILL_REGISTRY_ROTATION on the server: ${Buffer.from(JSON.stringify(statement)).toString("base64")}`);
    return;
  }
  if (action === "rehearse") return rehearse(term);
  throw new RecoveryError(USAGE);
}

/** The whole path with two throw-away keys, in memory only. */
function rehearse(term: Terminal): void {
  const step = (name: string, ok: boolean) => {
    if (!ok) throw new RecoveryError(`Rehearsal failed: ${name}`);
    term.say(`ok · ${name}`);
  };
  const refused = (f: () => unknown) => { try { f(); return false; } catch (err) { return err instanceof RecoveryError; } };
  const active = generateKeyPairSync("ed25519").privateKey, standby = generateKeyPairSync("ed25519").privateKey;
  const code = newRecoveryCode();
  const copy = makeRecoveryCopy(standby, code);
  const restored = openRecoveryCopy(copy, code, publicKeyB64(standby));
  step("the copy restores the same key", publicKeyB64(restored) === publicKeyB64(standby));
  step("another code is refused", refused(() => openRecoveryCopy(copy, newRecoveryCode())));
  step("a copy of another key is refused", refused(() => openRecoveryCopy(copy, code, publicKeyB64(active))));
  const changed = JSON.parse(copy) as { data: string };
  const bytes = Buffer.from(changed.data, "base64");
  bytes[0] ^= 1;
  step("a changed file is refused", refused(() => openRecoveryCopy(JSON.stringify({ ...changed, data: bytes.toString("base64") }), code)));
  const change = signRotation(publicKeyB64(active), restored);
  step("the restored key signs the key change", readRotation(change)?.to === publicKeyB64(standby));
  step("the old key cannot sign it", !verifyCanonical(change.signedRotation, sign(null, Buffer.from(change.signedRotation), active).toString("base64"), publicKeyB64(standby)));
  term.say("Rehearsal finished. The keys existed only in memory and are gone.");
}

/** Asks on the real terminal only: a pipe, a log or a CI job must never see the code. */
function realTerminal(): Terminal {
  const needTty = () => { if (!process.stdin.isTTY || !process.stdout.isTTY) throw new RecoveryError("Run this in a terminal: the recovery code is never read from or written to a pipe."); };
  const ask = async (question: string, echo: boolean) => {
    needTty();
    let quiet = false;
    const output = new Writable({ write(chunk, _enc, done) { if (!quiet) process.stdout.write(chunk); done(); } });
    const rl = createInterface({ input: process.stdin, output, terminal: true, historySize: 0 });
    try {
      const answer = rl.question(question);
      quiet = !echo;
      return await answer;
    } finally { rl.close(); if (!echo) process.stdout.write("\n"); }
  };
  return {
    say: line => console.log(line),
    askCode: () => ask("Recovery code (not shown while you type): ", false),
    async showCode(code) {
      needTty();
      process.stdout.write("\x1b[?1049h\x1b[2J\x1b[H");
      try {
        process.stdout.write(`Write this recovery code on paper. It is shown only now.\n\n    ${code}\n\n`);
        await ask("Press Enter when it is on paper. The screen is cleared then. ", true);
      } finally { process.stdout.write("\x1b[2J\x1b[H\x1b[?1049l"); }
    },
  };
}

if (require.main === module) {
  recovery(process.argv.slice(2), realTerminal()).catch(err => {
    // Only our own sentences: an unexpected error could carry a path or a value.
    console.error(err instanceof RecoveryError ? err.message : `Stopped (${(err as NodeJS.ErrnoException)?.code ?? "unexpected error"}).`);
    process.exit(1);
  });
}
