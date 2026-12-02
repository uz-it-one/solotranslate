/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/*
 * Ported from mozilla-firefox/firefox@e031e2f9d340859e65a967a863f358e50ca390ab:
 *   toolkit/components/translations/content/translations-engine.worker.js
 *   (handleInitializationMessage, handleMessages)
 *
 * CHROME-PORT: one worker is one member of an EnginePool (offscreen document).
 *   - The pool, not this worker, owns the request queue. Upstream's WorkQueue
 *     (per-window FIFO with time budget) is replaced by pool-level scheduling,
 *     so this worker only ever has one batch in flight and has nothing to yield
 *     to. Discard/cancel therefore happen in the pool.
 *   - Models are read directly from OPFS (no copy through the offscreen page).
 *   - The compiled WebAssembly.Module is shared from the pool.
 *
 * Protocol (pool -> worker):
 *   { type: "initialize", wasmModule, models: [{ sourceLanguage, targetLanguage,
 *       modelName, files: { fileType: opfsPath } }], sourceLanguage,
 *       targetLanguage, workspace, isMocked, warmupText }
 *   { type: "translate-batch", batchId, items: [{ sourceText, isHTML }] }
 * Protocol (worker -> pool):
 *   { type: "initialization-success", timings }
 *   { type: "initialization-error", error }
 *   { type: "batch-response", batchId, targetTexts, inferenceMilliseconds }
 *   { type: "batch-error", batchId, error, fatal }
 */

"use strict";

importScripts(
  "../../vendor/bergamot/bergamot-translator.js",
  "bergamot-utils.js"
);

/* global BergamotUtils, BergamotEngine */

/** Set when the wasm instance aborted; the instance is unusable after this. */
let aborted = null;

async function readOpfsFile(opfsPath) {
  let dir = await navigator.storage.getDirectory();
  const parts = opfsPath.split("/");
  for (const part of parts.slice(0, -1)) {
    dir = await dir.getDirectoryHandle(part);
  }
  const handle = await dir.getFileHandle(parts.at(-1));
  return (await handle.getFile()).arrayBuffer();
}

addEventListener("message", handleInitializationMessage);

async function handleInitializationMessage({ data }) {
  if (data.type !== "initialize") {
    console.error("The engine worker received a message before it was initialized.");
    return;
  }
  removeEventListener("message", handleInitializationMessage);
  const start = performance.now();
  try {
    const { sourceLanguage, targetLanguage } = data;
    if (!sourceLanguage || !targetLanguage) {
      throw new Error("Worker initialization missing the language pair.");
    }

    let engine;
    const timings = {};
    // DEBUG-BEGIN (test/dev builds only; scripts/build.mjs strips DEBUG blocks from release builds)
    if (data.isMocked) {
      // eslint-disable-next-line no-undef -- defined in bergamot-utils.js (DEBUG block)
      engine = new MockedEngine(sourceLanguage, targetLanguage);
    }
    // DEBUG-END
    if (!engine) {
      const bergamot = await BergamotUtils.initializeWasm({
        wasmModule: data.wasmModule,
        initialMemory: data.initialMemory,
      });
      // Abort after initialization (e.g. a marian ABORT on malformed HTML)
      // kills the instance. Remember it so every later batch fails fast.
      bergamot.onAbort = what => {
        aborted = String(what);
      };
      timings.instantiate = performance.now() - start;

      const payloads = [];
      for (const model of data.models) {
        const files = {};
        for (const [fileType, opfsPath] of Object.entries(model.files)) {
          files[fileType] = await readOpfsFile(opfsPath);
        }
        payloads.push({
          sourceLanguage: model.sourceLanguage,
          targetLanguage: model.targetLanguage,
          modelName: model.modelName,
          files,
          workspace: data.workspace,
        });
      }
      timings.readModels = performance.now() - start - timings.instantiate;

      engine = new BergamotEngine(bergamot, sourceLanguage, targetLanguage, payloads, { cacheSize: data.cacheSize ?? 0 });
      timings.buildModels = performance.now() - start - timings.instantiate - timings.readModels;

      // CHROME-PORT: translate once before reporting ready. This absorbs the
      // lazy graph construction so the first real request is not penalized.
      if (data.warmupText) {
        engine.translateBatch([{ sourceText: data.warmupText, isHTML: false }]);
      }
    }
    timings.total = performance.now() - start;

    handleMessages(engine);
    postMessage({ type: "initialization-success", timings });
  } catch (error) {
    console.error(error);
    postMessage({ type: "initialization-error", error: String(error?.message ?? error) });
  }
}

function handleMessages(engine) {
  addEventListener("message", ({ data }) => {
    if (data.type !== "translate-batch") {
      console.warn("Unknown message type:", data.type);
      return;
    }
    const { batchId, items, cacheKey } = data;
    if (aborted) {
      postMessage({ type: "batch-error", batchId, error: aborted, fatal: true });
      return;
    }
    const start = performance.now();
    try {
      const targetTexts = engine.translateBatch(items, cacheKey);
      postMessage({
        type: "batch-response",
        batchId,
        targetTexts,
        inferenceMilliseconds: performance.now() - start,
      });
    } catch (error) {
      // With exceptions disabled in the wasm build, any engine failure is an
      // abort/trap that leaves the instance in an undefined state: fatal.
      postMessage({
        type: "batch-error",
        batchId,
        error: String(error?.message ?? error),
        fatal: true,
      });
    }
  });
}
