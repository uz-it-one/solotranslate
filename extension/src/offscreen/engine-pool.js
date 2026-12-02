/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/*
 * EnginePool: N engine workers for one language pair (or pivot chain).
 *
 * Replaces Firefox's single TranslationsEngine worker per language pair
 * (toolkit/components/translations/content/translations-engine.sys.mjs).
 * Chrome lacks Firefox's native int8 GEMM (mozIntGemm), so throughput comes
 * from parallel workers instead.
 *
 * - Staged start: worker #1 starts alone and reports "ready"; the remaining
 *   workers start after the first response is delivered, so model loading does
 *   not compete with the first visible translation.
 * - One shared queue per pool; idle workers pull batches. Requests from
 *   different ports (frames/tabs) are interleaved round-robin. Requests that
 *   are still queued can be cancelled or discarded at no cost.
 * - The first batch is always a single request; later batches fill a word
 *   budget (settings.batchWordBudget).
 * - Crash isolation: a fatal worker error requeues the batch's requests as
 *   "suspect" (each translated alone on a fresh worker). A suspect request that
 *   fails again is answered with an error (the page keeps the original text).
 */

/** @typedef {{ sourceLanguage: string, targetLanguage: string, modelName: string, files: Record<string,string> }} ModelSpec */

/**
 * @typedef {object} PoolRequest
 * @property {string} portId
 * @property {string|number} translationId
 * @property {string} sourceText
 * @property {boolean} isHTML
 * @property {number} words
 * @property {string} cacheKey Origin of the requesting frame (sentence cache key).
 * @property {number} epoch Port epoch at enqueue time; bumped by discard().
 * @property {boolean} [suspect]
 * @property {(targetText: string) => void} resolve
 * @property {(error: Error) => void} reject
 */

const WORKER_URL = new URL("../engine/engine.worker.js", import.meta.url);

const WARMUP_TEXT = {
  en: "Hello world.",
  ja: "こんにちは。",
  ko: "안녕하세요.",
  zh: "你好。",
};

/**
 * Cheap word estimate used only for batch budgeting: whitespace tokens for
 * spaced scripts, plus one "word" per two CJK/Thai characters.
 *
 * @param {string} text
 */
export function estimateWords(text) {
  const plain = text.replace(/<[^>]*>/g, " ");
  const spaced = plain.match(/[^\s　-鿿가-힯฀-๿＀-￯]+/g)?.length ?? 0;
  const dense = plain.match(/[぀-鿿가-힯฀-๿]/g)?.length ?? 0;
  return spaced + Math.ceil(dense / 2);
}

class PoolWorker {
  /**
   * @param {EnginePool} pool
   * @param {number} index
   */
  constructor(pool, index) {
    this.pool = pool;
    this.index = index;
    /** @type {PoolRequest[] | null} */
    this.inFlight = null;
    this.ready = false;
    this.dead = false;
    this.timings = null;
    this.worker = new Worker(WORKER_URL);
    this.batchSeq = 0;
    this.readyPromise = new Promise((resolve, reject) => {
      this.worker.onmessage = ({ data }) => this.#onMessage(data, resolve, reject);
      this.worker.onerror = event => {
        event.preventDefault();
        this.#fail(new Error(event.message || "Engine worker error"), reject);
      };
    });
    const src = pool.models[0].sourceLanguage;
    this.worker.postMessage({
      type: "initialize",
      wasmModule: pool.wasmModule,
      models: pool.models,
      sourceLanguage: pool.sourceLanguage,
      targetLanguage: pool.targetLanguage,
      workspace: pool.options.workspace,
      initialMemory: pool.options.initialMemory,
      isMocked: pool.options.isMocked,
      cacheSize: pool.options.cacheSize ?? 0,
      warmupText: WARMUP_TEXT[src.split("-")[0]] ?? "Hello.",
    });
  }

