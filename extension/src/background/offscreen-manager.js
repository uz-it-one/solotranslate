/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/*
 * Ensures the single offscreen document (engine host) exists. Only one
 * offscreen document is allowed per profile, and createDocument races if called
 * concurrently, so creation is serialized through one in-flight promise.
 */

const OFFSCREEN_PATH = "src/offscreen/offscreen.html";

/** @type {Promise<void> | null} */
let creating = null;

export async function hasOffscreenDocument() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_PATH)],
  });
  return contexts.length > 0;
}

export async function ensureOffscreenDocument() {
  if (await hasOffscreenDocument()) {
    return;
  }
  creating ??= chrome.offscreen
    .createDocument({
      url: OFFSCREEN_PATH,
      reasons: [chrome.offscreen.Reason.WORKERS],
      justification: "Runs the on-device translation engine in Web Workers.",
    })
    .catch(error => {
      // Another context may have created it in the meantime.
      if (!String(error?.message).includes("Only a single offscreen")) {
        throw error;
      }
    })
    .finally(() => {
      creating = null;
    });
  await creating;
}

export async function closeOffscreenDocument() {
  if (await hasOffscreenDocument()) {
    await chrome.offscreen.closeDocument().catch(() => {});
  }
}
