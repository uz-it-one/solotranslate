/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/* Service worker: coordination only (no model bytes, no engine). */

import { MSG, CONTENT_MSG, CONTENT_SCRIPT_MESSAGES, isExtensionPageSender } from "../shared/messages.js";
import { loadSettings, computeWorkerCount, computePivotWorkerCount } from "../shared/settings.js";
import { clearTabSession, getTabSession } from "./tab-session.js";
import { ensureOffscreenDocument, closeOffscreenDocument, hasOffscreenDocument } from "./offscreen-manager.js";
import { getLanguageStates, getRecordsForLanguage } from "./registry-service.js";
import { listInstalledFiles, deleteInstalledFiles } from "../shared/model-store.js";
import {
  translateTab, translateTabAutomatically, detectTabLanguage, resolveTargetLanguage, pairStatus, sendToFrame, setBadge,
  continueTabSession,
} from "./tab-translation.js";

async function getTotalRamBytes() {
  try {
    return (await chrome.system.memory.getInfo()).capacity;
  } catch {
    return undefined;
  }
}

async function getEngineSettings() {
  const settings = await loadSettings();
  // The user's choice; "auto" uses cores and installed memory only.
  const hw = { hardwareConcurrency: navigator.hardwareConcurrency, totalRamBytes: await getTotalRamBytes() };
  const workerCount = computeWorkerCount(settings, hw);
  return {
    workerCount,
    autoWorkerCount: computeWorkerCount({ ...settings, workerCount: "auto" }, hw),
    pivotWorkerCount: computePivotWorkerCount(workerCount),
    idleTimeoutMs: settings.idleTimeoutMs,
    maxPools: settings.maxPools,
    batchWordBudget: settings.batchWordBudget,
    workspace: settings.workspace,
    // DEBUG-BEGIN (test/dev builds only; scripts/build.mjs strips DEBUG blocks from release builds)
    isMocked: settings.mockEngine,
    // DEBUG-END
    requestsInFlightPerWorker: settings.requestsInFlightPerWorker,
    engineCacheSize: settings.engineCacheSize,
    stagedStart: settings.stagedStart,
  };
}

/** Close the offscreen document once nothing uses it. */
async function maybeCloseOffscreen() {
  try {
    const status = await chrome.runtime.sendMessage({ type: MSG.OFFSCREEN_STATUS });
    if (status?.ok && !status.busy) {
      await closeOffscreenDocument();
    }
  } catch {
    // Offscreen document already gone.
  }
}

async function prewarm(sourceLanguage, targetLanguage) {
  const status = await pairStatus(sourceLanguage, targetLanguage);
  if (!status.installed) {
    return { started: false };
  }
  await ensureOffscreenDocument();
  // Do not wait for the engine: the caller only starts it.
  chrome.runtime.sendMessage({ type: MSG.OFFSCREEN_PREWARM, sourceLanguage, targetLanguage }).catch(() => {});
  return { started: true };
}

async function tabStatus(tabId) {
  let frames;
  try {
    frames = (
      await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: () => !!globalThis.__b4cContentLoaded })
    )
      .filter(r => r.result)
      .map(r => r.frameId);
  } catch {
    return { frames: [] };
  }
  const statuses = await Promise.all(
    frames.map(frameId => sendToFrame(tabId, frameId, { type: CONTENT_MSG.STATUS }).then(s => ({ frameId, ...s }), () => null))
  );
  return { frames: statuses.filter(Boolean) };
}

