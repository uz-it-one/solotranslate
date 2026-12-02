/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/*
 * EngineHost: owns the EnginePools of the offscreen document and speaks the
 * Firefox translations port protocol to pages.
 *
 * Ported from mozilla-firefox/firefox@e031e2f9d340859e65a967a863f358e50ca390ab:
 *   toolkit/components/translations/content/translations-engine.sys.mjs
 *   (listenForPortMessages, the engine cache with keep-alive timeout)
 *
 * CHROME-PORT:
 *   - Ports are chrome.runtime.Port objects named "b4c-engine" (one per
 *     TranslationsDocument). Because a chrome.runtime.Port is not created for a
 *     language pair, the page first sends
 *       { type: "TranslationsPort:Init", sourceLanguage, targetLanguage }.
 *   - The response to a GetEngineStatusRequest also carries `workerCount` and
 *     `batchWordBudget` so the page scheduler can size its in-flight window.
 *   - Engines are pools of workers; keep-alive is 5 minutes (upstream: 15 s),
 *     and at most `maxPools` pools stay alive (least recently used is closed).
 *   - On error a TranslationResponse with `targetText: null` is sent (the
 *     d.ts documents null for errors), so the page keeps the original text.
 */

import { EnginePool } from "./engine-pool.js";
import { ENGINE_PORT_NAME } from "../shared/messages.js";

/** A pool must be idle this long before another pair may evict it. */
const EVICTABLE_IDLE_MS = 1000;

/**
 * @typedef {object} HostConfig
 * @property {() => Promise<{ workerCount: number, pivotWorkerCount: number, idleTimeoutMs: number, maxPools: number, batchWordBudget: number, workspace: number, isMocked?: boolean }>} getSettings
 * @property {(sourceLanguage: string, targetLanguage: string) => Promise<import("./engine-pool.js").ModelSpec[]>} resolveModels
 *   Returns one model (direct) or two (pivot through English). Rejects if the
 *   models are not installed.
 * @property {() => Promise<WebAssembly.Module>} getWasmModule
 * @property {(event: object) => void} [onEvent] Diagnostics/status events.
 */

export class EngineHost {
  /** @param {HostConfig} config */
  constructor(config) {
    this.config = config;
    /** @type {Map<string, { pool: EnginePool, idleTimer: any, lastUsed: number }>} */
    this.pools = new Map();
    /** @type {Map<string, Promise<EnginePool>>} */
    this.creating = new Map();
    /** Pair keys that passed the capacity check but are not in `pools` yet. */
    this.reserved = new Set();
    this.portSeq = 0;
  }

  /** Attach to chrome.runtime.onConnect. */
  listen() {
    chrome.runtime.onConnect.addListener(port => {
      if (port.name === ENGINE_PORT_NAME) {
        this.acceptPort(port);
      }
    });
  }

  static pairKey(sourceLanguage, targetLanguage) {
    return `${sourceLanguage},${targetLanguage}`;
  }

