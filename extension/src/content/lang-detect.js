/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/*
 * Page language detection.
 * CHROME-PORT: Firefox uses its bundled CLD2 (LanguageDetector.sys.mjs); the
 * extension uses Chrome's built-in CLD3 (chrome.i18n.detectLanguage) on a
 * sample of the visible text, combined with <html lang>.
 */

import { TranslationsUtils } from "../shared/translations-utils.js";

/** CLD3 / legacy codes -> the language tags used by the model registry. */
const TAG_ALIASES = {
  iw: "he",
  jw: "jv",
  in: "id",
  zh: "zh-Hans",
  "zh-CN": "zh-Hans",
  "zh-SG": "zh-Hans",
  "zh-TW": "zh-Hant",
  "zh-HK": "zh-Hant",
  "zh-MO": "zh-Hant",
  nb: "no",
  nn: "no",
};

/** Normalize a BCP-47 tag to the registry's form (language, or zh script). */
export function normalizeLanguageTag(tag) {
  if (!tag || !TranslationsUtils.isLangTagValid(tag)) {
    return null;
  }
  const [canonical] = Intl.getCanonicalLocales(tag);
  if (TAG_ALIASES[canonical]) {
    return TAG_ALIASES[canonical];
  }
  const locale = new Intl.Locale(canonical);
  if (locale.language === "zh") {
    const script = locale.script ?? locale.maximize().script;
    return script === "Hant" ? "zh-Hant" : "zh-Hans";
  }
  return TAG_ALIASES[locale.language] ?? locale.language;
}

function sampleText(doc, maxChars = 8000) {
  const parts = [];
  let length = 0;
  const walker = doc.createTreeWalker(doc.body ?? doc.documentElement, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|CODE|PRE)$/.test(parent.tagName)) {
        return NodeFilter.FILTER_REJECT;
      }
      return /\p{L}/u.test(node.textContent) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
    },
  });
  while (length < maxChars && walker.nextNode()) {
    const text = walker.currentNode.textContent.trim();
    parts.push(text);
    length += text.length + 1;
  }
  return parts.join(" ");
}

/**
 * @returns {Promise<{ language: string | null, htmlLang: string | null, detected: string | null, reliable: boolean, confidence: number }>}
 */
export async function detectPageLanguage(doc = document) {
  const htmlLang = normalizeLanguageTag(doc.documentElement.lang);
  let detected = null;
  let reliable = false;
  let confidence = 0;
  try {
    const result = await chrome.i18n.detectLanguage(sampleText(doc));
    const top = result?.languages?.[0];
    if (top && top.language !== "und") {
      detected = normalizeLanguageTag(top.language);
      reliable = !!result.isReliable;
      confidence = top.percentage / 100;
    }
  } catch {
    // Detection unavailable; fall back to <html lang>.
  }
  // Prefer a reliable detection; <html lang> is often a template default.
  const language = (reliable && detected) || htmlLang || detected;
  return { language, htmlLang, detected, reliable, confidence };
}
