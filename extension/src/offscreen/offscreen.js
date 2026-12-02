/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/*
 * Offscreen document entry (reason: WORKERS). Hosts the translation engine
 * pools. Only chrome.runtime is available here, so settings come from the
 * service worker.
 */

import { EngineHost } from "./engine-host.js";
import { resolveInstalledModels } from "../shared/model-store.js";
import { MSG, isExtensionPageSender } from "../shared/messages.js";
import { Downloader, cleanupPartialFiles } from "./downloader.js";

const WASM_URL = chrome.runtime.getURL("vendor/bergamot/bergamot-translator.wasm");

/** @type {Promise<WebAssembly.Module> | null} */
let wasmModulePromise = null;
function getWasmModule() {
  wasmModulePromise ??= WebAssembly.compileStreaming(fetch(WASM_URL)).catch(error => {
    wasmModulePromise = null;
    throw error;
  });
  return wasmModulePromise;
}

async function getSettings() {
  const response = await chrome.runtime.sendMessage({ type: MSG.GET_ENGINE_SETTINGS });
  if (!response?.ok) {
    throw new Error(response?.error ?? "Could not read engine settings");
  }
  return response.settings;
}

const host = new EngineHost({
  getSettings,
  resolveModels: resolveInstalledModels,
  getWasmModule,
  onEvent(event) {
    chrome.runtime.sendMessage({ type: MSG.ENGINE_EVENT, event }).catch(() => {});
  },
});
host.listen();

const downloader = new Downloader({
  onProgress(state) {
    chrome.runtime.sendMessage({ type: MSG.DOWNLOAD_PROGRESS, state }).catch(() => {});
    if (state.state !== "downloading") {
      // Let the service worker re-check whether this document is still needed.
      chrome.runtime.sendMessage({ type: MSG.ENGINE_EVENT, event: { type: "download-finished", language: state.language } }).catch(() => {});
    }
  },
});
cleanupPartialFiles().catch(error => console.warn("Cleanup of partial downloads failed:", error));

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Content scripts' messages reach this document too; only the extension
  // itself may control the engine and downloads.
  if (!isExtensionPageSender(sender)) {
    return false;
  }
  switch (message?.type) {
    case MSG.OFFSCREEN_PREWARM:
      // Start the engine for a pair ahead of the first request.
      host
        .getOrCreatePool(message.sourceLanguage, message.targetLanguage)
        .then(() => sendResponse({ ok: true }), error => sendResponse({ ok: false, error: String(error?.message ?? error) }));
      return true;
    case MSG.OFFSCREEN_STATUS:
      sendResponse({
        ok: true,
        pools: host.snapshot(),
        ports: host.ports.size,
        downloads: downloader.status(),
        busy: host.ports.size > 0 || host.pools.size > 0 || downloader.isBusy(),
      });
      return false;
    case MSG.OFFSCREEN_DOWNLOAD:
      // Answer immediately; progress is broadcast with DOWNLOAD_PROGRESS.
      downloader.downloadLanguage(message.language, message.records);
      sendResponse({ ok: true });
      return false;
    case MSG.OFFSCREEN_CANCEL_DOWNLOAD:
      downloader.cancel(message.language);
      sendResponse({ ok: true });
      return false;
    case MSG.OFFSCREEN_CLOSE_POOLS:
      for (const key of [...host.pools.keys()]) {
        host.closePool(key, "requested");
      }
      sendResponse({ ok: true });
      return false;
  }
  return false;
});

// DEBUG-BEGIN (test/dev builds only; scripts/build.mjs strips DEBUG blocks from release builds)
// Inspect the engine pools from DevTools.
globalThis.b4cEngineHost = host;
// DEBUG-END
