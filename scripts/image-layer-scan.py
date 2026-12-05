#!/usr/bin/env python3
"""BRA-248 (d): release gate that scans an image for secret-looking FILES and CONTENT, layer by layer.

Input : a `docker save` archive (docker-archive layout: manifest.json + layer tars + image config) of the image
        that is about to be pushed. Nothing is pulled, nothing is written to disk, nothing leaves the runner.
Output: one line per finding `finding <rule> <app|3p> <path>:<line> x<count>` and a summary. THE MATCHED TEXT
        IS NEVER PRINTED OR STORED (the CI log of this repository is public): only the rule name, a sanitised
        path, the first line number and a count. Exceptions print only their type.
Exit  : 0 clean (every finding is covered by the reviewed allow-list), 1 at least one finding that is NOT on
        the allow-list (the release must stop), 2 the scan itself could not run (also stops the release).

usage: image-layer-scan.py <image.tar> [--allow scripts/image-scan-allow.json]

Scope (stated so nobody reads more into a green run): every file NAME in every layer; the CONTENT of every
file up to 30 MB that has no NUL byte in its first 8 KB (decided by content, not by extension); the image CONFIG (ENV names and every string in
the config/history against the key patterns). NOT covered: files above 30 MB and binary files (their number is
printed), archives inside layers (.tgz/.zip/.gz are not opened; their number is printed), and secrets that match
none of the rules (a rule list is not proof of absence).
The rules are the ones of the 2026-12 BRA-248 stage 1/2 scans of all published images; the allow-list holds the
reviewed third-party hits found there (rule + anchored path regex).
"""
import json
import re
import sys
import tarfile

MAX_FILE = 30 * 1024 * 1024
ARCHIVE_EXT = (".tgz", ".tar", ".gz", ".zip", ".bz2", ".xz", ".7z")

NAME_RULES = [
    ("mcp-json", re.compile(r"(^|/)\.mcp(\.[^/]*)?\.json$", re.I)),
    ("codex-dir", re.compile(r"(^|/)\.codex(/|$)", re.I)),
    ("claude-dir", re.compile(r"(^|/)\.claude(/|$)", re.I)),
    ("git-dir", re.compile(r"(^|/)\.git(/|$)", re.I)),
    ("env-file", re.compile(r"(^|/)\.env($|\.)", re.I)),
    ("pem-file", re.compile(r"\.pem$", re.I)),
    ("key-file", re.compile(r"\.key$", re.I)),
    ("keystore-file", re.compile(r"\.(p8|p12|pfx|jks|keystore)$", re.I)),
    ("ssh-private-key-name", re.compile(r"(^|/)id_(rsa|ed25519|ecdsa|dsa)[^/]*$", re.I)),
    ("npmrc", re.compile(r"(^|/)\.npmrc$", re.I)),
    ("package-manager-auth-file", re.compile(r"(^|/)\.(yarnrc(\.yml)?|pypirc|git-credentials|vault-token|envrc)$", re.I)),
    ("shell-history", re.compile(r"(^|/)\.(bash|zsh|sh|python|psql|mysql|node_repl)_history$", re.I)),
    ("cloud-config-file", re.compile(r"(^|/)\.(kube/config|aws/(credentials|config))$", re.I)),
    ("sentryclirc", re.compile(r"(^|/)\.sentryclirc$", re.I)),
    ("netrc-pgpass-htpasswd", re.compile(r"(^|/)\.(netrc|pgpass|htpasswd)$", re.I)),
    ("docker-config", re.compile(r"(^|/)\.docker/config\.json$|(^|/)\.dockercfg$", re.I)),
    ("credentials-name", re.compile(r"(^|/)credentials[^/]*$", re.I)),
    ("service-account-json", re.compile(r"(^|/)service-account[^/]*\.json$", re.I)),
    ("whiteout-of-above", re.compile(r"(^|/)\.wh\.(\.env|\.mcp|\.codex|\.claude|\.git|\.npmrc|\.yarnrc|\.pypirc|\.sentryclirc|\.netrc|\.pgpass|id_rsa|id_ed25519|credentials|service-account)", re.I)),
]

