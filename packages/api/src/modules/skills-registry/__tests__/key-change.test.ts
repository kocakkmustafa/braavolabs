/** EK3-01: recovery copies and the change to the standby key. Every key is made here and never written to disk except in the temp folder of one test. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recovery, type Terminal } from "../../../scripts/skill-registry-recovery";
import { makeRecoveryCopy, newRecoveryCode, openRecoveryCopy } from "../recovery-copy";
import { activeRotation, maySign, publicKeyB64, readRotation, servedSignature, signCanonical, signRotation, verifyCanonical } from "../signing";

const make = () => generateKeyPairSync("ed25519").privateKey;
const pem = (k: KeyObject) => k.export({ type: "pkcs8", format: "pem" }).toString();
const old = make(), next = make(), stranger = make();
const change = signRotation(publicKeyB64(old), next);
const envOf = (key: KeyObject, statement: unknown = change) =>
  ({ SKILL_REGISTRY_PRIVATE_KEY: pem(key), SKILL_REGISTRY_ROTATION: Buffer.from(JSON.stringify(statement)).toString("base64") }) as NodeJS.ProcessEnv;

describe("key change statement", () => {
  it("is signed by the new key and names both", () => {
    expect(readRotation(change)).toEqual({ from: publicKeyB64(old), to: publicKeyB64(next) });
    expect(readRotation({ ...change, signature: signCanonical(JSON.parse(change.signedRotation), old).signature })).toBeNull();
    expect(readRotation({ ...change, signedRotation: change.signedRotation.replace("\"version\":1", "\"version\":2") })).toBeNull();
    expect(readRotation(null)).toBeNull();
    expect(() => signRotation(publicKeyB64(next), next)).toThrow();
    expect(() => signRotation("nonsense", next)).toThrow();
  });

  it("is used only when it leads to the key the server signs with", () => {
    expect(activeRotation({ SKILL_REGISTRY_PRIVATE_KEY: pem(old) } as NodeJS.ProcessEnv)).toBeNull();
    expect(activeRotation(envOf(next))?.statement).toEqual(change);
    expect(maySign(envOf(next))).toBe(true);
    for (const env of [envOf(old), envOf(stranger), envOf(next, { ...change, signature: "x" }), envOf(next, null), { SKILL_REGISTRY_ROTATION: "%%" } as NodeJS.ProcessEnv]) {
      expect(() => activeRotation(env)).toThrow("SKILL_REGISTRY_ROTATION");
      expect(maySign(env)).toBe(false); // also no signed statement about a run
    }
  });

  it("signs an older manifest again, and nothing else", () => {
    const row = { name: "a", version: "1.0.0", sha256: "f".repeat(64) };
    const by = (key: KeyObject, over = {}) => { const s = signCanonical({ ...row, ...over }, key); return { ...row, signedManifest: s.text, signature: s.signature }; };
    const older = by(old);
    const served = servedSignature(older, envOf(next))!;
    expect(verifyCanonical(older.signedManifest, served, publicKeyB64(next))).toBe(true);
    expect(servedSignature(older, { SKILL_REGISTRY_PRIVATE_KEY: pem(old) } as NodeJS.ProcessEnv)).toBe(older.signature);
    for (const same of [by(next), by(stranger), by(old, { sha256: "e".repeat(64) }), by(old, { name: "b" })]) {
      expect(servedSignature(same, envOf(next))).toBe(same.signature);
    }
    expect(servedSignature({ ...row, signedManifest: null, signature: null }, envOf(next))).toBeNull();
  });
});

describe("recovery copy", () => {
  it("restores the same key and hides it", () => {
    const code = newRecoveryCode();
    expect(code).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){7}[0-9A-HJKMNP-TV-Z]{4}$/);
    const copy = makeRecoveryCopy(next, code);
    expect(publicKeyB64(openRecoveryCopy(copy, ` ${code.toLowerCase().replaceAll("-", " ").replaceAll("0", "o").replaceAll("1", "l")} `))).toBe(publicKeyB64(next));
    expect(copy).not.toContain(code);
    expect(copy).not.toContain(next.export({ type: "pkcs8", format: "der" }).subarray(-32).toString("base64").slice(0, 40));
    expect(makeRecoveryCopy(next, code)).not.toBe(copy);
  });

  it("refuses a mistyped code, a foreign code, a changed or foreign file, and never says why with a secret", () => {
    const code = newRecoveryCode();
    const copy = makeRecoveryCopy(next, code);
    const typo = (code[0] === "A" ? "B" : "A") + code.slice(1);
    const file = JSON.parse(copy);
    const flip = (v: string) => { const b = Buffer.from(v, "base64"); b[0] ^= 1; return b.toString("base64"); };
    const cases: Array<[() => unknown, string]> = [
      [() => openRecoveryCopy(copy, typo), "typing mistake"],
      [() => openRecoveryCopy(copy, code.slice(0, -1)), "typing mistake"],
      [() => openRecoveryCopy(copy, `${code.slice(0, -1)}!`), "cannot be in it"],
      [() => openRecoveryCopy(copy, newRecoveryCode()), "does not open"],
      [() => openRecoveryCopy(copy, code, publicKeyB64(old)), "another key"],
      [() => openRecoveryCopy("{}", code), "damaged"],
      [() => openRecoveryCopy("not json", code), "damaged"],
      [() => openRecoveryCopy(JSON.stringify({ ...file, publicKey: publicKeyB64(old) }), code), "does not open"],
      ...(["salt", "iv", "tag", "data"] as const).map(f => [() => openRecoveryCopy(JSON.stringify({ ...file, [f]: flip(file[f]) }), code), "does not open"] as [() => unknown, string]),
    ];
    for (const [run, text] of cases) {
      let message = "";
      try { run(); } catch (e) { message = (e as Error).message; expect((e as Error).cause).toBeUndefined(); }
      expect(message).toContain(text);
      expect(message).not.toContain(code);
    }
  });
});

describe("the operator's tool", () => {
  let dir: string;
  const log = vi.spyOn(console, "log");
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "recovery-")); log.mockClear(); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const terminal = (typed?: string) => {
    const said: string[] = []; let shown = "";
    const term: Terminal = { say: l => void said.push(l), showCode: async c => { shown = c; }, askCode: async () => typed ?? shown };
    return { term, said, code: () => shown };
  };
  const at = (name: string) => join(dir, name);

  it("makes, proves and restores a copy, then signs the key change from it", async () => {
    writeFileSync(at("key.pem"), pem(next), { mode: 0o600 });
    const first = terminal();
    await recovery(["copy", "--key", at("key.pem"), "--out", at("copy.json")], first.term);
    const again = terminal(first.code());
    await recovery(["prove", "--file", at("copy.json"), "--public", publicKeyB64(next)], again.term);
    await recovery(["restore", "--file", at("copy.json"), "--out", at("restored.pem")], again.term);
    expect(readFileSync(at("restored.pem"), "utf8")).toBe(pem(next));
    await recovery(["change", "--from", publicKeyB64(old), "--file", at("copy.json"), "--out", at("rotation.json")], again.term);
    const statement = JSON.parse(readFileSync(at("rotation.json"), "utf8"));
    expect(readRotation(statement)).toEqual({ from: publicKeyB64(old), to: publicKeyB64(next) });
    expect(activeRotation({ SKILL_REGISTRY_PRIVATE_KEY: pem(next), SKILL_REGISTRY_ROTATION: again.said.at(-1)!.split(": ")[1] } as NodeJS.ProcessEnv)?.statement).toEqual(statement);
    if (process.platform !== "win32") for (const f of ["copy.json", "restored.pem"]) expect(statSync(at(f)).mode & 0o777).toBe(0o600);
    const everything = [...first.said, ...again.said].join("\n");
    expect(everything).not.toContain(first.code());
    expect(everything).not.toContain("PRIVATE KEY-");
    expect(log).not.toHaveBeenCalled();
  });

  it("writes no copy when the typed code is wrong, and overwrites nothing", async () => {
    writeFileSync(at("key.pem"), pem(next), { mode: 0o600 });
    await expect(recovery(["copy", "--key", at("key.pem"), "--out", at("copy.json")], terminal(newRecoveryCode()).term)).rejects.toThrow("does not open");
    expect(existsSync(at("copy.json"))).toBe(false);
    await expect(recovery(["copy", "--key", at("key.pem"), "--out", at("key.pem")], terminal().term)).rejects.toThrow("already exists");
  });

  it("refuses a key other users can read, a wrong key type and an unknown use", async () => {
    if (process.platform !== "win32") {
      writeFileSync(at("open.pem"), pem(next), { mode: 0o644 });
      await expect(recovery(["copy", "--key", at("open.pem"), "--out", at("c")], terminal().term)).rejects.toThrow("owner-only");
    }
    writeFileSync(at("rsa.pem"), pem(generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey), { mode: 0o600 });
    await expect(recovery(["copy", "--key", at("rsa.pem"), "--out", at("c")], terminal().term)).rejects.toThrow("ed25519");
    for (const args of [[], ["copy"], ["copy", "--code", "x"], ["change", "--from", publicKeyB64(old), "--out", at("r")]]) {
      await expect(recovery(args, terminal().term)).rejects.toThrow("usage");
    }
  });

  it("rehearses with throw-away keys", async () => {
    const t = terminal();
    await recovery(["rehearse"], t.term);
    expect(t.said.filter(l => l.startsWith("ok · "))).toHaveLength(6);
  });
});