  #onMessage(data, resolveReady, rejectReady) {
    switch (data.type) {
      case "initialization-success":
        this.ready = true;
        this.timings = data.timings;
        resolveReady();
        this.pool._onWorkerReady(this);
        this.pool._pump();
        break;
      case "initialization-error":
        this.#fail(new Error(data.error), rejectReady);
        break;
      case "batch-response": {
        const batch = this.inFlight;
        this.inFlight = null;
        if (batch) {
          batch.forEach((req, i) => this.pool._deliver(req, data.targetTexts[i]));
        }
        this.pool._onBatchDone(this, data.inferenceMilliseconds, batch?.length ?? 0);
        break;
      }
      case "batch-error":
        this.#fail(new Error(data.error), rejectReady);
        break;
    }
  }

  #fail(error, rejectReady) {
    if (this.dead) {
      return;
    }
    this.dead = true;
    this.worker.terminate();
    rejectReady?.(error);
    const batch = this.inFlight;
    this.inFlight = null;
    this.pool._onWorkerDied(this, error, batch);
  }

  /** @param {PoolRequest[]} batch */
  send(batch) {
    this.inFlight = batch;
    this.worker.postMessage({
      type: "translate-batch",
      batchId: this.batchSeq++,
      cacheKey: batch[0].cacheKey,
      items: batch.map(({ sourceText, isHTML }) => ({ sourceText, isHTML })),
    });
  }

  terminate() {
    this.dead = true;
    this.worker.terminate();
    // Requests in flight are returned to the queue by the caller if needed.
  }
}

export class EnginePool {
  /**
   * @param {object} params
   * @param {string} params.key Language pair key, e.g. "ja,ko".
   * @param {string} params.sourceLanguage
   * @param {string} params.targetLanguage
   * @param {ModelSpec[]} params.models One model, or two for a pivot.
   * @param {WebAssembly.Module} params.wasmModule
   * @param {object} params.options
   * @param {number} params.options.workerCount
   * @param {number} [params.options.batchWordBudget]
   * @param {number} [params.options.workspace]
   * @param {number} [params.options.initialMemory]
   * @param {boolean} [params.options.isMocked]
   * @param {number} [params.options.maxWorkerRestartsPerMinute]
   * @param {(pool: EnginePool) => void} [params.onIdle]
   * @param {(pool: EnginePool) => void} [params.onTerminated] All workers failed.
   */
  constructor({ key, sourceLanguage, targetLanguage, models, wasmModule, options, onIdle, onTerminated }) {
    this.key = key;
    this.sourceLanguage = sourceLanguage;
    this.targetLanguage = targetLanguage;
    this.models = models;
    this.wasmModule = wasmModule;
    this.options = {
      batchWordBudget: 1024,
      workspace: 128,
      // Worker restarts allowed per sliding minute (crash loops stop the pool).
      maxWorkerRestartsPerMinute: 5,
      ...options,
    };
    this.onIdle = onIdle;
    this.onTerminated = onTerminated;

    /** @type {PoolWorker[]} */
    this.workers = [];
    /** Per-port FIFO queues, iterated round-robin. @type {Map<string, PoolRequest[]>} */
    this.queues = new Map();
    /** Suspect requests are retried alone. @type {PoolRequest[]} */
    this.suspects = [];
    /** @type {Map<string, number>} */
    this.portEpochs = new Map();
    this.portCursor = 0;
    this.firstResponseDelivered = false;
    this.restarts = 0;
    /** Timestamps of recent restarts. @type {number[]} */
    this.recentRestarts = [];
    this.terminated = false;
    this.lastActivity = performance.now();
    this.stats = { requests: 0, batches: 0, inferenceMs: 0, errors: 0 };
    this.createdAt = performance.now();

    const terminated = Promise.withResolvers();
    this.terminatedPromise = terminated.promise;
    this.terminatedPromise.catch(() => {});
    this.rejectTerminated = terminated.reject;
    this.readyPromise = this.#spawn().readyPromise;
    // A failed first worker fails the pool; later failures are recovered.
    this.readyPromise.catch(() => {});
  }

