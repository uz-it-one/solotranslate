/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/*
 * Installed model files: raw (decompressed) bytes in OPFS under
 * models/<recordId>.bin, metadata in IndexedDB "b4c-models"/"files".
 * Usable from the offscreen document, extension pages and workers (same
 * chrome-extension:// origin). The service worker never touches the bytes.
 */

export const PIVOT_LANGUAGE = "en";
const DB_NAME = "b4c-models";
const DB_VERSION = 1;

/**
 * @typedef {object} InstalledFile
 * @property {string} recordId Remote Settings record id.
 * @property {string} name e.g. "model.enko.intgemm.alphas.bin"
 * @property {"model"|"lex"|"vocab"|"srcvocab"|"trgvocab"} fileType
 * @property {string} sourceLanguage
 * @property {string} targetLanguage
 * @property {string} [variant]
 * @property {string} version
 * @property {string} architecture
 * @property {string} opfsPath
 * @property {number} size Decompressed size in bytes.
 * @property {string} sha256 Decompressed hash.
 * @property {number} installedAt
 */

/** @returns {Promise<IDBDatabase>} */
export function openModelDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      const files = db.createObjectStore("files", { keyPath: "recordId" });
      files.createIndex("pair", ["sourceLanguage", "targetLanguage"]);
      db.createObjectStore("meta");
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

function reqResult(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** @returns {Promise<InstalledFile[]>} */
export async function listInstalledFiles() {
  const db = await openModelDb();
  try {
    return await reqResult(db.transaction("files").objectStore("files").getAll());
  } finally {
    db.close();
  }
}

/** @param {InstalledFile[]} files */
export async function putInstalledFiles(files) {
  const db = await openModelDb();
  try {
    const tx = db.transaction("files", "readwrite");
    for (const f of files) {
      tx.objectStore("files").put(f);
    }
    await txDone(tx);
  } finally {
    db.close();
  }
}

/** @param {string[]} recordIds */
export async function deleteInstalledFiles(recordIds) {
  const db = await openModelDb();
  try {
    const tx = db.transaction("files", "readwrite");
    for (const id of recordIds) {
      tx.objectStore("files").delete(id);
    }
    await txDone(tx);
  } finally {
    db.close();
  }
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle("models", { create: true });
  for (const id of recordIds) {
    await dir.removeEntry(`${id}.bin`).catch(() => {});
  }
}

/** OPFS path of a record's raw bytes. */
export function opfsPathFor(recordId) {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(recordId)) {
    throw new Error("Invalid model record id");
  }
  return `models/${recordId}.bin`;
}

/**
 * Group installed files into usable direct models: one model file plus its lex
 * and vocab(s), all of the same version and architecture.
 *
 * @param {InstalledFile[]} files
 * @returns {Map<string, import("../offscreen/engine-pool.js").ModelSpec & { version: string, architecture: string }>}
 *   keyed by "src,trg"
 */
export function groupDirectModels(files) {
  /** @type {Map<string, InstalledFile[]>} */
  const byPair = new Map();
  for (const f of files) {
    const key = `${f.sourceLanguage},${f.targetLanguage}`;
    if (!byPair.has(key)) {
      byPair.set(key, []);
    }
    byPair.get(key).push(f);
  }
  const result = new Map();
  for (const [key, list] of byPair) {
    // If several versions are installed (mid-upgrade), use the newest complete set.
    const models = list
      .filter(f => f.fileType === "model")
      .sort((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }));
    for (const model of models) {
      const set = list.filter(f => f.version === model.version && f.architecture === model.architecture);
      const files = Object.fromEntries(set.map(f => [f.fileType, f.opfsPath]));
      const hasVocab = files.vocab || (files.srcvocab && files.trgvocab);
      if (files.model && hasVocab) {
        result.set(key, {
          sourceLanguage: model.sourceLanguage,
          targetLanguage: model.targetLanguage,
          modelName: model.name,
          files,
          version: model.version,
          architecture: model.architecture,
        });
        break;
      }
    }
  }
  return result;
}

/**
 * Resolve the model chain for a language pair: direct, else pivot through
 * English (never more than one pivot, as in Firefox).
 *
 * @param {Map<string, any>} directModels from groupDirectModels
 * @param {string} sourceLanguage
 * @param {string} targetLanguage
 * @returns {Array<any> | null}
 */
export function findModelChain(directModels, sourceLanguage, targetLanguage) {
  const direct = directModels.get(`${sourceLanguage},${targetLanguage}`);
  if (direct) {
    return [direct];
  }
  if (sourceLanguage === PIVOT_LANGUAGE || targetLanguage === PIVOT_LANGUAGE) {
    return null;
  }
  const first = directModels.get(`${sourceLanguage},${PIVOT_LANGUAGE}`);
  const second = directModels.get(`${PIVOT_LANGUAGE},${targetLanguage}`);
  return first && second ? [first, second] : null;
}

/**
 * @param {string} sourceLanguage
 * @param {string} targetLanguage
 * @returns {Promise<import("../offscreen/engine-pool.js").ModelSpec[]>}
 */
export async function resolveInstalledModels(sourceLanguage, targetLanguage) {
  const chain = findModelChain(groupDirectModels(await listInstalledFiles()), sourceLanguage, targetLanguage);
  if (!chain) {
    throw new Error(`No installed models for ${sourceLanguage} → ${targetLanguage}`);
  }
  return chain.map(({ sourceLanguage, targetLanguage, modelName, files }) => ({
    sourceLanguage,
    targetLanguage,
    modelName,
    files,
  }));
}