CONTENT_RULES = [
    ("aws-access-key-id", re.compile(rb"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b")),
    ("github-token", re.compile(rb"\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})")),
    ("slack-token", re.compile(rb"\bxox[abprs]-[A-Za-z0-9-]{10,}")),
    ("stripe-secret-key", re.compile(rb"\b[sr]k_(?:live|test)_[0-9A-Za-z]{16,}")),
    ("stripe-webhook-secret", re.compile(rb"\bwhsec_[A-Za-z0-9]{20,}")),
    ("anthropic-key", re.compile(rb"\bsk-ant-[A-Za-z0-9_-]{20,}")),
    ("openai-style-key", re.compile(rb"\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}")),
    ("sentry-auth-token", re.compile(rb"\bsnty[su]_[A-Za-z0-9+/=_-]{40,}")),
    ("google-api-key", re.compile(rb"\bAIza[0-9A-Za-z_-]{35}\b")),
    ("private-key-block", re.compile(rb"-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP |ENCRYPTED )?PRIVATE KEY")),
    ("jwt", re.compile(rb"\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}")),
    ("sendgrid-key", re.compile(rb"\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}")),
    ("generic-secret-assign", re.compile(rb"(?i)(?:secret|token|passw(?:or)?d|api[_-]?key|private[_-]?key)[\"']?\s*[:=]\s*[\"'][A-Za-z0-9/+_=-]{24,}[\"']")),
]
DBURL = re.compile(rb"\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqps?)://([^\s:/@'\"<>]+):([^\s@'\"<>]{1,})@")
PLACEHOLDER_PW = re.compile(rb"^(?:password|pass|passwd|pwd|test|example|changeme|secret|xxx+|\*+|user|postgres|redis|root|admin|\$\{?[A-Za-z_]+\}?|%s|\{\w+\}|<[^>]*>|\.\.\.)$", re.I)
SECRET_NAME = re.compile(r"(SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE|API_KEY|APIKEY|ACCESS_KEY|CREDENTIAL|DATABASE_URL|_DSN|AUTH|COOKIE|SESSION|JWT|STRIPE|SUPABASE_SERVICE|OPENAI|ANTHROPIC|GITHUB|NPM_TOKEN)", re.I)


def norm(name):
    """Archive member name without a leading ./ or /: `.env` stays `.env` (str.lstrip('./') would eat the dot)."""
    while name.startswith("./"):
        name = name[2:]
    return name.lstrip("/")


def safe(path):
    """Printable path: anything outside a plain set becomes ? (no newline or `::` workflow-command injection)."""
    return re.sub(r"[^A-Za-z0-9._/@+~=-]", "?", path)[:300]


def klass(path):
    p = path.lower()
    if "node_modules/" in p or p.startswith(("usr/", "etc/", "lib/", "opt/", "var/")):
        return "3p"
    return "app"


def line_of(data, off):
    return data.count(b"\n", 0, off) + 1


def content_findings(path, data):
    out = []
    for rule, rx in CONTENT_RULES:
        ms = list(rx.finditer(data))
        if ms:
            out.append((rule, path, line_of(data, ms[0].start()), len(ms)))
    ms = list(DBURL.finditer(data))
    real = [m for m in ms if not PLACEHOLDER_PW.match(m.group(2))]
    if real:
        out.append(("db-url-with-password", path, line_of(data, real[0].start()), len(real)))
    return out


def scan_tar(tf, content="all", stats=None, on_file=None):
    """Walk one (streamed) layer tar. content: 'all' = text-like files, 'env' = only .env* files, False = names only.
    Returns [(rule, class, path, line, count)]. stats (dict) gets entries, skipped_large, archives_not_opened."""
    st = stats if stats is not None else {}
    for k in ("entries", "skipped_large", "archives_not_opened", "binary_not_read"):
        st.setdefault(k, 0)
    out = []
    for m in tf:
        st["entries"] += 1
        path = norm(m.name)
        low = path.lower()
        for rule, rx in NAME_RULES:
            if rx.search(low):
                out.append((rule, klass(path), path, 0, 1))
        if not m.isfile() or m.size == 0:
            continue
        base = low.rsplit("/", 1)[-1]
        if low.endswith(ARCHIVE_EXT):
            st["archives_not_opened"] += 1
            continue
        if not content:
            continue
        if content == "env" and not base.startswith(".env"):
            continue
        if m.size > MAX_FILE:
            st["skipped_large"] += 1
            continue
        ef = tf.extractfile(m)
        if ef is None:
            continue
        data = ef.read()
        # text or not is decided by the CONTENT (no NUL byte in the first 8 KB), not by the extension: real
        # shipped files such as .body, .prisma, logs and dotfiles carry no known extension.
        if b"\0" in data[:8192]:
            st["binary_not_read"] += 1
            continue
        if on_file is not None:  # measurement hook of the one-off scans (never used by the gate)
            on_file(path, data)
        for rule, p, line, count in content_findings(path, data):
            out.append((rule, klass(p), p, line, count))
    return out


