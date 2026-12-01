#!/usr/bin/env bash
# Builds pgTAP's plain-SQL install script (no extension, no superuser file
# access, no root) from a pinned, checksum-verified release and prints its path.
# pgTAP is MIT-licensed (https://github.com/theory/pgtap). Used by run.sh.
set -euo pipefail

VERSION="1.3.4"
SHA256="d2c951afb296a001d21785611a8e966e3f8fa3f5bfbd929396a5130c0152f314"
URL="https://github.com/theory/pgtap/archive/refs/tags/v${VERSION}.tar.gz"
cache="${PGTAP_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/braavolabs-pgtap-${VERSION}}"
out="${cache}/pgtap.sql"

if [ ! -s "$out" ]; then
  mkdir -p "$cache/src"
  curl -fsSL --proto '=https' --retry 3 --max-time 120 -o "$cache/pgtap.tar.gz" "$URL"
  got="$( (sha256sum "$cache/pgtap.tar.gz" 2>/dev/null || shasum -a 256 "$cache/pgtap.tar.gz") | cut -d' ' -f1)"
  if [ "$got" != "$SHA256" ]; then
    echo "pgTAP checksum mismatch: expected $SHA256, got $got" >&2
    rm -f "$cache/pgtap.tar.gz"
    exit 1
  fi
  tar -xzf "$cache/pgtap.tar.gz" -C "$cache/src" "pgtap-${VERSION}/sql/pgtap.sql.in"
  # Same three substitutions pgTAP's own Makefile applies for a modern server.
  sed -e 's,MODULE_PATHNAME,pgtap,g' -e 's,__OS__,linux,g' -e 's,__VERSION__,1.3,g' \
    "$cache/src/pgtap-${VERSION}/sql/pgtap.sql.in" > "$out.tmp"
  mv "$out.tmp" "$out"
fi
echo "$out"
