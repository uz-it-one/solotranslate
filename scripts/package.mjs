// Build the production extension and zip it for the Chrome Web Store.
// Usage: node scripts/package.mjs
import { execFileSync } from "node:child_process";
import { readFile, readdir, stat, rm, mkdir } from "node:fs/promises";
import path from "node:path";
import { build } from "./build.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const out = await build({ testBuild: false, out: path.join(ROOT, "build/extension") });
const manifest = JSON.parse(await readFile(path.join(out, "manifest.json"), "utf8"));

// --- Policy checks -------------------------------------------------------
const problems = [];
if (manifest.host_permissions.includes("<all_urls>")) problems.push("<all_urls> must stay optional");
if (manifest.permissions.includes("privacy") || !manifest.optional_permissions?.includes("privacy")) problems.push("privacy must stay optional (options toggle)");
if (!manifest.content_security_policy?.extension_pages?.includes("'wasm-unsafe-eval'")) problems.push("CSP must allow wasm");
if (/https?:/.test(manifest.content_security_policy.extension_pages)) problems.push("CSP must not allow remote scripts");

async function* walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(p);
    else yield p;
  }
}
let bytes = 0;
for await (const file of walk(out)) {
  bytes += (await stat(file)).size;
  if (!/\.(js|mjs|html)$/.test(file)) continue;
  const text = await readFile(file, "utf8");
  // MV3: no remotely hosted code (scripts or wasm fetched from the network).
  if (/<script[^>]+src=["']https?:/i.test(text) || /importScripts\(\s*["']https?:/.test(text) || /import\s*\(\s*["']https?:/.test(text)) {
    problems.push(`remote code reference in ${path.relative(out, file)}`);
  }
  // Debug code (DEBUG blocks: log-level switch, mocked engine, DevTools hooks)
  // must not ship.
  const debug = text.match(/DEBUG-(BEGIN|END)|\b(MockedEngine|setLogLevel|b4cEngineHost|mockEngine)\b/);
  if (debug) {
    problems.push(`debug code (${debug[0]}) in ${path.relative(out, file)}`);
  }
}
await stat(path.join(out, "test")).then(() => problems.push("test harness must not ship"), () => {});
for (const required of ["vendor/bergamot/bergamot-translator.wasm", "vendor/bergamot/bergamot-translator.js", "dist/content.js", "vendor/registry-snapshot.json", "vendor/models-index-snapshot.json", "vendor/models-overrides.json"]) {
  await stat(path.join(out, required)).catch(() => problems.push(`missing ${required}`));
}
if (problems.length) {
  console.error("Package checks failed:\n - " + problems.join("\n - "));
  process.exit(1);
}

// --- Zip -------------------------------------------------------------------
const distDir = path.join(ROOT, "dist");
await mkdir(distDir, { recursive: true });
const zip = path.join(distDir, `bergamot4chrome-${manifest.version}.zip`);
await rm(zip, { force: true });
execFileSync("zip", ["-q", "-r", "-X", zip, ".", "-x", "*.DS_Store", "icons/icon.svg"], { cwd: out });
const zipSize = (await stat(zip)).size;
console.log(`checks passed; ${(bytes / 1e6).toFixed(1)} MB unpacked, ${(zipSize / 1e6).toFixed(1)} MB zipped -> ${path.relative(ROOT, zip)}`);
console.log("permissions:", manifest.permissions.join(", "));
console.log("host_permissions:", manifest.host_permissions.join(", "));
console.log("optional_permissions:", (manifest.optional_permissions ?? []).join(", "));
console.log("optional_host_permissions:", (manifest.optional_host_permissions ?? []).join(", "));
