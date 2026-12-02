/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/*
 * Presents a chrome.runtime.Port to the engine host (offscreen document) as
 * the MessagePort-like object the ported TranslationScheduler expects:
 * `onmessage = ({ data }) => ...`, `postMessage(data)`, `close()`.
 *
 * CHROME-PORT: the first message tells the host which language pair this port
 * is for (Firefox creates a MessagePort per language pair instead). If the
 * host goes away (offscreen document closed or crashed), the scheduler is told
 * the engine terminated, which makes it request a new port.
 */

import { ENGINE_PORT_NAME, MSG } from "../shared/messages.js";

export class PortAdapter {
  /** @type {((event: { data: any }) => void) | null} */
  onmessage = null;
  #port;
  #closed = false;

  /**
   * @param {chrome.runtime.Port} port
   * @param {{ sourceLanguage: string, targetLanguage: string }} languagePair
   */
  constructor(port, { sourceLanguage, targetLanguage }) {
    this.#port = port;
    port.onMessage.addListener(data => this.onmessage?.({ data }));
    port.onDisconnect.addListener(() => {
      if (!this.#closed) {
        this.#closed = true;
        this.onmessage?.({ data: { type: "TranslationsPort:EngineTerminated" } });
      }
    });
    port.postMessage({ type: "TranslationsPort:Init", sourceLanguage, targetLanguage });
  }

  postMessage(data) {
    if (this.#closed) {
      return;
    }
    try {
      this.#port.postMessage(data);
    } catch {
      // Disconnected; onDisconnect reports it.
    }
  }

  close() {
    if (!this.#closed) {
      this.#closed = true;
      try {
        this.#port.postMessage({ type: "TranslationsPort:Close" });
        this.#port.disconnect();
      } catch {
        // Already disconnected.
      }
    }
  }

  get closed() {
    return this.#closed;
  }

  /**
   * Make sure the engine host exists, then open a port for a language pair.
   *
   * @param {{ sourceLanguage: string, targetLanguage: string }} languagePair
   */
  static async open(languagePair) {
    const response = await chrome.runtime.sendMessage({ type: MSG.ENSURE_ENGINE_HOST });
    if (!response?.ok) {
      throw new Error(response?.error ?? "The translation engine host could not be started.");
    }
    return new PortAdapter(chrome.runtime.connect({ name: ENGINE_PORT_NAME }), languagePair);
  }
}