  /**
   * Get or create the pool for a language pair.
   *
   * @returns {Promise<EnginePool>}
   */
  async getOrCreatePool(sourceLanguage, targetLanguage) {
    const key = EngineHost.pairKey(sourceLanguage, targetLanguage);
    const entry = this.pools.get(key);
    if (entry && !entry.pool.terminated) {
      this.#touch(key);
      return entry.pool;
    }
    let creating = this.creating.get(key);
    if (!creating) {
      creating = this.#createPool(key, sourceLanguage, targetLanguage).finally(() => {
        this.creating.delete(key);
        this.reserved.delete(key);
      });
      this.creating.set(key, creating);
    }
    return creating;
  }

  async #createPool(key, sourceLanguage, targetLanguage) {
    const settings = await this.config.getSettings();
    await this.#waitForCapacity(settings.maxPools, key);
    // The mocked engine (tests) needs neither models nor the wasm module.
    const [models, wasmModule] = settings.isMocked
      ? [[{ sourceLanguage, targetLanguage, modelName: "mock", files: {} }], null]
      : await Promise.all([this.config.resolveModels(sourceLanguage, targetLanguage), this.config.getWasmModule()]);
    const isPivot = models.length === 2;
    const pool = new EnginePool({
      key,
      sourceLanguage,
      targetLanguage,
      models,
      wasmModule,
      options: {
        workerCount: isPivot ? settings.pivotWorkerCount : settings.workerCount,
        batchWordBudget: settings.batchWordBudget,
        workspace: settings.workspace,
        isMocked: settings.isMocked,
        cacheSize: settings.engineCacheSize,
        stagedStart: settings.stagedStart,
        requestsInFlightPerWorker: settings.requestsInFlightPerWorker,
      },
      onIdle: p => this.#scheduleIdle(p.key),
      onTerminated: p => this.#onPoolTerminated(p.key),
    });
    const entry = { pool, idleTimer: null, lastUsed: performance.now(), idleTimeoutMs: settings.idleTimeoutMs, loaded: false };
    this.pools.set(key, entry);
    this.reserved.delete(key);
    this.config.onEvent?.({ type: "pool-created", key, workerCount: pool.workerCount });
    try {
      await pool.ready();
      entry.loaded = true;
    } catch (error) {
      this.pools.delete(key);
      pool.terminate();
      throw error;
    }
    this.config.onEvent?.({ type: "pool-ready", key, snapshot: pool.snapshot() });
    this.#scheduleIdle(key);
    return pool;
  }

  #touch(key) {
    const entry = this.pools.get(key);
    if (entry) {
      entry.lastUsed = performance.now();
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  }

  #scheduleIdle(key) {
    const entry = this.pools.get(key);
    if (!entry || entry.pool.terminated) {
      return;
    }
    clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      if (entry.pool.isIdle() && performance.now() - entry.pool.lastActivity >= entry.idleTimeoutMs - 50) {
        this.closePool(key, "idle");
      } else {
        this.#scheduleIdle(key);
      }
    }, entry.idleTimeoutMs);
  }

  /**
   * Keep at most `maxPools` pools alive (memory bound). A pool may only be
   * evicted once it has loaded and has been idle for EVICTABLE_IDLE_MS, so
   * active pages are never interrupted and pools cannot evict each other in a
   * loop. Without an evictable pool, the new pair waits for capacity.
   */
  async #waitForCapacity(maxPools, newKey) {
    while (true) {
      const others = [...this.pools.entries()].filter(([k]) => k !== newKey);
      const reservedByOthers = [...this.reserved].filter(k => k !== newKey && !this.pools.has(k)).length;
      if (others.length + reservedByOthers < maxPools) {
        // Check and reserve in the same tick, so concurrent creations cannot
        // all see free capacity.
        this.reserved.add(newKey);
        return;
      }
      const now = performance.now();
      const evictable = others
        .filter(([, e]) => e.loaded && e.pool.isIdle() && now - e.pool.lastActivity >= EVICTABLE_IDLE_MS)
        .sort(([, a], [, b]) => a.lastUsed - b.lastUsed);
      if (evictable.length) {
        this.closePool(evictable[0][0], "evicted");
        continue;
      }
      await new Promise(r => setTimeout(r, 250));
    }
  }

  closePool(key, reason) {
    const entry = this.pools.get(key);
    if (!entry) {
      return;
    }
    clearTimeout(entry.idleTimer);
    this.pools.delete(key);
    entry.pool.terminate();
    this.#notifyTerminated(key);
    this.config.onEvent?.({ type: "pool-closed", key, reason });
    if (this.pools.size === 0) {
      this.config.onEvent?.({ type: "all-pools-closed" });
    }
  }

  #onPoolTerminated(key) {
    this.pools.delete(key);
    this.#notifyTerminated(key);
    this.config.onEvent?.({ type: "pool-closed", key, reason: "crashed" });
  }

  /** @type {Map<string, { port: chrome.runtime.Port, key: string | null }>} */
  ports = new Map();

  #notifyTerminated(key) {
    for (const [, p] of this.ports) {
      if (p.key === key) {
        try {
          p.port.postMessage({ type: "TranslationsPort:EngineTerminated" });
        } catch {
          // The port may already be disconnected.
        }
      }
    }
  }

  /**
   * Handle one page port. Works with chrome.runtime.Port or any object with
   * the same onMessage/onDisconnect/postMessage shape (tests).
   */
  acceptPort(port) {
    const portId = `p${this.portSeq++}`;
    // The cache key is the requesting frame's origin as reported by Chrome,
    // never a value supplied by the page, so caches stay per origin.
    const cacheKey = port.sender?.origin ?? (port.sender?.url ? new URL(port.sender.url).origin : `port:${portId}`);
    const state = { port, key: null, sourceLanguage: null, targetLanguage: null, cacheKey };
    this.ports.set(portId, state);

    const post = message => {
      try {
        port.postMessage(message);
      } catch {
        // Disconnected; cleanup happens in onDisconnect.
      }
    };

    port.onDisconnect.addListener(() => {
      this.ports.delete(portId);
      if (state.key) {
        this.pools.get(state.key)?.pool.discard(portId);
      }
    });

    port.onMessage.addListener(async data => {
      switch (data?.type) {
        case "TranslationsPort:Init": {
          state.sourceLanguage = data.sourceLanguage;
          state.targetLanguage = data.targetLanguage;
          state.key = EngineHost.pairKey(data.sourceLanguage, data.targetLanguage);
          break;
        }
        case "TranslationsPort:GetEngineStatusRequest": {
          try {
            const pool = await this.getOrCreatePool(state.sourceLanguage, state.targetLanguage);
            post({
              type: "TranslationsPort:GetEngineStatusResponse",
              status: "ready",
              workerCount: pool.workerCount,
              batchWordBudget: pool.options.batchWordBudget,
              requestsInFlightPerWorker: pool.options.requestsInFlightPerWorker,
            });
          } catch (error) {
            console.error(error);
            post({ type: "TranslationsPort:GetEngineStatusResponse", status: "error", error: String(error?.message ?? error) });
          }
          break;
        }
        case "TranslationsPort:Passthrough": {
          post({ type: "TranslationsPort:TranslationResponse", translationId: data.translationId, targetText: null });
          break;
        }
        case "TranslationsPort:CachedTranslation": {
          post({ type: "TranslationsPort:TranslationResponse", translationId: data.translationId, targetText: data.cachedTranslation });
          break;
        }
        case "TranslationsPort:TranslationRequest": {
          const { translationId, sourceText, isHTML } = data;
          let targetText = null;
          try {
            const pool = await this.getOrCreatePool(state.sourceLanguage, state.targetLanguage);
            this.#touch(state.key);
            targetText = await pool.translate(portId, translationId, sourceText, isHTML, state.cacheKey);
          } catch (error) {
            if (!this.ports.has(portId)) {
              return;
            }
            console.warn("Translation failed:", error?.message ?? error);
          }
          post({ type: "TranslationsPort:TranslationResponse", translationId, targetText });
          break;
        }
        case "TranslationsPort:CancelSingleTranslation": {
          this.pools.get(state.key)?.pool.cancel(portId, data.translationId);
          break;
        }
        case "TranslationsPort:DiscardTranslations": {
          this.pools.get(state.key)?.pool.discard(portId);
          break;
        }
        case "TranslationsPort:Close": {
          this.pools.get(state.key)?.pool.discard(portId);
          this.ports.delete(portId);
          port.disconnect?.();
          break;
        }
        default:
          console.error("Unknown translations port message:", data?.type);
      }
    });
    return portId;
  }

  snapshot() {
    return [...this.pools.values()].map(e => e.pool.snapshot());
  }
}
