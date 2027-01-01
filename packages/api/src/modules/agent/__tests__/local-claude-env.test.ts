/** What the local `claude` program gets from the environment, and what is taken out of its output. Invented values only. */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { LOCAL_CLAUDE_ARGS, localClaudeEnv, withoutSignIn } from "../local-claude-env";

const fill = (names: readonly string[], value = "invented-value") => Object.fromEntries(names.map(name => [name, value]));
const passed = (names: readonly string[], more: Record<string, string> = {}, platform: NodeJS.Platform = "linux") =>
  names.filter(name => name in localClaudeEnv({ ...fill(names), ...more }, platform));
const SIGN_IN = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_IDENTITY_TOKEN", "ANTHROPIC_AWS_API_KEY", "ANTHROPIC_FOUNDRY_API_KEY",
  "ANTHROPIC_FOUNDRY_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_CLIENT_KEY_PASSPHRASE"];
const CLOUDS = [
  ["CLAUDE_CODE_USE_BEDROCK", ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_BEARER_TOKEN_BEDROCK", "AWS_REGION", "AWS_PROFILE"]],
  ["CLAUDE_CODE_USE_VERTEX", ["GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_PROJECT", "CLOUD_ML_REGION", "VERTEX_REGION_CLAUDE_HAIKU_5_5"]],
  ["CLAUDE_CODE_USE_FOUNDRY", ["AZURE_TENANT_ID", "AZURE_CLIENT_ID", "AZURE_CLIENT_SECRET", "IDENTITY_ENDPOINT", "IDENTITY_HEADER", "MSI_SECRET"]],
] as const;

it("the local claude program is started without its built-in tools, and a file named in a text stays a name", () => {
  const after = (name: string) => LOCAL_CLAUDE_ARGS[LOCAL_CLAUDE_ARGS.indexOf(name) + 1]!;
  expect(after("--tools")).toBe("");
  expect(JSON.parse(after("--settings"))).toEqual({
    permissions: { deny: ["Read"] }, env: { CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1", CLAUDE_CODE_DISABLE_ATTACHMENTS: "1" },
  });
});

describe("the environment of the local claude program", () => {
  it("of all settings of the server only the time zone and the sign-in go along", () => {
    const root = resolve(__dirname, "../../../../../..");
    const example = readFileSync(`${root}/.env.example`, "utf8").matchAll(/^#?\s?([A-Z][A-Z0-9_]+)=/gm);
    const validated = readFileSync(`${root}/packages/api/src/config/env.ts`, "utf8").matchAll(/^\s+([A-Z][A-Z0-9_]+):/gm);
    const names = [...new Set([...example, ...validated].map(match => match[1]!))];
    expect(names).toEqual(expect.arrayContaining(["DATABASE_URL", "ENCRYPTION_KEY", "JWT_SECRET", "GROQ_API_KEY", "STRIPE_SECRET_KEY", "CLAUDE_MODEL"]));
    expect(passed([...names, "TZ"]).sort()).toEqual(["ANTHROPIC_API_KEY", "TZ"]);
  });

  it("everything it signs in with is still there, and what any program needs", () => {
    const names = [...SIGN_IN, "ANTHROPIC_BASE_URL", "ANTHROPIC_CUSTOM_HEADERS", "ANTHROPIC_IDENTITY_TOKEN_FILE", "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_CLIENT_CERT", "CLAUDE_CODE_CLIENT_KEY",
      "PATH", "HOME", "USER", "LANG", "LC_ALL", "TZ", "TMPDIR", "XDG_CONFIG_HOME", "HTTPS_PROXY", "no_proxy", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "DISABLE_TELEMETRY"];
    expect(localClaudeEnv(fill(names), "linux")).toEqual(fill(names));
  });

  it.each(CLOUDS)("%s: the names of that cloud go along only while it is on", (flag, names) => {
    expect(passed(names)).toEqual([]);
    expect(passed(names, { [flag]: "0" })).toEqual([]);
    expect(passed(names, { [flag]: "1" })).toEqual(names);
    for (const [, others] of CLOUDS.filter(([other]) => other !== flag)) expect(passed(others, { [flag]: "1" })).toEqual([]);
  });

  it("a setting with a credential word in its name goes along only as a switch or a number, or by its own name", () => {
    const at = (name: string, value: string) => name in localClaudeEnv({ [name]: value }, "linux");
    expect(at("CLAUDE_CODE_MAX_OUTPUT_TOKENS", "32000")).toBe(true);
    expect(at("CLAUDE_CODE_API_KEY_HELPER_TTL_MS", "60000")).toBe(true);
    expect(at("CLAUDE_CODE_NEW_TOKEN_SOURCE", "invented")).toBe(false);
    expect(at("CLAUDE_CODE_MESSAGING_TOKEN", "invented")).toBe(false);
    expect(at("CLAUDE_CODE_OTHER_SECRET", "1")).toBe(false);
  });

  it("the state of another running session stays behind", () => {
    expect(passed(["CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_PID",
      "CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS"])).toEqual([]);
  });

  it("Windows: its own names go along there only, whatever their case", () => {
    const names = ["Path", "SystemRoot", "ProgramFiles(x86)", "APPDATA", "anthropic_api_key", "Groq_Api_Key"];
    expect(passed(names, {}, "win32")).toEqual(names.slice(0, 5));
    expect(passed(names)).toEqual([]);
  });
});

describe("the output of the local claude program", () => {
  const cloud = ["AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_BEARER_TOKEN_BEDROCK", "AWS_CONTAINER_AUTHORIZATION_TOKEN", "AZURE_CLIENT_SECRET",
    "AZURE_CLIENT_CERTIFICATE_PASSWORD", "AZURE_PASSWORD", "IDENTITY_HEADER", "MSI_SECRET"];
  it.each([...SIGN_IN, ...cloud])("does not hold the value of %s", (name) => {
    expect(withoutSignIn("a invented-value b invented-value", { [name]: " invented-value\n" })).toBe("a [REDACTED] b [REDACTED]");
  });

  it("a longer value that begins with a shorter one goes as a whole, and a value is taken as it stands", () => {
    expect(withoutSignIn("invented-1-more invented-1", { ANTHROPIC_API_KEY: "invented-1", ANTHROPIC_AUTH_TOKEN: "invented-1-more" })).toBe("[REDACTED] [REDACTED]");
    expect(withoutSignIn("x a.c+(d x abc+(d", { ANTHROPIC_API_KEY: "a.c+(d" })).toBe("x [REDACTED] x abc+(d");
  });

  it("a value with a sign that JSON writes differently is found in the raw answer, which stays JSON", () => {
    const value = 'inv"ent\\ed';
    const raw = JSON.stringify({ result: `key ${value}` });
    expect(JSON.parse(withoutSignIn(raw, { ANTHROPIC_API_KEY: value }))).toEqual({ result: "key [REDACTED]" });
  });

  it("of the custom headers only the ones that sign in", () => {
    const env = { ANTHROPIC_CUSTOM_HEADERS: "X-Team: platform\nX-Gateway-Key: invented-1\r\nAuthorization: Bearer invented-2" };
    expect(withoutSignIn("platform invented-1 Bearer invented-2 invented-2", env)).toBe("platform [REDACTED] [REDACTED] [REDACTED]");
  });

  it.each(["HTTPS_PROXY", "http_proxy", "ALL_PROXY", "ANTHROPIC_BASE_URL", "ANTHROPIC_BEDROCK_BASE_URL"])("does not hold the password in the address of %s", (name) => {
    const hidden = (address: string, text: string) => withoutSignIn(text, { [name]: address });
    expect(hidden("http://someone:invented%2F1@proxy.example:8080", "someone invented%2F1 invented/1 proxy.example")).toBe("someone [REDACTED] [REDACTED] proxy.example");
    expect(hidden("http://in:ven@ted1@proxy.example", "ven@ted1")).toBe("[REDACTED]");
    expect(hidden("http://invented-1@proxy.example/a@b", "invented-1 a@b")).toBe("[REDACTED] a@b");
    expect(hidden("someone:invented-1@proxy.example:8080", "invented-1")).toBe("[REDACTED]");
    expect(hidden("http://someone:invented%1@proxy.example", "invented%1")).toBe("[REDACTED]");
    expect(hidden("http://proxy.example:8080/way@home", "http://proxy.example:8080/way@home")).toBe("http://proxy.example:8080/way@home");
  });

  it("leaves everything else: other variables, short and empty values, and the words local model servers take for a key", () => {
    expect(withoutSignIn("ollama lmstudio", { ANTHROPIC_AUTH_TOKEN: "ollama", ANTHROPIC_API_KEY: "lmstudio" })).toBe("ollama lmstudio");
    const text = "/home/someone invented-value 12345";
    expect(withoutSignIn(text, { HOME: "/home/someone", ANTHROPIC_BASE_URL: "invented-value", ANTHROPIC_API_KEY: "12345", ANTHROPIC_AUTH_TOKEN: "" })).toBe(text);
  });
});
