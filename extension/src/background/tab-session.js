/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/*
 * Keep translating while the user moves between pages of the same site
 * (decision D12). A translated tab gets a session { origin, sourceLanguage,
 * targetLanguage } in chrome.storage.session; when a new document in that tab
 * finishes loading on the same origin, it is translated with the same target
 * language. A different origin, "Show original" or closing the tab ends it.
 *
 * Same site = same origin: Chrome keeps the activeTab grant for same-origin
 * navigations and revokes it on cross-origin ones (verified in Chromium 157),
 * so this needs no additional permission.
 *
 * CHROME-PORT: Firefox does not carry a translation across navigations
 * (TranslationsParent.onLocationChange resets the requested language pair);
 * this is an extension feature requested for the Chrome port.
 */

const key = tabId => `tabSession:${tabId}`;

export async function getTabSession(tabId) {
  const { [key(tabId)]: session } = await chrome.storage.session.get(key(tabId));
  return session ?? null;
}

export async function setTabSession(tabId, session) {
  await chrome.storage.session.set({ [key(tabId)]: session });
}

export async function clearTabSession(tabId) {
  await chrome.storage.session.remove(key(tabId));
}

/** Origin of the tab's top document, or null without script access. */
export async function tabOrigin(tabId) {
  try {
    const [result] = await chrome.scripting.executeScript({ target: { tabId }, func: () => location.origin });
    return result?.result ?? null;
  } catch {
    return null;
  }
}
