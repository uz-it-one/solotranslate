/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/*
 * Settings defaults and derived engine sizing (decisions D2/D3).
 * Persisted values live in chrome.storage.local under "settings".
 */

export const DEFAULT_SETTINGS = Object.freeze({
  /** "auto" or a positive integer chosen by the user (D13: back to a user setting). */
  workerCount: "auto",
  /** Upper bound for "auto" (user decision D3). */
  maxAutoWorkers: 6,
  /** Engine pools are closed after this much idle time. */
  idleTimeoutMs: 5 * 60 * 1000,
  /** At most this many language-pair pools stay alive at once. */
  maxPools: 2,
  /** Word budget of an engine batch (D0 "Batching"). */
  batchWordBudget: 1024,
  /** Page-side requests kept in flight per engine worker (Phase 5 tuning). */
  requestsInFlightPerWorker: 4,
  /** Bergamot sentence cache entries per worker and origin (D7; 0 = off as in Firefox). */
  engineCacheSize: 8192,
  /** Start workers 2..N when worker 1 is ready ("ready") or after the first response ("first-response"). */
  stagedStart: "first-response",
  /** Marian workspace in MB (D0: no measurable effect; upstream value). */
  workspace: 128,
  /** Model architecture preference (user decision D2). */
  architecture: "base",
  /** Target language; "auto" means the browser UI language. */
  targetLanguage: "auto",
  /** Prewarm the engine when a page in an installed language is detected. */
  prewarmOnDetect: false,
  neverTranslateSites: [],
  alwaysTranslateSites: [],
  alwaysTranslateLanguages: [],
  /** Remote Settings API base (model records) and Mozilla's public model bucket (D6). */
  registryBaseUrl: "https://firefox.settings.services.mozilla.com/v1",
  modelsBaseUrl: "https://storage.googleapis.com/moz-fx-translations-data--303e-prod-translations-data",
  // DEBUG-BEGIN (test/dev builds only; scripts/build.mjs strips DEBUG blocks from release builds)
  /** Use the mocked engine (uppercases text) for pipeline tests without models. */
  mockEngine: false,
  // DEBUG-END
});

/** Estimated memory of one `base` engine worker (D0: ~470 MB measured). */
export const WORKER_MEMORY_BYTES = 500 * 1024 * 1024;

/**
 * Number of engine workers for a direct language pair (D3, D13). "auto" is
 * derived from static facts only (logical cores, installed memory); nothing
 * is benchmarked.
 *
 * auto: clamp(min(hardwareConcurrency - 2, floor(totalRAM * 0.25 / 500MB)), 1, maxAutoWorkers)
 *
 * @param {{ workerCount: "auto" | number, maxAutoWorkers: number }} settings
 * @param {{ hardwareConcurrency: number, totalRamBytes?: number }} hw
 */
export function computeWorkerCount(settings, hw) {
  if (settings.workerCount !== "auto") {
    const n = Math.floor(Number(settings.workerCount));
    return Number.isFinite(n) && n >= 1 ? Math.min(n, 16) : 1;
  }
  const byCpu = Math.max(1, (hw.hardwareConcurrency || 2) - 2);
  const byMemory = hw.totalRamBytes
    ? Math.max(1, Math.floor((hw.totalRamBytes * 0.25) / WORKER_MEMORY_BYTES))
    : 2;
  return Math.max(1, Math.min(byCpu, byMemory, settings.maxAutoWorkers));
}

/**
 * Pivot pairs hold two models per worker, so use about 2/3 of the workers to
 * keep peak memory comparable (D3).
 *
 * @param {number} workerCount
 */
export function computePivotWorkerCount(workerCount) {
  return Math.max(1, Math.floor((workerCount * 2) / 3));
}

// Pages are always translated in full ("content-eager"; D11).

/** Settings removed in later versions (D11); ignored if still stored. */
const OBSOLETE_KEYS = ["translationsMode"];

/**
 * @param {chrome.storage.StorageArea} [area]
 * @returns {Promise<typeof DEFAULT_SETTINGS>}
 */
export async function loadSettings(area = chrome.storage.local) {
  const { settings } = await area.get("settings");
  const merged = { ...DEFAULT_SETTINGS, ...(settings ?? {}) };
  for (const key of OBSOLETE_KEYS) {
    delete merged[key];
  }
  return merged;
}

/**
 * @param {Partial<typeof DEFAULT_SETTINGS>} patch
 * @param {chrome.storage.StorageArea} [area]
 */
export async function saveSettings(patch, area = chrome.storage.local) {
  const current = await loadSettings(area);
  const next = { ...current, ...patch };
  await area.set({ settings: next });
  return next;
}
