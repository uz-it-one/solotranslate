// Loads the vendored Bergamot glue and the engine utilities into Node,
// pretending to be a worker, so unit tests can drive the real engine with
// local models (models-cache/<src>-<trg>-<arch>/, see scripts/fetch-test-models.mjs).
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "../../..");
globalThis.importScripts = () => {};
globalThis.self = globalThis;
globalThis.location = { href: "file:///" };
for (const f of ["extension/vendor/bergamot/bergamot-translator.js", "extension/src/engine/bergamot-utils.js"]) {
  vm.runInThisContext(await readFile(path.join(ROOT, f), "utf8"), { filename: f });
}

/** Model payload for BergamotEngine from a models-cache directory. */
export async function loadPayload(dir, workspace) {
  const manifest = JSON.parse(await readFile(path.join(dir, "manifest.json"), "utf8"));
  const files = {};
  for (const [type, { name }] of Object.entries(manifest)) {
    const buf = await readFile(path.join(dir, name));
    files[type] = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  }
  const [src, trg] = path.basename(dir).split("-");
  return { sourceLanguage: src, targetLanguage: trg, files, modelName: manifest.model.name, workspace };
}
