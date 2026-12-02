// D7: the Bergamot sentence cache never serves one origin's translations to
// another. Needs local models (models-cache/en-ko-base); skipped otherwise.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "../..");
const MODEL_DIR = path.join(ROOT, "models-cache/en-ko-base");

test("sentence cache is recreated when the origin changes", { skip: !existsSync(MODEL_DIR) && "no local models" }, async () => {
  const { loadPayload } = await import("./helpers/bergamot-node.mjs");
  const wasm = await readFile(path.join(ROOT, "extension/vendor/bergamot/bergamot-translator.wasm"));
  const bergamot = await BergamotUtils.initializeWasm({ wasmModule: await WebAssembly.compile(wasm) });
  const engine = new BergamotEngine(bergamot, "en", "ko", [await loadPayload(MODEL_DIR)], { cacheSize: 1024 });
  const tr = (key, text) => engine.translateBatch([{ sourceText: text, isHTML: false }], key)[0];
  const first = tr("https://a.test", "Hello world.");
  let t0 = performance.now();
  assert.equal(tr("https://a.test", "Hello world."), first);
  const cachedMs = performance.now() - t0;
  assert.equal(engine.serviceSwitches, 1);
  t0 = performance.now();
  assert.equal(tr("https://b.test", "Hello world."), first);
  const uncachedMs = performance.now() - t0;
  assert.equal(engine.serviceSwitches, 2, "a new origin gets a fresh service (empty cache)");
  assert.ok(uncachedMs > cachedMs, `other origin must not hit the cache (${uncachedMs} vs ${cachedMs} ms)`);
});
