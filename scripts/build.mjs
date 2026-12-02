// Build the extension into build/extension (or build/extension-test with --test).
// --test adds test-only pages (tests/harness) and clones local models from
// models-cache/ (copy-on-write clones where supported) so tests can install them.
import { cp, rm, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import * as esbuild from "esbuild";

const ROOT = path.resolve(import.meta.dirname, "..");
const test = process.argv.includes("--test");
const OUT = path.join(ROOT, "build", test ? "extension-test" : "extension");

/** Lines from "// DEBUG-BEGIN" to "// DEBUG-END", inclusive. */
const DEBUG_BLOCK = /^[ \t]*\/\/ DEBUG-BEGIN[^\n]*\n[\s\S]*?^[ \t]*\/\/ DEBUG-END[^\n]*\n/gm;

/**
 * Release builds contain no debug code: log-level switches, the mocked
 * engine and DevTools hooks are wrapped in DEBUG blocks and removed here.
 */
async function stripDebugBlocks(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".js")) {
      continue;
    }
    const file = path.join(entry.parentPath, entry.name);
    const text = await readFile(file, "utf8");
    if (!text.includes("DEBUG-")) {
      continue;
    }
    const stripped = text.replace(DEBUG_BLOCK, "");
    if (/DEBUG-(BEGIN|END)/.test(stripped)) {
      throw new Error(`Unbalanced DEBUG block in ${path.relative(dir, file)}`);
    }
    await writeFile(file, stripped);
  }
}

export async function build({ testBuild = test, out = OUT, grantAllUrls = true } = {}) {
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });
  await cp(path.join(ROOT, "extension"), out, { recursive: true });
  if (!testBuild) {
    await stripDebugBlocks(path.join(out, "src"));
  }
  // Content scripts must be classic scripts: bundle the content entry.
  await esbuild.build({
    // From the copy, so a release bundle is built from the stripped sources.
    entryPoints: [path.join(out, "src/content/content-main.js")],
    outfile: path.join(out, "dist/content.js"),
    bundle: true,
    format: "iife",
    target: "chrome116",
    legalComments: "inline",
    sourcemap: testBuild ? "inline" : false,
    logLevel: "warning",
  });
  if (testBuild) {
    // Tests cannot produce the user gesture that activeTab needs.
    const manifestPath = path.join(out, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    if (grantAllUrls) {
      manifest.host_permissions.push("<all_urls>");
    }
    // Optional permissions are requested through a prompt tests cannot answer.
    manifest.permissions.push(...(manifest.optional_permissions ?? []));
    delete manifest.optional_permissions;
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
    await cp(path.join(ROOT, "tests/harness"), path.join(out, "test"), { recursive: true });
    const cache = path.join(ROOT, "models-cache");
    await mkdir(path.join(out, "test/models"), { recursive: true });
    for (const d of await readdir(cache, { withFileTypes: true }).catch(() => [])) {
      if (d.isDirectory() && d.name !== "corpus") {
        // Copy-on-write clone where the file system supports it (APFS, Btrfs).
        await cp(path.join(cache, d.name), path.join(out, "test/models", d.name), { recursive: true, mode: constants.COPYFILE_FICLONE });
      }
    }
  }
  return out;
}

if (import.meta.main) {
  console.log("built", path.relative(ROOT, await build()));
}
