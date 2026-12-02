// Build-time resolver (decision D6): for model pairs whose shipped export is
// not listed in the bucket index, search the public bucket for the export
// whose model file decompresses to the Remote Settings record's hash, then
// verify every file of that export the same way. Writes
// extension/vendor/models-overrides.json: { <modelHash>: { fileType: path } }.
// Usage: NODE_USE_ENV_PROXY=1 node scripts/resolve-model-locations.mjs
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  selectRecords, desktopReleaseEnv, attachDownloadLocations, unlocatedPairs, gcsPairKey, DEFAULT_MODELS_BASE,
} from "../extension/src/shared/registry.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const BUCKET = "moz-fx-translations-data--303e-prod-translations-data";
const vendor = p => path.join(ROOT, "extension/vendor", p);
const sha256 = b => createHash("sha256").update(b).digest("hex");

const snapshot = JSON.parse(await readFile(vendor("registry-snapshot.json")));
const index = JSON.parse(await readFile(vendor("models-index-snapshot.json")));
const selected = selectRecords(snapshot.records, { env: desktopReleaseEnv("mac") });
const missing = unlocatedPairs(selected, attachDownloadLocations(selected, index));
console.log("pairs to resolve:", missing.join(" "));

async function listExports(prefix) {
  const dirs = new Map();
  let pageToken;
  do {
    const url = new URL(`https://storage.googleapis.com/storage/v1/b/${BUCKET}/o`);
    url.searchParams.set("prefix", prefix);
    url.searchParams.set("fields", "items(name,size),nextPageToken");
    url.searchParams.set("maxResults", "1000");
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const data = await (await fetch(url)).json();
    for (const item of data.items ?? []) {
      const m = /^(.*\/exported)\/([^/]+)\.gz$/.exec(item.name);
      if (m) {
        if (!dirs.has(m[1])) dirs.set(m[1], []);
        dirs.get(m[1]).push(m[2]);
      }
    }
    pageToken = data.nextPageToken;
  } while (pageToken);
  return dirs;
}

async function fetchHash(objectPath) {
  const res = await fetch(`${DEFAULT_MODELS_BASE}/${objectPath}`);
  if (!res.ok) throw new Error(`${res.status} ${objectPath}`);
  return sha256(gunzipSync(Buffer.from(await res.arrayBuffer())));
}

const typeOf = name =>
  name.startsWith("model.") ? "model" : name.startsWith("lex.") ? "lex" : name.startsWith("srcvocab.") ? "srcvocab"
    : name.startsWith("trgvocab.") ? "trgvocab" : name.startsWith("vocab.") ? "vocab" : null;

const overrides = {};
for (const pair of missing) {
  const [src, trg] = pair.split(",");
  const group = selected.filter(r => r.sourceLanguage === src && r.targetLanguage === trg);
  const model = group.find(r => r.fileType === "model");
  const exportsByDir = await listExports(`models/${gcsPairKey(src, trg)}/`);
  let found = null;
  for (const [dir, names] of exportsByDir) {
    const modelName = names.find(n => typeOf(n) === "model" && n.endsWith(".bin"));
    if (!modelName) continue;
    const hash = await fetchHash(`${dir}/${modelName}.gz`);
    process.stdout.write(`  ${pair} ${dir.split("/").at(-2)} ${hash === model.decompressedHash ? "MATCH" : "-"}\n`);
    if (hash !== model.decompressedHash) continue;
    const files = {};
    for (const r of group) {
      const candidates = names.filter(n => typeOf(n) === r.fileType);
      for (const n of candidates) {
        if (r.fileType === "model" || (await fetchHash(`${dir}/${n}.gz`)) === r.decompressedHash) {
          files[r.fileType] = `${dir}/${n}.gz`;
          break;
        }
      }
    }
    if (group.every(r => files[r.fileType])) {
      found = files;
      break;
    }
  }
  if (found) {
    overrides[model.decompressedHash] = found;
    console.log(`resolved ${pair}`);
  } else {
    console.log(`UNRESOLVED ${pair}`);
  }
}
await writeFile(vendor("models-overrides.json"), JSON.stringify(overrides, null, 2) + "\n");
console.log(`wrote ${Object.keys(overrides).length} overrides`);
