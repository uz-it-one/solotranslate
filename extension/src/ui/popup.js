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

let stopTracking = () => {};

function downloadSize(missing) {
  return missing.reduce((a, l) => a + (languages.find(x => x.language === l)?.downloadSize ?? 0), 0);
}

async function refreshPair() {
  stopTracking();
  const sourceLanguage = sourceSelect.value;
  const targetLanguage = targetSelect.value;
  $("download").hidden = true;
  $("download-progress").hidden = true;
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
    showMessage(t("popupNeedsDownload", missing.map(languageName).join(", ")));
    $("download").hidden = false;
    // A download started earlier (here or on the options page) keeps running
    // in the background: show its progress instead of the button.
    const { downloads } = await sw({ type: MSG.DOWNLOAD_STATUS }).catch(() => ({ downloads: [] }));
    const active = downloads.filter(d => d.state === "downloading" && missing.includes(d.language));
    if (active.length) {
      trackDownloads(active);
      return;
    }
    const button = $("download-button");
    button.textContent = t("popupDownload", formatBytes(downloadSize(missing)));
    if (!navigator.onLine) {
      button.disabled = true;
      showMessage(t("popupOffline"), "error");
      return;
    }
    button.disabled = false;
    button.onclick = () => download(missing);
    return;
  }
  // Start the engine now so the first translation shows up quickly.
  sw({ type: MSG.PREWARM, sourceLanguage, targetLanguage }).catch(() => {});
}

/**
 * Show the progress of downloads until all of them end, then reload.
 *
 * @param {Array<{ language: string, received?: number, total?: number }>} jobs
 */
function trackDownloads(jobs) {
  stopTracking();
  const progress = new Map(
    jobs.map(j => [j.language, { received: j.received ?? 0, total: j.total || downloadSize([j.language]) }])
  );
  const pending = new Set(progress.keys());
  const button = $("download-button");
  button.disabled = true;
  $("download-progress").hidden = false;
  const render = () => {
    const values = [...progress.values()];
    const total = values.reduce((a, p) => a + p.total, 0) || 1;
    const pct = Math.min(100, Math.round((values.reduce((a, p) => a + p.received, 0) / total) * 100));
    $("download-progress").firstElementChild.style.width = `${pct}%`;
    button.textContent = t("popupDownloading", pct);
  };
  const listener = message => {
    const s = message?.type === MSG.DOWNLOAD_PROGRESS ? message.state : null;
    if (!s || !progress.has(s.language)) {
      return;
    }
    progress.set(s.language, { received: s.received ?? 0, total: s.total || progress.get(s.language).total });
    render();
    if (s.state === "error") {
      showMessage(t("optDownloadError", s.error ?? ""), "error");
    }
    if (s.state !== "downloading") {
      pending.delete(s.language);
      if (!pending.size) {
        stopTracking();
        reload();
      }
    }
  };
  chrome.runtime.onMessage.addListener(listener);
  stopTracking = () => {
    chrome.runtime.onMessage.removeListener(listener);
    stopTracking = () => {};
  };
  render();
}

async function download(missing) {
  trackDownloads(missing.map(language => ({ language })));
  for (const language of missing) {
    try {
      await sw({ type: MSG.DOWNLOAD_LANGUAGE, language });
    } catch (error) {
      // The download never started, so no progress event will end it.
      await refreshPair();
      showMessage(String(error.message), "error");
      return;
    }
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
  const unsupported = state.detection?.unsupported === "pdf";
  if (state.error || unsupported) {
    showMessage(t(unsupported ? "popupPdfUnsupported" : "popupCannotTranslate"), "error");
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
  // site session first, or the reload would be translated again.
  await sw({ type: MSG.CLEAR_TAB_SESSION, tabId });
  await chrome.tabs.reload(tabId);
  window.close();
});
// Going offline or back online changes whether a download can start.
for (const event of ["online", "offline"]) {
  addEventListener(event, () => {
    if (!$("download").hidden && $("download-progress").hidden) {
      refreshPair();
    }
  });
}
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
