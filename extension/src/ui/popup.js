/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { t, localize, languageName, formatBytes, sw, el } from "./common.js";
import { MSG } from "../shared/messages.js";

localize();

const $ = id => document.getElementById(id);
const sourceSelect = $("source");
const targetSelect = $("target");

let tabId;
let languages = [];
let detected = null;
let pollTimer = null;

function showMessage(text, kind = "info") {
  const m = $("message");
  m.hidden = !text;
  m.textContent = text ?? "";
  m.classList.toggle("error", kind === "error");
}

function fillSelect(select, options, value) {
  select.replaceChildren(...options.map(o => el("option", { value: o.value }, o.label)));
  if (options.some(o => o.value === value)) {
    select.value = value;
  }
}

function languageOptions(filter) {
  const list = [{ language: "en", toPivot: true, fromPivot: true, state: "installed" }, ...languages].filter(filter);
  return list
    .map(l => ({ value: l.language, label: languageName(l.language) }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

function labelDetected() {
  if (!detected) {
    return;
  }
  for (const option of sourceSelect.options) {
    if (option.value === detected) {
      option.textContent = t("popupDetected", languageName(detected));
    }
  }
}

async function refreshPair() {
  const sourceLanguage = sourceSelect.value;
  const targetLanguage = targetSelect.value;
  $("download").hidden = true;
  $("translate").disabled = false;
  showMessage(null);
  if (sourceLanguage === targetLanguage) {
    $("translate").disabled = true;
    showMessage(t("popupSameLanguage"));
    return;
  }
  const pair = await sw({ type: MSG.GET_PAIR_STATUS, sourceLanguage, targetLanguage });
  if (!pair.installed) {
    $("translate").disabled = true;
    const missing = pair.missingLanguages;
    const size = missing.reduce((a, l) => a + (languages.find(x => x.language === l)?.downloadSize ?? 0), 0);
    showMessage(t("popupNeedsDownload", missing.map(languageName).join(", ")));
    $("download").hidden = false;
    $("download-button").textContent = t("popupDownload", formatBytes(size));
    $("download-button").onclick = () => download(missing);
    return;
  }
  // Start the engine now so the first translation shows up quickly.
  sw({ type: MSG.PREWARM, sourceLanguage, targetLanguage }).catch(() => {});
}

async function download(missing) {
  $("download-button").disabled = true;
  $("download-progress").hidden = false;
  const done = new Set();
  const progress = new Map();
  const total = missing.reduce((a, l) => a + (languages.find(x => x.language === l)?.downloadSize ?? 0), 0) || 1;
  const listener = message => {
    if (message?.type !== MSG.DOWNLOAD_PROGRESS || !missing.includes(message.state.language)) {
      return;
    }
    const s = message.state;
    progress.set(s.language, s.received);
    const pct = Math.min(100, Math.round(([...progress.values()].reduce((a, b) => a + b, 0) / total) * 100));
    $("download-progress").firstElementChild.style.width = `${pct}%`;
    $("download-button").textContent = t("popupDownloading", pct);
    if (s.state === "error") {
      showMessage(t("optDownloadError", s.error ?? ""), "error");
    }
    if (s.state !== "downloading") {
      done.add(s.language);
      if (done.size === missing.length) {
        chrome.runtime.onMessage.removeListener(listener);
        reload();
      }
    }
  };
  chrome.runtime.onMessage.addListener(listener);
  for (const language of missing) {
    await sw({ type: MSG.DOWNLOAD_LANGUAGE, language }).catch(error => showMessage(String(error.message), "error"));
  }
}

function showTabStatus(status) {
  const top = status.frames?.find(f => f.isTopFrame);
  if (!top?.translated) {
    return false;
  }
  $("translate").hidden = true;
  $("original").hidden = false;
  if (top.engineStatus === "error") {
    $("status").textContent = t("popupEngineError");
  } else if (top.completeMs !== null) {
    $("status").textContent = t("popupTranslated", (top.completeMs / 1000).toFixed(1));
  } else if (top.firstVisibleMs === null) {
    $("status").textContent = t("popupPreparing");
  } else {
    $("status").textContent = t("popupTranslating");
  }
  return true;
}

function pollStatus() {
  clearInterval(pollTimer);
  pollTimer = setInterval(async () => {
    const status = await sw({ type: MSG.TAB_STATUS, tabId }).catch(() => null);
    if (status) {
      showTabStatus(status);
    }
  }, 500);
}

async function translate() {
  $("translate").disabled = true;
  $("status").textContent = t("popupPreparing");
  try {
    const result = await sw({ type: MSG.TRANSLATE_TAB, tabId, sourceLanguage: sourceSelect.value, targetLanguage: targetSelect.value });
    const top = result.frames.find(f => f.frameId === 0);
    if (!top?.ok && top?.error !== "already-translated") {
      throw new Error(top?.error ?? "failed");
    }
    pollStatus();
  } catch (error) {
    $("translate").disabled = false;
    showMessage(String(error.message), "error");
  }
}

async function reload() {
  const state = await sw({ type: MSG.POPUP_STATE, tabId });
  languages = state.languages;
  if (state.error) {
    showMessage(t("popupCannotTranslate"), "error");
    for (const c of [sourceSelect, targetSelect, $("swap"), $("translate")]) {
      c.disabled = true;
    }
    return;
  }
  detected = state.detection?.language ?? null;
  const translatedPair = state.tab.frames?.find(f => f.isTopFrame && f.translated)?.languagePair;
  fillSelect(
    sourceSelect,
    languageOptions(l => l.fromPivot || l.language === "en" || l.language === detected),
    translatedPair?.sourceLanguage ?? (sourceSelect.value || detected || "en")
  );
  fillSelect(
    targetSelect,
    languageOptions(l => l.toPivot || l.language === "en"),
    translatedPair?.targetLanguage ?? (targetSelect.value || state.targetLanguage)
  );
  labelDetected();
  if (showTabStatus(state.tab)) {
    pollStatus();
    return;
  }
  await refreshPair();
}

sourceSelect.addEventListener("change", refreshPair);
targetSelect.addEventListener("change", refreshPair);
$("swap").addEventListener("click", () => {
  const s = sourceSelect.value;
  sourceSelect.value = targetSelect.value;
  targetSelect.value = s;
  refreshPair();
});
$("translate").addEventListener("click", translate);
$("original").addEventListener("click", async () => {
  // Like Firefox, restoring the original means reloading the page. End the
  // site session first, or the reload would be translated again (D12).
  await sw({ type: MSG.CLEAR_TAB_SESSION, tabId });
  await chrome.tabs.reload(tabId);
  window.close();
});
$("manage").addEventListener("click", event => {
  event.preventDefault();
  chrome.runtime.openOptionsPage();
});

// The popup acts on the active tab; ?tabId= lets tests open it as a page.
const forcedTabId = Number(new URLSearchParams(location.search).get("tabId"));
if (forcedTabId) {
  tabId = forcedTabId;
} else {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  tabId = tab?.id;
}
reload().catch(error => showMessage(String(error.message), "error"));
