/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { t, localize, languageName, formatBytes, sw, el } from "./common.js";
import { MSG } from "../shared/messages.js";
import { loadSettings, saveSettings } from "../shared/settings.js";

localize();
const $ = id => document.getElementById(id);

let languages = [];
const downloads = new Map();

const STATE_LABEL = {
  installed: ["stateInstalled", "ok"],
  "not-installed": ["stateNotInstalled", ""],
  partial: ["statePartial", "warn"],
  "update-available": ["stateUpdate", "warn"],
};

function renderLanguages() {
  const query = $("search").value.trim().toLowerCase();
  const installedOnly = $("installed-only").checked;
  const items = languages
    .map(l => ({ ...l, name: languageName(l.language) }))
    .filter(l => !installedOnly || l.state !== "not-installed")
    .filter(l => !query || l.name.toLowerCase().includes(query) || l.language.toLowerCase().startsWith(query))
    .sort((a, b) => a.name.localeCompare(b.name));
  $("languages").replaceChildren(
    ...items.map(l => {
      const job = downloads.get(l.language);
      const downloading = job?.state === "downloading";
      const [labelKey, cls] = STATE_LABEL[l.state] ?? STATE_LABEL["not-installed"];
      const meta = el(
        "div",
        { class: "lang-meta" },
        el("span", { class: cls }, t(labelKey)),
        ` · ${formatBytes(l.state === "not-installed" ? l.downloadSize : l.installedBytes || l.installedSize)}`,
        l.fromPivot ? null : ` · ${t("stateTargetOnly")}`,
        job?.state === "error" ? el("span", { class: "warn" }, ` · ${t("optDownloadError", job.error ?? "")}`) : null
      );
      const actions = el("div", { class: "lang-actions" });
      if (downloading) {
        actions.append(el("button", { onclick: () => sw({ type: MSG.CANCEL_DOWNLOAD, language: l.language }) }, t("actionCancel")));
      } else {
        if (l.state !== "installed") {
          actions.append(
            el("button", { class: l.state === "not-installed" ? "" : "primary", onclick: () => startDownload(l.language) },
              t(l.state === "update-available" ? "actionUpdate" : "actionDownload"))
          );
        }
        if (l.state !== "not-installed") {
          actions.append(el("button", { class: "danger", onclick: () => remove(l.language) }, t("actionDelete")));
        }
      }
      const li = el("li", { "data-language": l.language }, el("div", {}, el("div", { class: "lang-name" }, l.name), meta), actions);
      if (downloading) {
        const pct = job.total ? Math.min(100, Math.round((job.received / job.total) * 100)) : 0;
        const bar = el("div", { class: "progress", role: "progressbar", "aria-valuenow": pct, "aria-valuemin": 0, "aria-valuemax": 100 }, el("div"));
        bar.firstChild.style.width = `${pct}%`;
        li.append(bar);
      }
      return li;
    })
  );
}

async function loadLanguages(force = false) {
  const r = await sw({ type: force ? MSG.REFRESH_REGISTRY : MSG.LIST_LANGUAGES });
  languages = r.languages;
  $("registry-info").textContent =
    r.source === "snapshot" ? t("optRegistryOffline") : t("optRegistrySource", new Date(r.fetchedAt).toLocaleString());
  const status = await sw({ type: MSG.DOWNLOAD_STATUS }).catch(() => ({ downloads: [] }));
  for (const d of status.downloads) {
    downloads.set(d.language, d);
  }
  renderLanguages();
  if (!settingsRendered) {
    settingsRendered = true;
    renderSettings();
  }
  updateStorage();
}

async function startDownload(language) {
  downloads.set(language, { language, state: "downloading", received: 0, total: 1 });
  renderLanguages();
  await sw({ type: MSG.DOWNLOAD_LANGUAGE, language }).catch(error => {
    downloads.set(language, { language, state: "error", error: error.message });
    renderLanguages();
  });
}

async function remove(language) {
  await sw({ type: MSG.DELETE_LANGUAGE, language });
  await loadLanguages();
}

