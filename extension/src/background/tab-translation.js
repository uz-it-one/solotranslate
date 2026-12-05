/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/*
 * "Translate this tab" logic shared by the popup, the context menu, the
 * keyboard shortcut and always-translate. Plays the role of Firefox's
 * TranslationsParent page flow (detected language, target language, model
 * availability).
 */

import { MSG, CONTENT_MSG } from "../shared/messages.js";
import { loadSettings } from "../shared/settings.js";
import { listInstalledFiles, groupDirectModels, findModelChain } from "../shared/model-store.js";
import { TranslationsUtils } from "../shared/translations-utils.js";
import { ensureOffscreenDocument } from "./offscreen-manager.js";
import { getTabSession, setTabSession, clearTabSession, tabOrigin } from "./tab-session.js";

export const CONTENT_SCRIPT = "dist/content.js";

/** Inject the content script (idempotent) and return the frame ids it runs in. */
export async function injectContent(tabId, allFrames) {
  const results = await chrome.scripting.executeScript({ target: { tabId, allFrames }, files: [CONTENT_SCRIPT] });
  return results.map(r => r.frameId);
}

export function sendToFrame(tabId, frameId, message) {
  return chrome.tabs.sendMessage(tabId, message, { frameId });
}

/** The user's target language: setting, else the browser UI language. */
export async function resolveTargetLanguage(settings) {
  const s = settings ?? (await loadSettings());
  if (s.targetLanguage && s.targetLanguage !== "auto") {
    return s.targetLanguage;
  }
  const ui = chrome.i18n.getUILanguage();
  try {
    const locale = new Intl.Locale(ui);
    if (locale.language === "zh") {
      return (locale.script ?? locale.maximize().script) === "Hant" ? "zh-Hant" : "zh-Hans";
    }
    return locale.language;
  } catch {
    return "en";
  }
}

export async function detectTabLanguage(tabId) {
  await injectContent(tabId, false);
  return sendToFrame(tabId, 0, { type: CONTENT_MSG.DETECT });
}

/** Is a direct or pivot model chain installed for this pair? */
export async function pairStatus(sourceLanguage, targetLanguage) {
  const direct = groupDirectModels(await listInstalledFiles());
  const chain = findModelChain(direct, sourceLanguage, targetLanguage);
  // A language is missing if the direction this pair needs is not installed.
  const missingLanguages = [];
  if (!chain) {
    if (sourceLanguage !== "en" && !direct.has(`${sourceLanguage},en`)) {
      missingLanguages.push(sourceLanguage);
    }
    if (targetLanguage !== "en" && !direct.has(`en,${targetLanguage}`)) {
      missingLanguages.push(targetLanguage);
    }
  }
  return { installed: !!chain, pivot: chain?.length === 2, missingLanguages };
}

/**
 * Translate every frame of a tab.
 *
 * @returns {Promise<{ frames: Array<{ frameId: number, ok: boolean, error?: string }> }>}
 */
export async function translateTab({ tabId, sourceLanguage, targetLanguage, logLevel }) {
  const frames = await injectContent(tabId, true);
  await ensureOffscreenDocument();
  setBadge(tabId, "translating");
  const results = await Promise.all(
    frames.map(frameId =>
      sendToFrame(tabId, frameId, {
        type: CONTENT_MSG.TRANSLATE,
        sourceLanguage,
        targetLanguage,
        // DEBUG-BEGIN (test/dev builds only; scripts/build.mjs strips DEBUG blocks from release builds)
        logLevel,
        // DEBUG-END
      }).then(
        r => ({ frameId, ...r }),
        error => ({ frameId, ok: false, error: String(error?.message ?? error) })
      )
    )
  );
  const top = results.find(r => r.frameId === 0);
  if (top?.error === "unsupported-pdf") {
    // Nothing to translate; a site session may still continue on later pages.
    setBadge(tabId, "none");
  } else if (top && !top.ok && top.error !== "already-translated") {
    setBadge(tabId, "error");
  } else if (top) {
    // Remember the translation so it continues on this site (tab-session.js).
    const origin = await tabOrigin(tabId);
    if (origin) {
      await setTabSession(tabId, { origin, sourceLanguage, targetLanguage });
    }
  }
  return { frames: results };
}

/**
 * Detect, choose the target and translate, if possible. Used by the context
 * menu, the shortcut and always-translate.
 *
 * @returns {Promise<{ ok: boolean, reason?: string, sourceLanguage?: string, targetLanguage?: string, missingLanguages?: string[] }>}
 */
export async function translateTabAutomatically(tabId, { requireAlways = false } = {}) {
  const settings = await loadSettings();
  const detection = await detectTabLanguage(tabId);
  if (detection?.unsupported) {
    return { ok: false, reason: `unsupported-${detection.unsupported}` };
  }
  const sourceLanguage = detection?.language;
  const targetLanguage = await resolveTargetLanguage(settings);
  if (!sourceLanguage) {
    return { ok: false, reason: "undetected" };
  }
  if (TranslationsUtils.langTagsMatch(sourceLanguage, targetLanguage)) {
    return { ok: false, reason: "same-language", sourceLanguage, targetLanguage };
  }
  if (requireAlways && !settings.alwaysTranslateLanguages.includes(sourceLanguage)) {
    return { ok: false, reason: "not-always", sourceLanguage, targetLanguage };
  }
  const status = await pairStatus(sourceLanguage, targetLanguage);
  if (!status.installed) {
    return { ok: false, reason: "models-missing", sourceLanguage, targetLanguage, missingLanguages: status.missingLanguages };
  }
  await translateTab({ tabId, sourceLanguage, targetLanguage });
  return { ok: true, sourceLanguage, targetLanguage };
}

/** Toolbar badge per tab. */
export function setBadge(tabId, state, targetLanguage) {
  const text = { translating: "…", done: (targetLanguage ?? "").slice(0, 3).toUpperCase(), error: "!", none: "" }[state] ?? "";
  const color = { translating: "#5b6ee1", done: "#2f8f5b", error: "#c0392b" }[state];
  chrome.action.setBadgeText({ tabId, text }).catch(() => {});
  if (color) {
    chrome.action.setBadgeBackgroundColor({ tabId, color }).catch(() => {});
  }
}

export { MSG };

/**
 * Called when a document in the tab finished loading. If the tab has a
 * translation session for this origin, translate the new page too.
 *
 * @returns {Promise<boolean>} true if the session handled this page
 */
export async function continueTabSession(tabId) {
  const session = await getTabSession(tabId);
  if (!session) {
    return false;
  }
  const origin = await tabOrigin(tabId);
  if (!origin || origin !== session.origin) {
    // Another site (or no access to it any more): the session ends.
    await clearTabSession(tabId);
    return false;
  }
  const { targetLanguage } = session;
  let { sourceLanguage } = session;
  // The site may have pages in several languages: use the detected one when
  // its models are installed. A page reliably detected as a language that
  // cannot be translated is skipped (translating it as the session's source
  // language would produce garbage); the session stays for the next page.
  const detection = await detectTabLanguage(tabId).catch(() => null);
  const detected = detection?.language;
  if (detected && TranslationsUtils.langTagsMatch(detected, targetLanguage)) {
    return true; // Already in the target language.
  }
  if (detected && !TranslationsUtils.langTagsMatch(detected, sourceLanguage)) {
    if ((await pairStatus(detected, targetLanguage)).installed) {
      sourceLanguage = detected;
    } else if (detection.reliable) {
      return true;
    }
  }
  await translateTab({ tabId, sourceLanguage, targetLanguage });
  return true;
}
