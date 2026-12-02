#!/usr/bin/env bash
# Vendor the Bergamot WASM engine exactly as Firefox ships it:
#   - bergamot-translator.wasm: the "bergamot-translator" record of the Remote
#     Settings collection "translations-wasm-v2" (downloaded at BUILD time and
#     bundled; MV3 forbids loading remote code at runtime).
#   - bergamot-translator.js: the emscripten glue from the Firefox tree at the
#     pinned revision (upstream/firefox, fetched by fetch-firefox-sources.sh).
# Both are MPL-2.0. The pair is pinned together and recorded in BUILD_INFO.json.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/extension/vendor/bergamot"
UP="$ROOT/upstream/firefox/toolkit/components/translations/bergamot-translator"
RS="${RS_BASE:-https://firefox.settings.services.mozilla.com/v1}"
CDN="${RS_CDN:-https://firefox-settings-attachments.cdn.mozilla.net}"
WANT_MAJOR="${BERGAMOT_MAJOR_VERSION:-4}"

[ -f "$UP/bergamot-translator.js" ] || { echo "Run scripts/fetch-firefox-sources.sh first" >&2; exit 1; }
mkdir -p "$OUT"
tmp="$(mktemp -d "${TMPDIR:-/tmp}/b4c.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT

curl -fsSL "$RS/buckets/main/collections/translations-wasm-v2/records" -o "$tmp/records.json"
python3 - "$tmp/records.json" "$WANT_MAJOR" > "$tmp/record.json" <<'EOF'
import json, sys
recs = [r for r in json.load(open(sys.argv[1]))["data"]
        if r.get("name") == "bergamot-translator"
        and r["version"].split(".")[0] == sys.argv[2]
        and not r.get("filter_expression")]
recs.sort(key=lambda r: [int(x) for x in r["version"].split(".")], reverse=True)
if not recs:
    sys.exit("no matching bergamot-translator record")
print(json.dumps(recs[0]))
EOF

read -r location hash version release revision < <(python3 -c '
import json,sys; r=json.load(open(sys.argv[1])); a=r["attachment"]
print(a["location"], a["hash"], r["version"], r.get("release",""), r.get("revision",""))' "$tmp/record.json")

curl -fsSL "$CDN/$location" -o "$tmp/engine.wasm.zst"
actual=$(shasum -a 256 "$tmp/engine.wasm.zst" | cut -d' ' -f1)
[ "$actual" = "$hash" ] || { echo "sha256 mismatch: $actual != $hash" >&2; exit 1; }

zstd -d -q -f "$tmp/engine.wasm.zst" -o "$OUT/bergamot-translator.wasm"
cp "$UP/bergamot-translator.js" "$OUT/bergamot-translator.js"
cp "$UP/LICENSE" "$OUT/LICENSE"

python3 - "$OUT" "$tmp/record.json" <<'EOF'
import hashlib, json, sys, os
out, rec = sys.argv[1], json.load(open(sys.argv[2]))
src = json.load(open(os.path.join(out, "../../../upstream/firefox/SOURCE.json")))
def sha(p): return hashlib.sha256(open(os.path.join(out, p), "rb").read()).hexdigest()
info = {
  "method": "prebuilt",
  "wasm": {
    "file": "bergamot-translator.wasm",
    "sha256": sha("bergamot-translator.wasm"),
    "size": os.path.getsize(os.path.join(out, "bergamot-translator.wasm")),
    "source": "remote-settings main/translations-wasm-v2",
    "recordId": rec["id"], "version": rec["version"],
    "release": rec.get("release"), "revision": rec.get("revision"),
    "attachmentSha256": rec["attachment"]["hash"],
  },
  "glue": {
    "file": "bergamot-translator.js",
    "sha256": sha("bergamot-translator.js"),
    "source": f'{src["repository"]}@{src["revision"]}:{src["path"]}/bergamot-translator/bergamot-translator.js',
  },
  "license": "MPL-2.0",
}
json.dump(info, open(os.path.join(out, "BUILD_INFO.json"), "w"), indent=2)
print(json.dumps(info, indent=2))
EOF