const handlers = {
  async [MSG.ENSURE_ENGINE_HOST]() {
    await ensureOffscreenDocument();
    return {};
  },
  async [MSG.GET_ENGINE_SETTINGS]() {
    return { settings: await getEngineSettings() };
  },
  async [MSG.PREWARM](message) {
    return prewarm(message.sourceLanguage, message.targetLanguage);
  },
  async [MSG.ENGINE_EVENT](message) {
    const type = message.event?.type;
    if (type === "all-pools-closed" || type === "download-finished") {
      await maybeCloseOffscreen();
    }
    return {};
  },
  async [MSG.LIST_LANGUAGES](message) {
    return getLanguageStates({ force: !!message.force });
  },
  async [MSG.REFRESH_REGISTRY]() {
    return getLanguageStates({ force: true });
  },
  async [MSG.DOWNLOAD_LANGUAGE](message) {
    const records = await getRecordsForLanguage(message.language);
    if (!records.length) {
      throw new Error(`No models available for "${message.language}"`);
    }
    await ensureOffscreenDocument();
    return chrome.runtime.sendMessage({ type: MSG.OFFSCREEN_DOWNLOAD, language: message.language, records });
  },
  async [MSG.CANCEL_DOWNLOAD](message) {
    if (await hasOffscreenDocument()) {
      await chrome.runtime.sendMessage({ type: MSG.OFFSCREEN_CANCEL_DOWNLOAD, language: message.language });
    }
    return {};
  },
  async [MSG.DOWNLOAD_STATUS]() {
    if (!(await hasOffscreenDocument())) {
      return { downloads: [] };
    }
    const status = await chrome.runtime.sendMessage({ type: MSG.OFFSCREEN_STATUS });
    return { downloads: status?.downloads ?? [] };
  },
  async [MSG.DELETE_LANGUAGE](message) {
    const { language } = message;
    if (language === "en") {
      throw new Error("English is the pivot language and has no files of its own.");
    }
    if (await hasOffscreenDocument()) {
      await chrome.runtime.sendMessage({ type: MSG.OFFSCREEN_CLOSE_POOLS });
    }
    const files = (await listInstalledFiles()).filter(f => f.sourceLanguage === language || f.targetLanguage === language);
    await deleteInstalledFiles(files.map(f => f.recordId));
    return { deleted: files.length };
  },
  async [MSG.GET_PAIR_STATUS](message) {
    return pairStatus(message.sourceLanguage, message.targetLanguage);
  },
  async [MSG.DETECT_TAB_LANGUAGE](message) {
    return { detection: await detectTabLanguage(message.tabId) };
  },
  async [MSG.TRANSLATE_TAB](message) {
    return translateTab(message);
  },
  async [MSG.TAB_STATUS](message) {
    return tabStatus(message.tabId);
  },
  async [MSG.POPUP_STATE](message) {
    const { tabId } = message;
    const settings = await loadSettings();
    const targetLanguage = await resolveTargetLanguage(settings);
    let detection = null;
    let error = null;
    try {
      detection = await detectTabLanguage(tabId);
    } catch (e) {
      // e.g. chrome:// pages or the Web Store cannot be scripted.
      error = String(e?.message ?? e);
    }
    const [tab, languages] = await Promise.all([tabStatus(tabId), getLanguageStates()]);
    return { detection, targetLanguage, tab, languages: languages.languages, error, settings };
  },
  async [MSG.CLEAR_TAB_SESSION](message) {
    await clearTabSession(message.tabId);
    return {};
  },
  async [MSG.GET_TAB_SESSION](message) {
    return { session: await getTabSession(message.tabId) };
  },
  async [MSG.PAGE_EVENT](message, sender) {
    const tabId = sender.tab?.id;
    if (tabId !== undefined && message.isTopFrame) {
      if (message.event === "complete") {
        setBadge(tabId, "done", message.targetLanguage);
      } else if (message.event === "engine-error") {
        setBadge(tabId, "error");
      }
    }
    return {};
  },
};

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const handler = handlers[message?.type];
  if (!handler) {
    return false;
  }
  if (!CONTENT_SCRIPT_MESSAGES.has(message.type) && !isExtensionPageSender(sender)) {
    sendResponse({ ok: false, error: "Not allowed from this context" });
    return false;
  }
  handler(message, sender).then(
    result => sendResponse({ ok: true, ...result }),
    error => sendResponse({ ok: false, error: String(error?.message ?? error) })
  );
  return true;
});

// Ports named "b4c-engine" are for the offscreen document only; the service
// worker must not answer them (onConnect fires in every extension context).

/* Context menu and keyboard shortcut ------------------------------------- */

const MENU_TRANSLATE = "b4c-translate-page";

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: MENU_TRANSLATE,
    title: chrome.i18n.getMessage("menuTranslatePage"),
    contexts: ["page", "selection", "frame"],
  });
});

async function translateFromGesture(tabId) {
  const result = await translateTabAutomatically(tabId).catch(error => ({ ok: false, reason: String(error?.message ?? error) }));
  if (!result.ok && (result.reason === "models-missing" || result.reason?.startsWith("unsupported-"))) {
    // The popup offers the missing languages or explains why the page cannot be translated.
    await chrome.action.openPopup?.().catch(() => chrome.runtime.openOptionsPage());
  } else if (!result.ok && result.reason !== "same-language") {
    setBadge(tabId, "error");
  }
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === MENU_TRANSLATE && tab?.id !== undefined) {
    translateFromGesture(tab.id);
  }
});

chrome.commands.onCommand.addListener((command, tab) => {
  if (command === "translate-page" && tab?.id !== undefined) {
    translateFromGesture(tab.id);
  }
});

/* Always-translate and prewarm on page load (needs optional <all_urls>) --- */

function siteOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

chrome.tabs.onRemoved.addListener(tabId => {
  clearTabSession(tabId);
});

/** Always-translate and prewarm for a page that finished loading. */
async function autoTranslateOnLoad(tabId, url) {
  const settings = await loadSettings();
  const wantsAlways = settings.alwaysTranslateLanguages.length > 0 || settings.alwaysTranslateSites.length > 0;
  if (!wantsAlways && !settings.prewarmOnDetect) {
    return;
  }
  const site = siteOf(url);
  if (settings.neverTranslateSites.includes(site)) {
    return;
  }
  if (!(await chrome.permissions.contains({ origins: ["<all_urls>"] }))) {
    return;
  }
  if (settings.alwaysTranslateSites.includes(site)) {
    await translateTabAutomatically(tabId);
    return;
  }
  if (settings.alwaysTranslateLanguages.length) {
    const r = await translateTabAutomatically(tabId, { requireAlways: true });
    if (!r.ok && settings.prewarmOnDetect && r.sourceLanguage) {
      await prewarm(r.sourceLanguage, r.targetLanguage);
    }
    return;
  }
  if (!settings.prewarmOnDetect) {
    return;
  }
  const detection = await detectTabLanguage(tabId);
  const targetLanguage = await resolveTargetLanguage(settings);
  if (detection?.language && detection.language !== targetLanguage) {
    await prewarm(detection.language, targetLanguage);
  }
}

chrome.tabs.onUpdated.addListener(async (tabId, change, tab) => {
  if (change.status === "loading") {
    setBadge(tabId, "none");
    return;
  }
  if (change.status !== "complete") {
    return;
  }
  // Keep translating while the user moves around the same site.
  try {
    if (await continueTabSession(tabId)) {
      return;
    }
  } catch (error) {
    console.warn("Continuing the translation failed:", error);
  }
  if (!/^https?:/.test(tab.url ?? "")) {
    return;
  }
  try {
    await autoTranslateOnLoad(tabId, tab.url);
  } catch (error) {
    console.warn("Auto translation failed:", error);
  }
});
