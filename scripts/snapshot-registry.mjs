// Write a slim snapshot of the Remote Settings model registry, bundled as a
// fallback for when the live registry is unreachable (plan §2 decision 6).
// Usage: NODE_USE_ENV_PROXY=1 node scripts/snapshot-registry.mjs
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { DEFAULT_REGISTRY_BASE, MODELS_COLLECTION, DEFAULT_MODELS_BASE, GCS_INDEX_PATH, slimRecord } from "../extension/src/shared/registry.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const url = `${DEFAULT_REGISTRY_BASE}/buckets/main/collections/${MODELS_COLLECTION}/records`;
const res = await fetch(url);
if (!res.ok) throw new Error(`${res.status} ${url}`);
const { data } = await res.json();
const timestamp = Math.max(...data.map(r => r.last_modified ?? 0));
const out = path.join(ROOT, "extension/vendor/registry-snapshot.json");
await writeFile(out, JSON.stringify({ fetchedAt: Date.now(), timestamp, source: url, records: data.map(slimRecord) }));
console.log(`wrote ${data.length} records (timestamp ${timestamp}) to ${path.relative(ROOT, out)}`);

const gcsUrl = `${DEFAULT_MODELS_BASE}/${GCS_INDEX_PATH}`;
const gcs = await (await fetch(gcsUrl)).json();
const gcsOut = path.join(ROOT, "extension/vendor/models-index-snapshot.json");
await writeFile(gcsOut, JSON.stringify({ fetchedAt: Date.now(), source: gcsUrl, ...gcs }));
console.log(`wrote bucket index (${Object.keys(gcs.models).length} pairs) to ${path.relative(ROOT, gcsOut)}`);
