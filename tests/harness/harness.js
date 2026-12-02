/* Test-only extension page (build --test). Exposes window.t for Playwright. */
import { putInstalledFiles, listInstalledFiles, deleteInstalledFiles, opfsPathFor } from "../src/shared/model-store.js";
import { saveSettings, loadSettings } from "../src/shared/settings.js";
import { MSG, ENGINE_PORT_NAME } from "../src/shared/messages.js";

async function opfsWrite(p, data) {
  let dir = await navigator.storage.getDirectory();
  const parts = p.split("/");
  for (const part of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(part, { create: true });
  const fh = await dir.getFileHandle(parts.at(-1), { create: true });
  const w = await fh.createWritable();
  await w.write(data);
  await w.close();
}

/** Install test models from test/models/<dir> (synthetic record ids). */
async function install(dirs) {
  for (const d of dirs) {
    const manifest = await (await fetch(`models/${d}/manifest.json`)).json();
    const [src, trg] = d.split("-");
    const files = [];
    for (const [fileType, info] of Object.entries(manifest)) {
      const recordId = `test-${d}-${fileType}`;
      const bytes = await (await fetch(`models/${d}/${info.name}`)).arrayBuffer();
      await opfsWrite(opfsPathFor(recordId), bytes);
      files.push({
        recordId, name: info.name, fileType, sourceLanguage: src, targetLanguage: trg,
        version: info.version, architecture: info.architecture, opfsPath: opfsPathFor(recordId),
        size: bytes.byteLength, sha256: "", installedAt: Date.now(),
      });
    }
    await putInstalledFiles(files);
  }
}

async function uninstallAll() {
  await deleteInstalledFiles((await listInstalledFiles()).map(f => f.recordId));
}

/** A page-side client of the engine port protocol. */
async function connect(sourceLanguage, targetLanguage) {
  const ensured = await chrome.runtime.sendMessage({ type: MSG.ENSURE_ENGINE_HOST });
  if (!ensured?.ok) throw new Error(ensured?.error);
  const port = chrome.runtime.connect({ name: ENGINE_PORT_NAME });
  const responses = [];
  const waiters = [];
  let status = null;
  let terminated = false;
  port.onMessage.addListener(m => {
    if (m.type === "TranslationsPort:GetEngineStatusResponse") status = m;
    else if (m.type === "TranslationsPort:EngineTerminated") terminated = true;
    else if (m.type === "TranslationsPort:TranslationResponse") responses.push({ ...m, at: performance.now() });
    for (const w of [...waiters]) w();
  });
  port.postMessage({ type: "TranslationsPort:Init", sourceLanguage, targetLanguage });
  const waitFor = (pred, timeout = 60000) => new Promise((resolve, reject) => {
    const check = () => { const v = pred(); if (v) { waiters.splice(waiters.indexOf(check), 1); clearTimeout(timer); resolve(v); } };
    const timer = setTimeout(() => { waiters.splice(waiters.indexOf(check), 1); reject(new Error("timeout")); }, timeout);
    waiters.push(check);
    check();
  });
  return {
    async status() {
      status = null;
      port.postMessage({ type: "TranslationsPort:GetEngineStatusRequest" });
      return waitFor(() => status);
    },
    send(type, payload) { port.postMessage({ type, ...payload }); },
    request(translationId, sourceText, isHTML = false) {
      port.postMessage({ type: "TranslationsPort:TranslationRequest", translationId, sourceText, isHTML });
    },
    response(translationId, timeout) { return waitFor(() => responses.find(r => r.translationId === translationId), timeout); },
    responses: () => responses.map(({ translationId, targetText }) => ({ translationId, targetText })),
    waitCount(n, timeout) { return waitFor(() => responses.length >= n && responses.length, timeout); },
    terminated: () => terminated,
    disconnect() { port.disconnect(); },
  };
}

async function offscreenExists() {
  return (await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] })).length > 0;
}

const progress = [];
chrome.runtime.onMessage.addListener(m => {
  if (m?.type === MSG.DOWNLOAD_PROGRESS) progress.push(m.state);
});

const clients = new Map();
window.t = {
  install, uninstallAll, listInstalledFiles, saveSettings, loadSettings, offscreenExists,
  async connect(id, src, trg) { clients.set(id, await connect(src, trg)); return true; },
  client: id => clients.get(id),
  engineSettings: () => chrome.runtime.sendMessage({ type: MSG.GET_ENGINE_SETTINGS }),
  offscreenStatus: () => chrome.runtime.sendMessage({ type: MSG.OFFSCREEN_STATUS }),
  closeOffscreen: () => chrome.offscreen.closeDocument().catch(() => {}),
  sw: message => chrome.runtime.sendMessage(message),
  async tabId(urlPart) {
    const tabs = await chrome.tabs.query({});
    return tabs.find(t => t.url?.includes(urlPart))?.id;
  },
  async translateTab(urlPart, sourceLanguage, targetLanguage, extra = {}) {
    const tabId = await window.t.tabId(urlPart);
    return chrome.runtime.sendMessage({ type: MSG.TRANSLATE_TAB, tabId, sourceLanguage, targetLanguage, ...extra });
  },
  async tabStatus(urlPart) {
    const tabId = await window.t.tabId(urlPart);
    return chrome.runtime.sendMessage({ type: MSG.TAB_STATUS, tabId });
  },
  async detect(urlPart) {
    const tabId = await window.t.tabId(urlPart);
    return chrome.runtime.sendMessage({ type: MSG.DETECT_TAB_LANGUAGE, tabId });
  },
  /**
   * Send a runtime message from a web page's content-script world (the
   * isolated world of the tab), i.e. with the sender a content script has.
   */
  async asContentScript(urlPart, message) {
    const tabId = await window.t.tabId(urlPart);
    const [r] = await chrome.scripting.executeScript({
      target: { tabId },
      world: "ISOLATED",
      func: m => chrome.runtime.sendMessage(m).then(res => ({ response: res ?? null }), e => ({ rejected: String(e?.message ?? e) })),
      args: [message],
    });
    return r.result;
  },
  MSG,
  progress: () => progress.slice(),
  clearRegistryCache: () => chrome.storage.local.remove("registryCache"),
};
document.title = "harness-ready";
