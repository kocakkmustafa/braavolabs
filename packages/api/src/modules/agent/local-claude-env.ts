const LOCAL_CLAUDE_SETTINGS = {
  // `@name` in a text stays text. Two ways, because the variables depend on the version of the program; given on the command line,
  // both stand above the settings file of the account.
  permissions: { deny: ["Read"] },
  env: { CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1", CLAUDE_CODE_DISABLE_ATTACHMENTS: "1" },
};

/**
 * How the local `claude` program is started (LLM_PROVIDER=local): one prompt on stdin, one JSON answer, and none of its built-in
 * tools. An agent acts only through the tools of the platform, which are checked and recorded there.
 */
export const LOCAL_CLAUDE_ARGS: readonly string[] = [
  "-p", "-", "--output-format", "json", "--tools", "", "--settings", JSON.stringify(LOCAL_CLAUDE_SETTINGS),
];

/**
 * Its environment: what it needs to run and to sign in, chosen by name.
 * Every other variable stays with the server. docs/local-claude-environment.md lists the names and their sources: keep that
 * page and this file in step. braavolabs-cli keeps the same list for its employees (src/daemon/worker-env.ts); there the
 * subscription token stays away, here it is one of the ways to sign in. Values are never logged.
 */

type Env = Readonly<Record<string, string | undefined>>;

/** Any program: where things are, who the person is, language, terminal, temporary files, proxy, certificates. */
const SYSTEM = [
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "COLORTERM", "NO_COLOR", "LANG", "LANGUAGE", "TZ", "TMPDIR", "TMP", "TEMP",
  "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR",
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy",
  "NODE_EXTRA_CA_CERTS", "NODE_USE_SYSTEM_CA", "NODE_USE_ENV_PROXY", "NODE_TLS_REJECT_UNAUTHORIZED", "NODE_OPTIONS", "SSL_CERT_FILE", "SSL_CERT_DIR",
];
const LOCALE = /^LC_[A-Z]+$/;

/** Windows keeps these for every process; its names have no case. */
const WINDOWS = [
  "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "PATHEXT", "OS", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS",
  "USERPROFILE", "USERNAME", "USERDOMAIN", "COMPUTERNAME", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "ALLUSERSPROFILE", "PUBLIC",
  "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432", "COMMONPROGRAMFILES", "COMMONPROGRAMFILES(X86)", "COMMONPROGRAMW6432", "PSMODULEPATH",
];

/** What the program signs in with. These values are also taken out of everything it answers (withoutSignIn). */
const SIGN_IN = [
  "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_IDENTITY_TOKEN", "ANTHROPIC_AWS_API_KEY", "ANTHROPIC_FOUNDRY_API_KEY", "ANTHROPIC_FOUNDRY_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_CLIENT_KEY_PASSPHRASE",
];

/** Settings of the program that do not carry its prefix, or whose name only speaks about a credential. */
const SETTINGS = [
  "ANTHROPIC_IDENTITY_TOKEN_FILE", "CLAUDE_CODE_CLIENT_KEY", "CLAUDE_CODE_GOOGLE_CREDENTIAL_HOSTS", "CLAUDE_CODE_SKIP_GOOGLE_CREDENTIAL_CHECK",
  "CLAUDE_CODE_HOST_GATEWAY_KEY_HELPER", "CLAUDE_GATEWAY_KEY_EXCHANGES",
  "DISABLE_TELEMETRY", "DO_NOT_TRACK", "DISABLE_ERROR_REPORTING", "DISABLE_GROWTHBOOK", "DISABLE_AUTOUPDATER", "DISABLE_UPDATES", "DISABLE_PROMPT_CACHING",
  "DISABLE_INTERLEAVED_THINKING", "DISABLE_AUTO_COMPACT", "DISABLE_COMPACT", "ENABLE_PROMPT_CACHING_1H", "FORCE_PROMPT_CACHING_5M", "ENABLE_TOOL_SEARCH", "ENABLE_CLAUDEAI_MCP_SERVERS",
  "API_TIMEOUT_MS", "MAX_THINKING_TOKENS", "MAX_MCP_OUTPUT_TOKENS", "MCP_TIMEOUT", "MCP_TOOL_TIMEOUT",
  "BASH_DEFAULT_TIMEOUT_MS", "BASH_MAX_TIMEOUT_MS", "BASH_MAX_OUTPUT_LENGTH", "USE_BUILTIN_RIPGREP",
];

/** The program's own settings. A name that sounds like a credential has to stand in a list above. */
const OWN = /^(?:ANTHROPIC|_?CLAUDE)_/;

/** Not passed although OWN would: state of another running session, its permission switch, and the server's own model setting. */
const NOT = [
  "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_BRIDGE_SESSION_ID", "CLAUDE_CODE_REMOTE", "CLAUDE_CODE_REMOTE_SESSION_ID",
  "CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR", "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR", "CLAUDE_CODE_GATEWAY_TOKEN_FILE_DESCRIPTOR",
  "CLAUDE_CODE_WEBSOCKET_AUTH_FILE_DESCRIPTOR", "CLAUDE_EFFORT", "CLAUDE_JOB_DIR", "CLAUDE_PID", "CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS",
  "CLAUDE_MODEL",
];

/** The operator's own cloud credential, only while one of the flags selects that cloud. `signIn`: as SIGN_IN. */
const CLOUDS: ReadonlyArray<{ flags: readonly string[]; signIn: readonly string[]; names: readonly string[]; own?: RegExp }> = [
  {
    flags: ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_MANTLE", "CLAUDE_CODE_USE_ANTHROPIC_AWS"],
    signIn: ["AWS_BEARER_TOKEN_BEDROCK", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_CONTAINER_AUTHORIZATION_TOKEN"],
    names: [
      "AWS_ACCESS_KEY_ID", "AWS_CREDENTIAL_EXPIRATION", "AWS_CREDENTIAL_SCOPE", "AWS_SHARED_CREDENTIALS_FILE", "AWS_WEB_IDENTITY_TOKEN_FILE",
      "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI", "AWS_CONTAINER_CREDENTIALS_FULL_URI", "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE",
    ],
    own: /^AWS_/,
  },
  {
    flags: ["CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD"],
    signIn: [],
    names: [
      "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_PROJECT", "GCLOUD_PROJECT", "google_application_credentials", "google_cloud_project", "gcloud_project",
      "GOOGLE_CLOUD_QUOTA_PROJECT", "GOOGLE_CLOUD_UNIVERSE_DOMAIN", "GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES", "GOOGLE_API_CERTIFICATE_CONFIG", "CLOUDSDK_CONFIG",
      "CLOUDSDK_ACTIVE_CONFIG_NAME", "CLOUDSDK_CORE_PROJECT", "GCE_METADATA_HOST", "GCE_METADATA_IP", "METADATA_SERVER_DETECTION", "DETECT_GCP_RETRIES", "CLOUD_ML_REGION",
    ],
    own: /^VERTEX_REGION_CLAUDE_/,
  },
  {
    flags: ["CLAUDE_CODE_USE_FOUNDRY"],
    signIn: ["AZURE_CLIENT_SECRET", "AZURE_CLIENT_CERTIFICATE_PASSWORD", "AZURE_PASSWORD", "IDENTITY_HEADER", "MSI_SECRET"],
    names: [
      "AZURE_TENANT_ID", "AZURE_CLIENT_ID", "AZURE_CLIENT_CERTIFICATE_PATH", "AZURE_CLIENT_SEND_CERTIFICATE_CHAIN", "AZURE_USERNAME", "AZURE_AUTHORITY_HOST",
      "AZURE_REGIONAL_AUTHORITY_NAME", "AZURE_ADDITIONALLY_ALLOWED_TENANTS", "AZURE_IDENTITY_DISABLE_MULTITENANTAUTH", "AZURE_TOKEN_CREDENTIALS", "AZURE_CONFIG_DIR",
      "AZD_CONFIG_DIR", "AZURE_IDENTITY_POWERSHELL_TENANT_ID", "AZURE_IDENTITY_POWERSHELL_RESOURCE", "AZURE_LOG_LEVEL", "AZURE_FEDERATED_TOKEN_FILE",
      "AZURE_KUBERNETES_TOKEN_PROXY", "AZURE_KUBERNETES_CA_FILE", "AZURE_KUBERNETES_CA_DATA", "AZURE_KUBERNETES_SNI_NAME",
      "IDENTITY_ENDPOINT", "IDENTITY_SERVER_THUMBPRINT", "IMDS_ENDPOINT", "MSI_ENDPOINT", "AZURE_POD_IDENTITY_AUTHORITY_HOST",
    ],
  },
];

const CREDENTIAL = /(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD|PASSPHRASE|CREDENTIALS?)(?:_|$)/;
const PLAIN = /^(?:\d+|true|false|yes|no|on|off)$/i;
/** With the word inside the name, a switch or a number is a setting that only speaks about a credential. */
const soundsLikeCredential = (name: string, value: string): boolean =>
  CREDENTIAL.test(name) && (CREDENTIAL.test(name.slice(name.lastIndexOf("_"))) || !PLAIN.test(value.trim()));
const isOn = (value: string | undefined): boolean => /^(?:1|true|yes|on)$/i.test(value?.trim() ?? "");

/** The part of `source` that the program gets. */
export function localClaudeEnv(source: Env = process.env, platform: NodeJS.Platform = process.platform): Record<string, string> {
  const windows = platform === "win32";
  const nameOf = (key: string) => (windows ? key.toUpperCase() : key);
  const on = new Set(Object.keys(source).filter(key => isOn(source[key])).map(nameOf));
  const clouds = CLOUDS.filter(cloud => cloud.flags.some(flag => on.has(flag)));
  const names = new Set([...SYSTEM, ...(windows ? WINDOWS : []), ...SIGN_IN, ...SETTINGS, ...clouds.flatMap(cloud => [...cloud.signIn, ...cloud.names])]);
  const own = [LOCALE, OWN, ...clouds.flatMap(cloud => cloud.own ?? [])];
  const passes = (name: string, value: string) =>
    names.has(name) || (!NOT.includes(name) && !soundsLikeCredential(name, value) && own.some(pattern => pattern.test(name)));
  return Object.fromEntries(Object.entries(source).filter((entry): entry is [string, string] => entry[1] !== undefined && passes(nameOf(entry[0]), entry[1])));
}

/** Shorter values are not looked for: they would cut into unrelated text. The same holds for what local model servers tell people to enter as a key. */
const MIN_LENGTH = 6;
const PLACEHOLDERS = ["ollama", "lmstudio"];

/** The password (or the one name) before the `@` of an address, as written and decoded. */
function addressPassword(value: string): string[] {
  const password = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^:/?#\s]*:)?([^/?#\s]+)@/i.exec(value.trim())?.[1];
  if (!password) return [];
  try {
    return [password, decodeURIComponent(password)];
  } catch {
    return [password];
  }
}

/**
 * What the program wrote, without the values it signed in with and the passwords in its addresses: its answer and its error text are stored with the run and read by
 * the next turn. `env` is what it was started with. Works on the raw output, so each value is also looked for as JSON writes it.
 */
export function withoutSignIn(text: string, env: Env): string {
  const secret = new Set([...SIGN_IN, ...CLOUDS.flatMap(cloud => cloud.signIn)]);
  // ANTHROPIC_CUSTOM_HEADERS: one "Name: value" a line; a scheme such as Bearer stands before the secret part.
  const headers = (value: string) => value.split(/\r?\n/).filter(line => /^[^:]*(?:auth|key|token|secret|password|cookie)[^:]*:/i.test(line))
    .map(line => line.slice(line.indexOf(":") + 1).trim()).flatMap(part => [part, part.split(/\s+/).at(-1)!]);
  const values = Object.entries(env).flatMap(([key, value]) => {
    const name = key.toUpperCase();
    if (!value) return [];
    if (secret.has(name)) return [value.trim()];
    if (name === "ANTHROPIC_CUSTOM_HEADERS") return headers(value);
    return /(?:_PROXY|_URL)$/.test(name) ? addressPassword(value) : [];
  });
  return values.flatMap(value => [value, JSON.stringify(value).slice(1, -1)]).filter(value => value.length >= MIN_LENGTH && !PLACEHOLDERS.includes(value))
    .sort((a, b) => b.length - a.length).reduce((rest, value) => rest.replaceAll(value, () => "[REDACTED]"), text);
}
