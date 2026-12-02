#!/usr/bin/env bash
# Fetch the Firefox Translations component sources at a pinned revision into
# upstream/firefox/ so ported files can be diffed against their originals.
#
# Source: https://github.com/mozilla-firefox/firefox (MPL-2.0)
set -euo pipefail

FIREFOX_SHA="${FIREFOX_SHA:-e031e2f9d340859e65a967a863f358e50ca390ab}"
SUBDIR="toolkit/components/translations"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/upstream/firefox/$SUBDIR"

# Skip large binary / generated artifacts we never port.
EXCLUDE_REGEX='^(cld2/|docs/img/|tests/browser/.*\.(png|jpg|gif|webp|pdf)$)'

api() { curl -fsSL -H "Accept: application/vnd.github+json" "$@"; }

# Resolve the tree sha of the translations directory at the pinned commit.
parent_tree=$(api "https://api.github.com/repos/mozilla-firefox/firefox/contents/toolkit/components?ref=$FIREFOX_SHA" \
  | python3 -c 'import sys,json; print(next(e["sha"] for e in json.load(sys.stdin) if e["name"]=="translations"))')

files=$(api "https://api.github.com/repos/mozilla-firefox/firefox/git/trees/$parent_tree?recursive=1" \
  | python3 -c 'import sys,json; d=json.load(sys.stdin); assert not d.get("truncated"); [print(e["path"]) for e in d["tree"] if e["type"]=="blob"]' \
  | grep -Ev "$EXCLUDE_REGEX")

rm -rf "$OUT"
mkdir -p "$OUT"
count=0
for f in $files; do
  mkdir -p "$OUT/$(dirname "$f")"
  curl -fsSL "https://raw.githubusercontent.com/mozilla-firefox/firefox/$FIREFOX_SHA/$SUBDIR/$f" -o "$OUT/$f"
  count=$((count + 1))
done

cat > "$ROOT/upstream/firefox/SOURCE.json" <<EOF
{
  "repository": "https://github.com/mozilla-firefox/firefox",
  "revision": "$FIREFOX_SHA",
  "path": "$SUBDIR",
  "license": "MPL-2.0",
  "fileCount": $count
}
EOF
echo "Fetched $count files into $OUT"
