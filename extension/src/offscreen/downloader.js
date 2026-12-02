/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/*
 * Language downloads (offscreen document, so they outlive the service
 * worker's 30 s idle timer). One language = its language→en and en→language
 * records (Firefox: downloadLanguageFiles through the pivot).
 *
 * Bytes come from Mozilla's public model bucket (see registry.js), verified
 * against the Remote Settings record (decompressed size + SHA-256) in
 * download.worker.js, and written to OPFS atomically. A file is the unit of
 * retry; installed files are skipped, so re-running a download resumes it.
 * After a successful (re)download, older files of the same pairs are deleted
 * (upgrade).
 */

import { putInstalledFiles, listInstalledFiles, deleteInstalledFiles, opfsPathFor } from "../shared/model-store.js";
import { isSafeModelRecord } from "../shared/registry.js";

const MAX_ATTEMPTS = 3;
const CONCURRENCY = 2;
const WORKER_URL = new URL("./download.worker.js", import.meta.url);

/** Remove leftovers of interrupted downloads (*.part). */
export async function cleanupPartialFiles() {
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle("models", { create: true });
  const names = [];
  for await (const [name] of dir.entries()) {
    names.push(name);
  }
  for (const name of names.filter(n => n.endsWith(".part"))) {
    await dir.removeEntry(name).catch(() => {});
  }
}

class CancelledError extends Error {
  constructor() {
    super("Download cancelled");
    this.name = "CancelledError";
  }
}

export class Downloader {
  /** @param {{ onProgress: (state: object) => void }} options */
  constructor({ onProgress }) {
    this.onProgress = onProgress;
    this.jobs = new Map();
  }

  isBusy() {
    return [...this.jobs.values()].some(j => j.state === "downloading");
  }

  status() {
    return [...this.jobs.values()].map(j => this.#publicState(j));
  }

  cancel(language) {
    const job = this.jobs.get(language);
    if (job?.state === "downloading") {
      job.cancelled = true;
      for (const w of job.workers) {
        w.terminate();
      }
      job.rejectAll?.(new CancelledError());
    }
  }

  #publicState({ language, state, received, total, files, done, error }) {
    return { language, state, received, total, files, done, ...(error ? { error } : {}) };
  }

  #emit(job) {
    this.onProgress(this.#publicState(job));
  }

  /**
   * @param {string} language
   * @param {Array<import("../shared/registry.js").ModelRecord & { download: { url: string, compression: string } }>} records
   */
  async downloadLanguage(language, records) {
    if (this.jobs.get(language)?.state === "downloading") {
      return "downloading";
    }
    if (!records.every(isSafeModelRecord)) {
      const job = { language, state: "error", received: 0, total: 0, files: 0, done: 0, error: "Invalid model record" };
      this.jobs.set(language, job);
      this.#emit(job);
      return job.state;
    }
    const installedIds = new Set((await listInstalledFiles()).map(f => f.recordId));
    const todo = records.filter(r => !installedIds.has(r.id));
    const job = {
      language,
      state: "downloading",
      received: 0,
      // Bucket files are gzip; the record's zstd size is a close estimate.
      total: todo.reduce((a, r) => a + Number(r.attachment?.size ?? 0), 0),
      files: todo.length,
      done: 0,
      workers: new Set(),
      cancelled: false,
      pending: new Set(),
    };
    job.rejectAll = error => {
      for (const p of job.pending) {
        p.reject(error);
      }
    };
    this.jobs.set(language, job);
    this.#emit(job);

    try {
      const queue = [...todo];
      const lane = async () => {
        while (queue.length) {
          if (job.cancelled) {
            throw new CancelledError();
          }
          await this.#downloadRecord(queue.shift(), job);
          job.done++;
          this.#emit(job);
        }
      };
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, todo.length) }, lane));

      const pairs = new Set(records.map(r => `${r.sourceLanguage},${r.targetLanguage}`));
      const keep = new Set(records.map(r => r.id));
      const stale = (await listInstalledFiles()).filter(
        f => pairs.has(`${f.sourceLanguage},${f.targetLanguage}`) && !keep.has(f.recordId)
      );
      if (stale.length) {
        await deleteInstalledFiles(stale.map(f => f.recordId));
      }
      job.state = "done";
      job.received = Math.max(job.received, job.total);
    } catch (error) {
      job.state = job.cancelled ? "cancelled" : "error";
      job.error = String(error?.message ?? error);
      await cleanupPartialFiles().catch(() => {});
    }
    job.workers.clear();
    this.#emit(job);
    return job.state;
  }

  #runWorker(record, job) {
    return new Promise((resolve, reject) => {
      const worker = new Worker(WORKER_URL);
      job.workers.add(worker);
      const entry = { reject };
      job.pending.add(entry);
      let reported = 0;
      const finish = () => {
        worker.terminate();
        job.workers.delete(worker);
        job.pending.delete(entry);
      };
      worker.onmessage = ({ data }) => {
        job.received += data.received - reported;
        reported = data.received;
        if (data.type === "progress") {
          this.#emitThrottled(job);
        } else if (data.type === "done") {
          finish();
          resolve(reported);
        } else {
          job.received -= reported;
          finish();
          reject(new Error(data.error));
        }
      };
      worker.onerror = event => {
        event.preventDefault();
        job.received -= reported;
        finish();
        reject(new Error(event.message || "Download worker failed"));
      };
      entry.reject = error => {
        job.received -= reported;
        finish();
        reject(error);
      };
      worker.postMessage({
        id: record.id,
        url: record.download.url,
        compression: record.download.compression,
        decompressedSize: record.decompressedSize,
        decompressedHash: record.decompressedHash,
        opfsPath: opfsPathFor(record.id),
      });
    });
  }

  async #downloadRecord(record, job) {
    let lastError;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        await this.#runWorker(record, job);
        await putInstalledFiles([
          {
            recordId: record.id,
            name: record.name,
            fileType: record.fileType,
            sourceLanguage: record.sourceLanguage,
            targetLanguage: record.targetLanguage,
            ...(record.variant ? { variant: record.variant } : {}),
            version: record.version,
            architecture: record.architecture,
            opfsPath: opfsPathFor(record.id),
            size: record.decompressedSize,
            sha256: record.decompressedHash,
            installedAt: Date.now(),
          },
        ]);
        return;
      } catch (error) {
        lastError = error;
        if (job.cancelled || error instanceof CancelledError) {
          throw new CancelledError();
        }
        await new Promise(r => setTimeout(r, 500 * attempt));
      }
    }
    throw lastError;
  }

  #lastEmit = 0;
  #emitThrottled(job) {
    const now = performance.now();
    if (now - this.#lastEmit > 250) {
      this.#lastEmit = now;
      this.#emit(job);
    }
  }
}
