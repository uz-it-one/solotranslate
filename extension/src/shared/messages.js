/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** chrome.runtime message types between extension contexts. */
export const MSG = Object.freeze({
  // content/popup -> SW
  ENSURE_ENGINE_HOST: "b4c:ensure-engine-host",
  // offscreen -> SW
  GET_ENGINE_SETTINGS: "b4c:get-engine-settings",
  ENGINE_EVENT: "b4c:engine-event",
  // SW -> offscreen
  OFFSCREEN_PREWARM: "b4c:offscreen-prewarm",
  OFFSCREEN_STATUS: "b4c:offscreen-status",
  OFFSCREEN_CLOSE_POOLS: "b4c:offscreen-close-pools",
  OFFSCREEN_DOWNLOAD: "b4c:offscreen-download",
  OFFSCREEN_CANCEL_DOWNLOAD: "b4c:offscreen-cancel-download",
  // offscreen -> any page (broadcast)
  DOWNLOAD_PROGRESS: "b4c:download-progress",
  // UI -> SW
  LIST_LANGUAGES: "b4c:list-languages",
  DOWNLOAD_LANGUAGE: "b4c:download-language",
  CANCEL_DOWNLOAD: "b4c:cancel-download",
  DELETE_LANGUAGE: "b4c:delete-language",
  DOWNLOAD_STATUS: "b4c:download-status",
  REFRESH_REGISTRY: "b4c:refresh-registry",
  GET_PAIR_STATUS: "b4c:get-pair-status",
  // popup -> SW
  PREWARM: "b4c:prewarm",
  TRANSLATE_TAB: "b4c:translate-tab",
  TAB_STATUS: "b4c:tab-status",
  POPUP_STATE: "b4c:popup-state",
  CLEAR_TAB_SESSION: "b4c:clear-tab-session",
  GET_TAB_SESSION: "b4c:get-tab-session",
  DETECT_TAB_LANGUAGE: "b4c:detect-tab-language",
  // content -> SW
  PAGE_EVENT: "b4c:page-event",
});

/**
 * The only messages a content script may send. Content scripts run in web
 * pages' renderers, so everything else (downloads, deletions, translating
 * other tabs, settings) is accepted only from the extension's own pages.
 */
export const CONTENT_SCRIPT_MESSAGES = new Set([MSG.ENSURE_ENGINE_HOST, MSG.PAGE_EVENT]);

/** Is the sender one of this extension's own pages (popup, options, offscreen, service worker)? */
export function isExtensionPageSender(sender) {
  return sender?.id === chrome.runtime.id && typeof sender.url === "string" && sender.url.startsWith(chrome.runtime.getURL(""));
}

/** Name of the chrome.runtime.Port between a page and the engine host. */
export const ENGINE_PORT_NAME = "b4c-engine";

/** Messages from the extension to content scripts (chrome.tabs.sendMessage). */
export const CONTENT_MSG = Object.freeze({
  TRANSLATE: "b4c:content-translate",
  STATUS: "b4c:content-status",
  DETECT: "b4c:content-detect",
});
