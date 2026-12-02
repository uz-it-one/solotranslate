/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/*
 * Registry access for the service worker: live Remote Settings records,
 * cached in chrome.storage.local for 24 h, with the bundled snapshot as a
 * fallback (Firefox relies on Remote Settings' own sync/dump for this).
 */

import {
  MODELS_COLLECTION, GCS_INDEX_PATH, selectRecords, desktopReleaseEnv, slimRecord, recordsForLanguage, listLanguages,
  attachDownloadLocations,
} from "../shared/registry.js";
import { listInstalledFiles, groupDirectModels } from "../shared/model-store.js";
import { loadSettings } from "../shared/settings.js";

const CACHE_KEY = "registryCache";
const INDEX_CACHE_KEY = "modelsIndexCache";
const TTL_MS = 24 * 60 * 60 * 1000;

let envPromise = null;
function getEnv() {
  envPromise ??= chrome.runtime.getPlatformInfo().then(info => desktopReleaseEnv(info.os));
  return envPromise;
}

async function fetchLive(baseUrl) {
  const url = `${baseUrl}/buckets/main/collections/${MODELS_COLLECTION}/records`;
  const response = await fetch(url, { credentials: "omit", cache: "no-store" });
  if (!response.ok) {
    throw new Error(`Registry HTTP ${response.status}`);
  }
  const { data } = await response.json();
  return {
    fetchedAt: Date.now(),
    timestamp: Math.max(0, ...data.map(r => r.last_modified ?? 0)),
    source: "live",
    records: data.map(slimRecord),
  };
}

async function loadBundled(file) {
  return { ...(await (await fetch(chrome.runtime.getURL(`vendor/${file}`))).json()), source: "snapshot" };
}

/** Mozilla's public bucket index (decision D6), cached like the registry. */
async function getModelsIndex({ force = false } = {}) {
  const { [INDEX_CACHE_KEY]: cached } = await chrome.storage.local.get(INDEX_CACHE_KEY);
  if (!force && cached && Date.now() - cached.fetchedAt < TTL_MS) {
    return cached;
  }
  const settings = await loadSettings();
  try {
    const response = await fetch(`${settings.modelsBaseUrl}/${GCS_INDEX_PATH}`, { credentials: "omit", cache: "no-store" });
    if (!response.ok) {
      throw new Error(`Models index HTTP ${response.status}`);
    }
    const index = { ...(await response.json()), fetchedAt: Date.now(), source: "live" };
    // Keep only what attachDownloadLocations needs.
    for (const entries of Object.values(index.models)) {
      for (const e of entries) {
        delete e.metrics;
        delete e.modelStatistics;
      }
    }
    await chrome.storage.local.set({ [INDEX_CACHE_KEY]: index });
    return index;
  } catch (error) {
    console.warn("Models index fetch failed, using cached/snapshot index:", error);
    return cached ?? loadBundled("models-index-snapshot.json");
  }
}

let overridesPromise = null;
function getOverrides() {
  overridesPromise ??= fetch(chrome.runtime.getURL("vendor/models-overrides.json")).then(r => r.json());
  return overridesPromise;
}

/**
 * @param {{ force?: boolean }} [options]
 * @returns {Promise<{ fetchedAt: number, timestamp: number, source: string, records: any[] }>}
 */
export async function getRawRegistry({ force = false } = {}) {
  const { [CACHE_KEY]: cached } = await chrome.storage.local.get(CACHE_KEY);
  if (!force && cached && Date.now() - cached.fetchedAt < TTL_MS) {
    return cached;
  }
  const settings = await loadSettings();
  try {
    const live = await fetchLive(settings.registryBaseUrl);
    await chrome.storage.local.set({ [CACHE_KEY]: live });
    return live;
  } catch (error) {
    console.warn("Registry fetch failed, using cached/snapshot records:", error);
    if (cached) {
      return cached;
    }
    return loadBundled("registry-snapshot.json");
  }
}

/** Firefox-selected records that can be downloaded (with `download.url`). */
export async function getSelectedRecords(options) {
  const [raw, index, overrides, settings] = await Promise.all([
    getRawRegistry(options), getModelsIndex(options), getOverrides(), loadSettings(),
  ]);
  const selected = selectRecords(raw.records, { env: await getEnv() });
  return { ...raw, records: attachDownloadLocations(selected, index, overrides, settings.modelsBaseUrl) };
}

/**
 * Install state of every downloadable language.
 * state: "installed" | "update-available" | "partial" | "not-installed"
 */
export async function getLanguageStates(options) {
  const { records, source, fetchedAt } = await getSelectedRecords(options);
  const installed = await listInstalledFiles();
  const installedIds = new Set(installed.map(f => f.recordId));
  const direct = groupDirectModels(installed);
  const languages = listLanguages(records).map(info => {
    const needed = recordsForLanguage(records, info.language);
    const have = needed.filter(r => installedIds.has(r.id)).length;
    const usable =
      direct.has(`${info.language},en`) && direct.has(`en,${info.language}`);
    let state = "not-installed";
    if (have === needed.length) {
      state = "installed";
    } else if (usable) {
      state = "update-available";
    } else if (have > 0 || installed.some(f => f.sourceLanguage === info.language || f.targetLanguage === info.language)) {
      state = "partial";
    }
    const installedBytes = installed
      .filter(f => f.sourceLanguage === info.language || f.targetLanguage === info.language)
      .reduce((a, f) => a + (f.size ?? 0), 0);
    return { ...info, state, installedBytes };
  });
  return { languages, source, fetchedAt };
}

export async function getRecordsForLanguage(language, options) {
  const { records } = await getSelectedRecords(options);
  return recordsForLanguage(records, language);
}