  get workerCount() {
    return this.options.workerCount;
  }

  /**
   * Resolves when at least one worker is ready; rejects if the first worker
   * fails or the pool is terminated first (e.g. evicted while loading).
   */
  ready() {
    return Promise.race([this.readyPromise, this.terminatedPromise]);
  }

  #spawn() {
    const w = new PoolWorker(this, this.workers.length);
    this.workers.push(w);
    return w;
  }

  #spawnRemaining() {
    while (!this.terminated && this.workers.filter(w => !w.dead).length < this.options.workerCount) {
      this.#spawn().readyPromise.catch(() => {});
    }
  }

  /**
   * Queue a translation.
   *
   * @param {string} portId
   * @param {string|number} translationId
   * @param {string} sourceText
   * @param {boolean} isHTML
   * @returns {Promise<string>}
   */
  translate(portId, translationId, sourceText, isHTML, cacheKey = "") {
    if (this.terminated) {
      return Promise.reject(new Error("The engine pool was terminated."));
    }
    return new Promise((resolve, reject) => {
      let queue = this.queues.get(portId);
      if (!queue) {
        queue = [];
        this.queues.set(portId, queue);
      }
      const epoch = this.portEpochs.get(portId) ?? 0;
      queue.push({ portId, translationId, sourceText, isHTML, cacheKey, epoch, words: estimateWords(sourceText), resolve, reject });
      this.stats.requests++;
      this.lastActivity = performance.now();
      this._pump();
    });
  }

  /** Remove one queued request. In-flight requests cannot be stopped (wasm is synchronous). */
  cancel(portId, translationId) {
    const queue = this.queues.get(portId);
    if (queue) {
      const i = queue.findIndex(r => r.translationId === translationId);
      if (i !== -1) {
        queue.splice(i, 1);
      }
    }
    this.suspects = this.suspects.filter(r => !(r.portId === portId && r.translationId === translationId));
  }

  /**
   * Drop every queued request of a port (port closed, page hidden, discard).
   * Responses to its in-flight requests are dropped too; requests the port
   * sends afterwards are served normally (new epoch).
   */
  discard(portId) {
    this.queues.delete(portId);
    this.suspects = this.suspects.filter(r => r.portId !== portId);
    this.portEpochs.set(portId, (this.portEpochs.get(portId) ?? 0) + 1);
  }

  pendingCount() {
    let n = this.suspects.length;
    for (const q of this.queues.values()) {
      n += q.length;
    }
    for (const w of this.workers) {
      n += w.inFlight?.length ?? 0;
    }
    return n;
  }

  isIdle() {
    return this.pendingCount() === 0;
  }

  #takeBatch(worker) {
    if (this.suspects.length) {
      return [this.suspects.shift()];
    }
    const ports = [...this.queues.keys()].filter(p => this.queues.get(p).length);
    if (!ports.length) {
      return null;
    }
    // Cache affinity: start with a port whose origin this worker's cache
    // already holds, so its cache is not wiped by an origin switch.
    const preferred = ports.findIndex(p => this.queues.get(p)[0].cacheKey === worker?.lastCacheKey);
    if (preferred !== -1) {
      this.portCursor = preferred;
    }
    const single = !this.firstResponseDelivered;
    const budget = this.options.batchWordBudget;
    /** @type {PoolRequest[]} */
    const batch = [];
    let words = 0;
    // Round-robin across ports, one request at a time, until the budget is hit.
    while (true) {
      let took = false;
      for (let n = 0; n < ports.length; n++) {
        const portId = ports[(this.portCursor + n) % ports.length];
        const queue = this.queues.get(portId);
        if (!queue?.length) {
          continue;
        }
        if (batch.length && words + queue[0].words > budget) {
          continue;
        }
        // A batch never mixes cache keys (origins): caches are per origin.
        if (batch.length && queue[0].cacheKey !== batch[0].cacheKey) {
          continue;
        }
        const req = queue.shift();
        batch.push(req);
        words += req.words;
        took = true;
        if (single) {
          break;
        }
      }
      this.portCursor = (this.portCursor + 1) % ports.length;
      if (!took || single || words >= budget) {
        break;
      }
    }
    for (const [portId, queue] of this.queues) {
      if (!queue.length) {
        this.queues.delete(portId);
      }
    }
    return batch.length ? batch : null;
  }

  /** Assign work to every idle ready worker. */
  _pump() {
    if (this.terminated) {
      return;
    }
    for (const w of this.workers) {
      if (!w.ready || w.dead || w.inFlight) {
        continue;
      }
      const batch = this.#takeBatch(w);
      if (!batch) {
        break;
      }
      w.lastCacheKey = batch[0].cacheKey;
      w.send(batch);
    }
    this.#maybeIdle();
  }

  _deliver(req, targetText) {
    if (req.epoch !== (this.portEpochs.get(req.portId) ?? 0)) {
      return;
    }
    req.resolve(targetText);
  }

  _onWorkerReady(worker) {
    if (this.options.stagedStart === "ready" && worker.index === 0) {
      this.#spawnRemaining();
    }
    this.stats.firstReadyAt ??= performance.now() - this.createdAt;
  }

  _onBatchDone(worker, inferenceMs, size) {
    this.stats.batches++;
    this.stats.inferenceMs += inferenceMs;
    this.lastActivity = performance.now();
    if (!this.firstResponseDelivered) {
      this.firstResponseDelivered = true;
      this.#spawnRemaining();
    }
    this._pump();
  }

  _onWorkerDied(worker, error, batch) {
    console.warn(`Engine worker ${this.key}#${worker.index} died:`, error.message);
    if (batch) {
      for (const req of batch) {
        if (req.suspect) {
          this.stats.errors++;
          req.reject(error);
        } else {
          req.suspect = true;
          this.suspects.push(req);
        }
      }
    }
    const alive = this.workers.filter(w => !w.dead);
    this.workers = alive;
    if (this.terminated) {
      return;
    }
    const now = performance.now();
    this.recentRestarts = this.recentRestarts.filter(t => now - t < 60_000);
    if (this.recentRestarts.length < this.options.maxWorkerRestartsPerMinute && (this.firstResponseDelivered || alive.length === 0)) {
      if (worker.ready || alive.length === 0) {
        // Replace a worker that was working; a worker that never initialized
        // (bad model, OOM at load) is only retried while none are alive.
        this.restarts++;
        this.recentRestarts.push(now);
        const replacement = this.#spawn();
        replacement.readyPromise.catch(() => {});
        if (alive.length === 0 && !this.firstResponseDelivered) {
          this.readyPromise = replacement.readyPromise;
        }
      }
    }
    if (this.workers.length === 0) {
      this.terminate();
      this.onTerminated?.(this);
      return;
    }
    this._pump();
  }

  #maybeIdle() {
    if (this.isIdle()) {
      this.onIdle?.(this);
    }
  }

  terminate() {
    if (this.terminated) {
      return;
    }
    this.terminated = true;
    const error = new Error("The engine pool was terminated.");
    this.rejectTerminated(error);
    for (const w of this.workers) {
      w.inFlight?.forEach(r => r.reject(error));
      w.terminate();
    }
    for (const q of this.queues.values()) {
      q.forEach(r => r.reject(error));
    }
    this.suspects.forEach(r => r.reject(error));
    this.queues.clear();
    this.suspects = [];
    this.workers = [];
  }

  /** Diagnostics for the UI, tests and DevTools. */
  snapshot() {
    return {
      key: this.key,
      workers: this.workers.map(w => ({ index: w.index, ready: w.ready, busy: !!w.inFlight, timings: w.timings })),
      pending: this.pendingCount(),
      stats: { ...this.stats },
      restarts: this.restarts,
    };
  }
}
