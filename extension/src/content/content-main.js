/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/*
 * Content script entry (bundled to dist/content.js, injected on demand into
 * every frame). Plays the role of Firefox's TranslationsChild actor: creates
 * the TranslationsDocument for a language pair and supplies engine ports.
 */

import { installDomPolyfills } from "./dom-polyfills.js";
import { TranslationsDocument, LRUCache } from "./translations-document.js";
import { PortAdapter } from "./port-adapter.js";
import { detectPageLanguage } from "./lang-detect.js";
import { MSG, CONTENT_MSG } from "../shared/messages.js";
// DEBUG-BEGIN (test/dev builds only; scripts/build.mjs strips DEBUG blocks from release builds)
import { setLogLevel } from "./shims.js";
// DEBUG-END

function main() {
  installDomPolyfills();

  /** @type {TranslationsDocument | null} */
  let translatedDoc = null;
  /** @type {LRUCache | null} */
  let translationsCache = null;
  let languagePair = null;
  let firstVisibleChangeAt = null;
  let startedAt = null;
  let completedAt = null;
  let completionTimer = null;
  let reportedError = false;
  const isTopFrame = window === window.top;
  const innerWindowId = Math.floor(Math.random() * 2 ** 31);

  async function requestPort() {
    try {
      const port = await PortAdapter.open(languagePair);
      translatedDoc?.acquirePort(port);
    } catch (error) {
      console.error("Translations: could not open an engine port:", error);
    }
  }

  function reportFirstVisibleChange() {
    if (firstVisibleChangeAt === null) {
      // The DOM update happens right after this callback; mark after paint.
      requestAnimationFrame(() => {
        firstVisibleChangeAt = performance.now();
        chrome.runtime.sendMessage({ type: MSG.PAGE_EVENT, event: "first-visible-change", isTopFrame }).catch(() => {});
      });
    }
  }

  /** Content-eager completion: nothing pending and nothing scheduled. */
  function watchCompletion() {
    clearInterval(completionTimer);
    completionTimer = setInterval(() => {
      if (!translatedDoc) {
        return;
      }
      if (translatedDoc.engineStatus === "error") {
        if (!reportedError) {
          reportedError = true;
          chrome.runtime.sendMessage({ type: MSG.PAGE_EVENT, event: "engine-error", isTopFrame }).catch(() => {});
        }
        return;
      }
      if (!translatedDoc.hasPendingTranslationRequests() && !translatedDoc.hasPendingCallbackOnEventLoop()) {
        if (completedAt === null && translatedDoc.engineStatus === "ready") {
          completedAt = performance.now();
          chrome.runtime.sendMessage({ type: MSG.PAGE_EVENT, event: "complete", isTopFrame, targetLanguage: languagePair?.targetLanguage }).catch(() => {});
        }
      } else {
        completedAt = null;
      }
    }, 100);
  }

  // Chrome shows PDFs in its built-in viewer, whose text other extensions
  // cannot reach: the page itself only holds an <embed>.
  function isPdfDocument() {
    return document.contentType === "application/pdf";
  }

  async function translate({ sourceLanguage, targetLanguage, logLevel }) {
    // DEBUG-BEGIN (test/dev builds only; scripts/build.mjs strips DEBUG blocks from release builds)
    if (logLevel) {
      setLogLevel(logLevel);
    }
    // DEBUG-END
    if (translatedDoc?.engineStatus === "error") {
      translatedDoc.destroy();
      translatedDoc = null;
    }
    if (translatedDoc) {
      return { ok: false, error: "already-translated" };
    }
    if (isPdfDocument()) {
      return { ok: false, error: "unsupported-pdf" };
    }
    startedAt = performance.now();
    firstVisibleChangeAt = null;
    completedAt = null;
    languagePair = { sourceLanguage, targetLanguage };
    if (!translationsCache || !translationsCache.matches(languagePair)) {
      translationsCache = new LRUCache(languagePair);
    }
    const port = await PortAdapter.open(languagePair);
    translatedDoc = new TranslationsDocument(
      document,
      sourceLanguage,
      targetLanguage,
      innerWindowId,
      port,
      () => requestPort(),
      () => reportFirstVisibleChange(),
      translationsCache,
      // isFindBarOpen = true puts upstream in "content-eager" mode: the whole
      // page is translated, visible content first. This port always uses it.
      true,
      isTopFrame ? null : innerWindowId % 1000
    );
    watchCompletion();
    return { ok: true };
  }

  function status() {
    return {
      translated: !!translatedDoc,
      languagePair,
      engineStatus: translatedDoc?.engineStatus ?? null,
      pending: translatedDoc ? translatedDoc.hasPendingTranslationRequests() : false,
      startedAt,
      firstVisibleChangeAt,
      completedAt,
      firstVisibleMs: firstVisibleChangeAt !== null ? firstVisibleChangeAt - startedAt : null,
      completeMs: completedAt !== null ? completedAt - startedAt : null,
      isTopFrame,
      url: location.href,
    };
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    switch (message?.type) {
      case CONTENT_MSG.TRANSLATE:
        translate(message).then(sendResponse, error => sendResponse({ ok: false, error: String(error?.message ?? error) }));
        return true;
      case CONTENT_MSG.STATUS:
        sendResponse(status());
        return false;
      case CONTENT_MSG.DETECT:
        if (!isTopFrame) {
          return false;
        }
        if (isPdfDocument()) {
          sendResponse({ language: null, unsupported: "pdf" });
          return false;
        }
        detectPageLanguage().then(sendResponse, () => sendResponse({ language: null }));
        return true;
    }
    return false;
  });

  addEventListener("pagehide", () => {
    clearInterval(completionTimer);
  });
}

// Injected on demand, possibly more than once per frame.
if (!globalThis.__b4cContentLoaded) {
  globalThis.__b4cContentLoaded = true;
  main();
}
