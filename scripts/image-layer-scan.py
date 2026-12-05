#!/usr/bin/env python3
"""BRA-248 (d): release gate that scans every layer of a built image for secret-looking FILES and CONTENT.

Input : a `docker save` archive (docker-archive layout: manifest.json + layer tars) of the image that is
        about to be pushed. Nothing is pulled, nothing is written to disk, nothing leaves the runner.
Output: one line per finding `finding <rule> <class> <path>:<line> x<count>` and a summary. THE MATCHED TEXT
        IS NEVER PRINTED OR STORED (the CI log of this repository is public): only the rule name, the path,
        the first line number and a count. Exceptions print only their type.
Exit  : 0 clean (every finding is covered by the reviewed allow-list), 1 at least one finding that is NOT on
        the allow-list (the release must stop), 2 the scan itself could not run (also stops the release).

usage: image-layer-scan.py <image.tar> [--allow scripts/image-scan-allow.json]
The rules are the ones of the 2026-12 BRA-248 stage 1/2 scans of all published images (file-name rules +
key-pattern rules); the allow-list holds the reviewed third-party hits found there (rule + path regex).
"""
import json
import re
import sys
import tarfile

MAX_FILE = 30 * 1024 * 1024
TEXT_EXT = (".js", ".mjs", ".cjs", ".json", ".map", ".html", ".htm", ".txt", ".css", ".env", ".yml", ".yaml",
            ".toml", ".ini", ".cfg", ".conf", ".md", ".sh", ".ts")

NAME_RULES = [
    ("mcp-json", re.compile(r"(^|/)\.mcp(\.[^/]*)?\.json$", re.I)),
    ("codex-dir", re.compile(r"(^|/)\.codex(/|$)", re.I)),
    ("claude-dir", re.compile(r"(^|/)\.claude(/|$)", re.I)),
    ("git-dir", re.compile(r"(^|/)\.git(/|$)", re.I)),
    ("env-file", re.compile(r"(^|/)\.env($|\.)", re.I)),
    ("pem-file", re.compile(r"\.pem$", re.I)),
    ("key-file", re.compile(r"\.key$", re.I)),
    ("ssh-private-key-name", re.compile(r"(^|/)id_(rsa|ed25519|ecdsa|dsa)[^/]*$", re.I)),
    ("npmrc", re.compile(r"(^|/)\.npmrc$", re.I)),
    ("credentials-name", re.compile(r"(^|/)credentials[^/]*$", re.I)),
    ("service-account-json", re.compile(r"(^|/)service-account[^/]*\.json$", re.I)),
    ("whiteout-of-above", re.compile(r"(^|/)\.wh\.(\.env|\.mcp|\.codex|\.claude|\.git|\.npmrc|id_rsa|id_ed25519|credentials|service-account)", re.I)),
]

CONTENT_RULES = [
    ("aws-access-key-id", re.compile(rb"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b")),
    ("github-token", re.compile(rb"\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})")),
    ("slack-token", re.compile(rb"\bxox[abprs]-[A-Za-z0-9-]{10,}")),
    ("stripe-secret-key", re.compile(rb"\b[sr]k_(?:live|test)_[0-9A-Za-z]{16,}")),
    ("stripe-webhook-secret", re.compile(rb"\bwhsec_[A-Za-z0-9]{20,}")),
    ("anthropic-key", re.compile(rb"\bsk-ant-[A-Za-z0-9_-]{20,}")),
    ("openai-style-key", re.compile(rb"\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}")),
    ("google-api-key", re.compile(rb"\bAIza[0-9A-Za-z_-]{35}\b")),
    ("private-key-block", re.compile(rb"-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP |ENCRYPTED )?PRIVATE KEY")),
    ("jwt", re.compile(rb"\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}")),
    ("sendgrid-key", re.compile(rb"\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}")),
    ("generic-secret-assign", re.compile(rb"(?i)(?:secret|token|passw(?:or)?d|api[_-]?key|private[_-]?key)[\"']?\s*[:=]\s*[\"'][A-Za-z0-9/+_=-]{24,}[\"']")),
]
DBURL = re.compile(rb"\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqps?)://([^\s:/@'\"<>]+):([^\s@'\"<>]{1,})@")
PLACEHOLDER_PW = re.compile(rb"^(?:password|pass|passwd|pwd|test|example|changeme|secret|xxx+|\*+|user|postgres|redis|root|admin|\$\{?[A-Za-z_]+\}?|%s|\{\w+\}|<[^>]*>|\.\.\.)$", re.I)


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


def load_allow(path):
    if not path:
        return []
    with open(path) as f:
        raw = json.load(f)
    return [(e["rule"], re.compile(e["path_regex"])) for e in raw.get("allow", [])]


def allowed(allow, rule, path):
    return any(r == rule and rx.search(path) for r, rx in allow)


def member_file(outer, name):
    """extractfile that also finds the entry when the archive stores it as ./name."""
    for candidate in (name, "./" + name):
        try:
            return outer.extractfile(candidate)
        except KeyError:
            continue
    raise ValueError("archive member missing")


def layer_paths(outer):
    """docker-archive: manifest.json lists the layer files in order. Returns the member names."""
    mf = member_file(outer, "manifest.json")
    if mf is None:
        raise ValueError("manifest.json missing")
    manifest = json.load(mf)
    layers = []
    for img in manifest:
        for name in img.get("Layers", []):
            if name not in layers:
                layers.append(name)
    if not layers:
        raise ValueError("no layers")
    return layers


def scan_layer(outer, name, allow, results):
    f = member_file(outer, name)
    if f is None:
        raise ValueError("layer missing")
    entries = 0
    with tarfile.open(fileobj=f, mode="r|*") as tf:
        for m in tf:
            entries += 1
            path = m.name.lstrip("./")
            low = path.lower()
            for rule, rx in NAME_RULES:
                if rx.search(low):
                    results.append((rule, klass(path), path, 0, 1))
            if not m.isfile() or m.size == 0 or m.size > MAX_FILE:
                continue
            base = low.rsplit("/", 1)[-1]
            if not (low.endswith(TEXT_EXT) or base.startswith(".env")):
                continue
            ef = tf.extractfile(m)
            if ef is None:
                continue
            data = ef.read()
            for rule, p, line, count in content_findings(path, data):
                results.append((rule, klass(p), p, line, count))
    return entries


def main(argv):
    if len(argv) < 2:
        print("usage: image-layer-scan.py <image.tar> [--allow file]", file=sys.stderr)
        return 2
    image = argv[1]
    allow_file = argv[argv.index("--allow") + 1] if "--allow" in argv else None
    try:
        allow = load_allow(allow_file)
        results, entries = [], 0
        with tarfile.open(image, "r:") as outer:
            layers = layer_paths(outer)
            for name in layers:
                entries += scan_layer(outer, name, allow, results)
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
        print("finding %s %s %s:%d x%d" % (rule, cls, path, line, count))
    print("scanned layers=%d entries=%d findings_blocking=%d findings_allowed=%d" % (len(layers), entries, blocking, allowed_n))
    return 1 if blocking else 0


sys.exit(main(sys.argv))