def config_findings(raw):
    """The image config: ENV names that look like secrets (NEXT_PUBLIC_* is public by design) and every string of
    the config/history against the key patterns. Names only; values are never printed."""
    out = []
    cfg = json.loads(raw)
    for kv in (cfg.get("config", {}) or {}).get("Env", []) or []:
        name = kv.split("=", 1)[0]
        if SECRET_NAME.search(name) and not name.startswith("NEXT_PUBLIC_"):
            out.append(("image-env-secret-name", "app", "config/Env/" + safe(name), 0, 1))
    for rule, p, line, count in content_findings("config", raw if isinstance(raw, bytes) else raw.encode()):
        out.append((rule, "app", "config/json", 0, count))
    return out


def load_allow(path):
    if not path:
        return []
    with open(path) as f:
        raw = json.load(f)
    return [(e["rule"], re.compile(e["path_regex"])) for e in raw.get("allow", [])]


def allowed(allow, rule, path):
    # fullmatch, not search: the whole path must match (a `$` alone would also accept a trailing newline)
    return any(r == rule and rx.fullmatch(path) for r, rx in allow)


def check_tail(tf, f):
    """tarfile stops quietly at a damaged header after the first member, which would leave the rest of the layer
    unscanned. After the walk, whatever is left of an uncompressed layer must be tar padding (zero bytes);
    anything else means the layer was not scanned completely and the scan fails (exit 2)."""
    stream = tf.fileobj
    if getattr(stream, "comptype", "tar") != "tar":
        return  # compressed layer: the decompressor's leftover is not reachable here (stated in the PR)
    rest = getattr(stream, "buf", b"") + f.read()
    if rest.strip(b"\0"):
        raise ValueError("trailing data after the end of the layer")


def member_file(outer, name):
    """extractfile that also finds the entry when the archive stores it as ./name."""
    for candidate in (name, "./" + name):
        try:
            return outer.extractfile(candidate)
        except KeyError:
            continue
    raise ValueError("archive member missing")


def manifest_of(outer):
    mf = member_file(outer, "manifest.json")
    if mf is None:
        raise ValueError("manifest.json missing")
    manifest = json.load(mf)
    layers, configs = [], []
    for img in manifest:
        for name in img.get("Layers", []):
            if name not in layers:
                layers.append(name)
        if img.get("Config"):
            configs.append(img["Config"])
    if not layers:
        raise ValueError("no layers")
    return layers, configs


def main(argv):
    allow_file = None
    if "--allow" in argv:
        i = argv.index("--allow")
        if i + 1 >= len(argv):
            print("usage: image-layer-scan.py <image.tar> [--allow file]")
            return 2
        allow_file = argv[i + 1]
    if len(argv) < 2 or argv[1].startswith("--"):
        print("usage: image-layer-scan.py <image.tar> [--allow file]")
        return 2
    try:
        allow = load_allow(allow_file)
        results, stats = [], {}
        with tarfile.open(argv[1], "r:") as outer:
            layers, configs = manifest_of(outer)
            for name in layers:
                f = member_file(outer, name)
                if f is None:
                    raise ValueError("layer missing")
                with tarfile.open(fileobj=f, mode="r|*") as tf:
                    results.extend(scan_tar(tf, "all", stats))
                    check_tail(tf, f)
            for name in configs:
                cf = member_file(outer, name)
                if cf is None:
                    raise ValueError("config missing")
                results.extend(config_findings(cf.read()))
    except Exception as e:  # the message could carry data: print the type only
        print("scan-error " + type(e).__name__)
        return 2
    seen, blocking, allowed_n = set(), 0, 0
    for rule, cls, path, line, count in results:
        key = (rule, path, line)
        if key in seen:
            continue
        seen.add(key)
        if allowed(allow, rule, path):
            allowed_n += 1
            continue
        blocking += 1
        print("finding %s %s %s:%d x%d" % (rule, cls, safe(path), line, count))
    print("scanned layers=%d entries=%d findings_blocking=%d findings_allowed=%d skipped_large_files=%d archives_not_opened=%d binary_files_not_read=%d"
          % (len(layers), stats["entries"], blocking, allowed_n, stats["skipped_large"], stats["archives_not_opened"], stats["binary_not_read"]))
    return 1 if blocking else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