async function updateStorage() {
  const bytes = languages.reduce((a, l) => a + (l.installedBytes ?? 0), 0);
  $("storage").textContent = t("optStorage", formatBytes(bytes));
}

chrome.runtime.onMessage.addListener(message => {
  if (message?.type === MSG.DOWNLOAD_PROGRESS) {
    downloads.set(message.state.language, message.state);
    if (message.state.state === "downloading") {
      renderLanguages();
    } else {
      loadLanguages();
    }
  }
});

/* Settings ---------------------------------------------------------------- */

let settings;
let autoWorkers = null;
let settingsRendered = false;

async function renderSettings() {
  settings ??= await loadSettings();
  const uiLanguage = chrome.i18n.getUILanguage();
  const targets = [{ language: "en" }, ...languages.filter(l => l.toPivot)]
    .map(l => ({ value: l.language, label: languageName(l.language) }))
    .sort((a, b) => a.label.localeCompare(b.label));
  $("target").replaceChildren(
    el("option", { value: "auto" }, t("optBrowserLanguage", languageName(uiLanguage))),
    ...targets.map(o => el("option", { value: o.value }, o.label))
  );
  $("target").value = settings.targetLanguage;

  // D13: the user chooses; "auto" shows the count derived from cores and
  // memory, which does not depend on the saved settings, so it is read once.
  if (autoWorkers === null) {
    const { settings: engine } = await sw({ type: MSG.GET_ENGINE_SETTINGS });
    autoWorkers = engine.autoWorkerCount;
  }
  $("workers").replaceChildren(
    el("option", { value: "auto" }, t("optWorkersAuto", autoWorkers)),
    ...[1, 2, 3, 4, 5, 6, 7, 8].map(n => el("option", { value: n }, String(n)))
  );
  $("workers").value = String(settings.workerCount);

  const installed = languages.filter(l => l.state === "installed" && l.fromPivot);
  $("always-languages").replaceChildren(
    ...[{ language: "en" }, ...installed].map(l =>
      el("label", { class: "check" },
        el("input", { type: "checkbox", value: l.language, checked: settings.alwaysTranslateLanguages.includes(l.language) }),
        languageName(l.language))
    )
  );
  $("always-sites").value = settings.alwaysTranslateSites.join("\n");
  $("never-sites").value = settings.neverTranslateSites.join("\n");
  $("prewarm").checked = settings.prewarmOnDetect;
}

const parseSites = text =>
  [...new Set(text.split(/\s+/).map(s => s.trim().replace(/^https?:\/\//, "").replace(/\/.*$/, "")).filter(Boolean))];

$("save").addEventListener("click", async () => {
  const patch = {
    targetLanguage: $("target").value,
    workerCount: $("workers").value === "auto" ? "auto" : Number($("workers").value),
    alwaysTranslateLanguages: [...$("always-languages").querySelectorAll("input:checked")].map(i => i.value),
    alwaysTranslateSites: parseSites($("always-sites").value),
    neverTranslateSites: parseSites($("never-sites").value),
    prewarmOnDetect: $("prewarm").checked,
  };
  const needsHostAccess = patch.alwaysTranslateLanguages.length || patch.alwaysTranslateSites.length || patch.prewarmOnDetect;
  if (needsHostAccess) {
    // Requested from the click (a user gesture), as Chrome requires.
    const granted = await chrome.permissions.request({ origins: ["<all_urls>"] }).catch(() => false);
    if (!granted) {
      patch.alwaysTranslateLanguages = [];
      patch.alwaysTranslateSites = [];
      patch.prewarmOnDetect = false;
    }
  }
  settings = await saveSettings(patch);
  await renderSettings();
  $("saved").textContent = t("optSaved");
  setTimeout(() => ($("saved").textContent = ""), 2000);
});

$("search").addEventListener("input", renderLanguages);
$("installed-only").addEventListener("change", renderLanguages);
$("refresh").addEventListener("click", () => loadLanguages(true));
$("version").textContent = `v${chrome.runtime.getManifest().version}`;

loadLanguages().catch(error => {
  $("registry-info").textContent = String(error.message);
});
