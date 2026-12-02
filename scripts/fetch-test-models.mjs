// Test fixture helper: download + verify + decompress model files for the
// given pairs into models-cache/<src>-<trg>-<architecture>/<name>, which the
// test build installs (tests/harness). Uses the zstd CLI.
// Usage: node scripts/fetch-test-models.mjs en-ko ja-en [--arch base|base-memory|tiny|desktop]
import { createHash } from "node:crypto";
import { mkdir, writeFile, readFile, access } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import path from "node:path";

const RS = "https://firefox.settings.services.mozilla.com/v1";
const CDN = "https://firefox-settings-attachments.cdn.mozilla.net";
const ROOT = path.resolve(import.meta.dirname, "..");
const CACHE = path.join(ROOT, "models-cache");

const args = process.argv.slice(2);
const archArg = args.includes("--arch") ? args[args.indexOf("--arch") + 1] : "desktop";
const pairs = args.filter((a, i) => /^[a-z]{2,3}(-[A-Za-z]+)?-[a-z]{2,3}$/.test(a) && args[i - 1] !== "--arch");

const sha256 = buf => createHash("sha256").update(buf).digest("hex");
const exists = p => access(p).then(() => true, () => false);

const { data } = await (await fetch(`${RS}/buckets/main/collections/translations-models-v2/records`)).json();
await mkdir(CACHE, { recursive: true });
await writeFile(path.join(CACHE, "records.json"), JSON.stringify(data));

// "desktop": mimic Firefox desktop -> drop records whose filter targets Android only.
const desktopOk = r => !r.filter_expression || !/OS == 'Android'/.test(r.filter_expression);

for (const pair of pairs) {
  const [src, trg] = pair.split("-");
  let recs = data.filter(r => r.sourceLanguage === src && r.targetLanguage === trg && r.version.startsWith("3."));
  recs = archArg === "desktop" ? recs.filter(desktopOk) : recs.filter(r => r.architecture === archArg);
  if (!recs.length) { console.log(`${pair}: no records for ${archArg}`); continue; }
  // newest version per fileType
  const byType = new Map();
  for (const r of recs) {
    const prev = byType.get(r.fileType);
    if (!prev || r.version.localeCompare(prev.version, undefined, { numeric: true }) > 0) byType.set(r.fileType, r);
  }
  const arch = [...byType.values()][0].architecture;
  const dir = path.join(CACHE, `${src}-${trg}-${arch}`);
  await mkdir(dir, { recursive: true });
  const manifest = {};
  for (const r of byType.values()) {
    const out = path.join(dir, r.name);
    manifest[r.fileType] = { name: r.name, version: r.version, architecture: r.architecture, size: r.decompressedSize };
    if (await exists(out) && sha256(await readFile(out)) === r.decompressedHash) { console.log(`ok   ${pair} ${r.name}`); continue; }
    const t0 = Date.now();
    const zst = Buffer.from(await (await fetch(`${CDN}/${r.attachment.location}`)).arrayBuffer());
    if (sha256(zst) !== r.attachment.hash) throw new Error(`hash mismatch ${r.name}`);
    await writeFile(out + ".zst", zst);
    execFileSync("zstd", ["-d", "-q", "-f", "--rm", out + ".zst", "-o", out]);
    if (sha256(await readFile(out)) !== r.decompressedHash) throw new Error(`decompressed hash mismatch ${r.name}`);
    console.log(`got  ${pair} ${r.name} ${(zst.length / 1e6).toFixed(1)}MB in ${Date.now() - t0}ms`);
  }
  await writeFile(path.join(dir, "manifest.json"), JSON.stringify(manifest, null, 2));
}
