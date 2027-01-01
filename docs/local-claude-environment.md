# How the local `claude` program is started

With `LLM_PROVIDER=local` the server starts the `claude` program (Claude Code) for agents and for the company builder. It is
started without its built-in tools (`--tools ""`, Claude Code 2.1 or later): an agent acts only through the tools of the platform, with
their approvals and their record. `@name` in a text stays text: the program opens no file for it, and it does not read a `CLAUDE.md` in
the folder the server runs in (the one in `~/.claude` stays). The MCP servers of the account it runs under stay known to it; one of their tools runs only where
`permissions.allow` in `~/.claude/settings.json` names it.

## What it gets from the environment

It gets the variables it needs to run and to sign in, chosen by name. Every other variable stays with the server. Code:
`packages/api/src/modules/agent/local-claude-env.ts`. Keep this page and that file in step.

| What | Variables |
|---|---|
| System, language, time | `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TERM`, `COLORTERM`, `NO_COLOR`, `TMPDIR`, `TMP`, `TEMP`, `XDG_*_HOME`, `XDG_RUNTIME_DIR`, `LANG`, `LANGUAGE`, `LC_*`, `TZ`; on Windows also the names it keeps for every process (`SystemRoot`, `APPDATA`, `PATHEXT` and so on) |
| Proxy and certificates | `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY` and their lowercase forms, `NODE_EXTRA_CA_CERTS`, `NODE_USE_SYSTEM_CA`, `NODE_USE_ENV_PROXY`, `NODE_TLS_REJECT_UNAUTHORIZED`, `NODE_OPTIONS`, `SSL_CERT_FILE`, `SSL_CERT_DIR` |
| Sign-in | `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_IDENTITY_TOKEN`, `ANTHROPIC_IDENTITY_TOKEN_FILE`, `ANTHROPIC_AWS_API_KEY`, `ANTHROPIC_FOUNDRY_API_KEY`, `ANTHROPIC_FOUNDRY_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`), `CLAUDE_CODE_CLIENT_KEY`, `CLAUDE_CODE_CLIENT_KEY_PASSPHRASE`. A sign-in with `/login` is in the home folder or the keychain and needs none of them |
| Its own settings | `ANTHROPIC_*`, `CLAUDE_*`, `_CLAUDE_*`, and the names in `SETTINGS` such as `DISABLE_TELEMETRY` or `API_TIMEOUT_MS`. A name with a word for a credential in it goes along only when the file lists it, or when the word stands inside the name and the value is a plain switch or number |
| `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_MANTLE` or `CLAUDE_CODE_USE_ANTHROPIC_AWS` is on | `AWS_*`, with the credential names the file lists |
| `CLAUDE_CODE_USE_VERTEX` or `CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD` is on | Google's credential names, `CLOUD_ML_REGION`, `VERTEX_REGION_CLAUDE_*` |
| `CLAUDE_CODE_USE_FOUNDRY` is on | the names of Azure's credential chain |

Not passed although the name begins with `CLAUDE_`: what a running session sets for its own children (`CLAUDE_CODE_SESSION_ID` and the
others in `NOT`), `CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS`, and `CLAUDE_MODEL`, which is a setting of the server.

If the program repeats a value it signed in with, or the password in the address of a proxy or service, in its answer or its error text, `[REDACTED]` stands in its place before the
server reads, stores or logs it. A value that the program itself shortens, splits or encodes is not recognised.

## The program needs another variable

Write it into `env` in `~/.claude/settings.json` of the account the server runs under. That is also the place for a variable that
`apiKeyHelper`, `awsAuthRefresh` or telemetry (`OTEL_*`) needs.

Sources: https://code.claude.com/docs/en/env-vars (read on 2027-01-01) and the list of the command line, `docs/worker-environment.md`
in braavolabs-cli, which names the sources of the cloud credentials.
