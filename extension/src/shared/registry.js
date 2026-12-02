/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/*
 * Model registry: selection of Remote Settings "translations-models-v2"
 * records, as Firefox does it.
 *
 * Ported from mozilla-firefox/firefox@e031e2f9d340859e65a967a863f358e50ca390ab:
 *   toolkit/components/translations/actors/TranslationsParent.sys.mjs
 *   (getMaxSupportedVersionRecords, isBetterRecordVersion,
 *    #ensureLanguagePairsHavePivots, #filterByModelVersion, nonPivotKey,
 *    LANGUAGE_MODEL_MAJOR_VERSION_MIN/MAX, getLanguageSize)
 *
 * CHROME-PORT:
 *   - Remote Settings' JEXL `filter_expression` is evaluated by a small
 *     evaluator that supports the forms used by this collection
 *     (`env.appinfo.OS`, `env.channel`, `==`, `!=`, `&&`, `||`). Records with
 *     an expression it cannot parse are excluded.
 *   - The environment is "desktop release": OS is the desktop OS (never
 *     "Android"), channel is "release". This selects the same records as
 *     Firefox desktop release (decision D2).
 *   - The lexical shortlist ("lex") records are KEPT (decision D5; Firefox's
 *     default pref drops them).
 *   - The pivot check runs always (upstream: debug builds only).
 */

export const PIVOT_LANGUAGE = "en";
export const LANGUAGE_MODEL_MAJOR_VERSION_MIN = 3;
export const LANGUAGE_MODEL_MAJOR_VERSION_MAX = 3;

export const DEFAULT_REGISTRY_BASE = "https://firefox.settings.services.mozilla.com/v1";
/**
 * Mozilla's public model bucket (documented in mozilla/translations README,
 * MPL-2.0). Decision D6: the Remote Settings attachment CDN rejects Chrome
 * user agents (HTTP 406), so file bytes come from here; selection and hash
 * verification still use the Remote Settings records.
 */
export const DEFAULT_MODELS_BASE = "https://storage.googleapis.com/moz-fx-translations-data--303e-prod-translations-data";
export const GCS_INDEX_PATH = "db/models.json";
export const MODELS_COLLECTION = "translations-models-v2";

/**
 * @typedef {object} ModelRecord
 * @property {string} id
 * @property {string} name
 * @property {string} fileType
 * @property {string} version
 * @property {string} [architecture]
 * @property {string} sourceLanguage
 * @property {string} targetLanguage
 * @property {string} [variant]
 * @property {string} [filter_expression]
 * @property {{ hash: string, size: number, filename: string, location: string }} attachment
 * @property {string} decompressedHash
 * @property {number} decompressedSize
 * @property {number} [last_modified]
 */

/**
 * Compare two version strings with the semantics of Mozilla's version
 * comparator for the forms used here: "3", "3.0", "3.0a", "3.0a1", "3.1".
 * A letter suffix ("a", "b") sorts before the release ("3.0a1" < "3.0").
 *
 * @returns {number} <0, 0 or >0
 */
export function compareVersions(a, b) {
  const parse = v =>
    String(v)
      .split(".")
      .map(part => {
        const m = /^(\d*)([a-z]*)(\d*)$/i.exec(part) ?? [];
        return {
          num: m[1] ? parseInt(m[1], 10) : 0,
          // No suffix sorts after any pre-release suffix.
          suffix: m[2] || "￿",
          suffixNum: m[3] ? parseInt(m[3], 10) : 0,
        };
      });
  const pa = parse(a);
  const pb = parse(b);
  const n = Math.max(pa.length, pb.length);
  const zero = { num: 0, suffix: "￿", suffixNum: 0 };
  for (let i = 0; i < n; i++) {
    const x = pa[i] ?? zero;
    const y = pb[i] ?? zero;
    if (x.num !== y.num) {
      return x.num - y.num;
    }
    if (x.suffix !== y.suffix) {
      return x.suffix < y.suffix ? -1 : 1;
    }
    if (x.suffixNum !== y.suffixNum) {
      return x.suffixNum - y.suffixNum;
    }
  }
  return 0;
}

/** Port of TranslationsParent.isBetterRecordVersion. */
export function isBetterRecordVersion(minMajor, maxMajor, contendingVersion, currentBestVersion) {
  return (
    compareVersions(`${minMajor}.0a`, contendingVersion) <= 0 &&
    compareVersions(`${maxMajor + 1}.0a`, contendingVersion) > 0 &&
    (!currentBestVersion || compareVersions(currentBestVersion, contendingVersion) < 0)
  );
}

/**
 * Evaluate the subset of JEXL used by this collection.
 *
 * @param {string | undefined} expression
 * @param {{ appinfo: { OS: string }, channel: string }} env
 * @returns {boolean} true if the record applies; false for unknown syntax.
 */
export function evaluateFilterExpression(expression, env) {
  if (!expression || !expression.trim()) {
    return true;
  }
  const lookup = path => path.split(".").reduce((o, k) => (o == null ? undefined : o[k]), { env });
  const evalClause = clause => {
    const m = /^\s*(env(?:\.[A-Za-z_]\w*)+)\s*(==|!=)\s*(['"])(.*?)\3\s*$/.exec(clause);
    if (!m) {
      throw new Error(`Unsupported filter expression: ${clause}`);
    }
    const value = lookup(m[1]);
    return m[2] === "==" ? value === m[4] : value !== m[4];
  };
  try {
    return expression.split("||").some(orPart => orPart.split("&&").every(evalClause));
  } catch {
    return false;
  }
}

/** The environment the extension presents to filter expressions. */
export function desktopReleaseEnv(platformOs) {
  const OS = { mac: "Darwin", win: "WINNT", linux: "Linux", cros: "Linux", openbsd: "OpenBSD", fuchsia: "Linux" }[platformOs] ?? "Linux";
  return { appinfo: { OS }, channel: "release" };
}

/** Port of TranslationsParent.nonPivotKey. */
export function nonPivotKey(sourceLanguage, targetLanguage, variant) {
  return variant ? `${sourceLanguage},${targetLanguage},${variant}` : `${sourceLanguage},${targetLanguage}`;
}

/** Port of #ensureLanguagePairsHavePivots. */
export function ensureLanguagePairsHavePivots(records) {
  const hasTargetPivot = new Set();
  const hasSourcePivot = new Set();
  const sourceLanguages = new Set();
  const targetLanguages = new Set();
  for (const { sourceLanguage, targetLanguage } of records) {
    sourceLanguages.add(sourceLanguage);
    targetLanguages.add(targetLanguage);
    if (targetLanguage === PIVOT_LANGUAGE) {
      hasTargetPivot.add(sourceLanguage);
    }
    if (sourceLanguage === PIVOT_LANGUAGE) {
      hasSourcePivot.add(targetLanguage);
    }
  }
  const dropSource = new Set([...sourceLanguages].filter(l => l !== PIVOT_LANGUAGE && !hasTargetPivot.has(l)));
  const dropTarget = new Set([...targetLanguages].filter(l => l !== PIVOT_LANGUAGE && !hasSourcePivot.has(l)));
  return records.filter(r => !dropSource.has(r.sourceLanguage) && !dropTarget.has(r.targetLanguage));
}

/** Port of #filterByModelVersion: every file of a pair must match the model's version. */
export function filterByModelVersion(records) {
  const groups = new Map();
  for (const r of records) {
    const key = nonPivotKey(r.sourceLanguage, r.targetLanguage, r.variant);
    if (!groups.has(key)) {
      groups.set(key, []);
    }
    groups.get(key).push(r);
  }
  const out = [];
  for (const group of groups.values()) {
    const modelVersion = group.find(r => r.fileType === "model")?.version;
    if (!modelVersion) {
      // CHROME-PORT: upstream throws; a pair without a model is just unusable.
      continue;
    }
    out.push(...group.filter(r => r.version === modelVersion));
  }
  return out;
}

/**
 * Select the records Firefox desktop release would use.
 *
 * @param {ModelRecord[]} records Raw collection records.
 * @param {{ env: ReturnType<typeof desktopReleaseEnv>, minMajor?: number, maxMajor?: number }} options
 * @returns {ModelRecord[]}
 */
export function selectRecords(records, { env, minMajor = LANGUAGE_MODEL_MAJOR_VERSION_MIN, maxMajor = LANGUAGE_MODEL_MAJOR_VERSION_MAX }) {
  const applicable = records.filter(r => evaluateFilterExpression(r.filter_expression, env));
  const best = new Map();
  for (const r of applicable) {
    if (!r.version) {
      continue;
    }
    // Upstream lookupKey: names are not unique across pairs, so append the pair key.
    const key = `${r.name}${nonPivotKey(r.sourceLanguage, r.targetLanguage, r.variant)}`;
    if (isBetterRecordVersion(minMajor, maxMajor, r.version, best.get(key)?.version)) {
      best.set(key, r);
    }
  }
  return filterByModelVersion(ensureLanguagePairsHavePivots([...best.values()]));
}

/**
 * Records needed to translate to and from `language` (through the pivot):
 * language→en and en→language. English itself needs no files.
 *
 * @param {ModelRecord[]} selected
 * @param {string} language
 */
export function recordsForLanguage(selected, language) {
  if (language === PIVOT_LANGUAGE) {
    return [];
  }
  return selected.filter(
    r =>
      !r.variant &&
      ((r.sourceLanguage === language && r.targetLanguage === PIVOT_LANGUAGE) ||
        (r.sourceLanguage === PIVOT_LANGUAGE && r.targetLanguage === language))
  );
}

/**
 * Languages offered for download, with sizes and directions.
 *
 * @param {ModelRecord[]} selected
 * @returns {Array<{ language: string, toPivot: boolean, fromPivot: boolean, downloadSize: number, installedSize: number }>}
 */
export function listLanguages(selected) {
  const byLang = new Map();
  for (const r of selected) {
    if (r.variant) {
      continue;
    }
    const language = r.sourceLanguage === PIVOT_LANGUAGE ? r.targetLanguage : r.sourceLanguage;
    if (language === PIVOT_LANGUAGE) {
      continue;
    }
    const entry = byLang.get(language) ?? { language, toPivot: false, fromPivot: false, downloadSize: 0, installedSize: 0 };
    if (r.targetLanguage === PIVOT_LANGUAGE) {
      entry.toPivot = true;
    } else {
      entry.fromPivot = true;
    }
    entry.downloadSize += Number(r.attachment?.size ?? 0);
    entry.installedSize += Number(r.decompressedSize ?? 0);
    byLang.set(language, entry);
  }
  return [...byLang.values()].sort((a, b) => a.language.localeCompare(b.language));
}

/** Keep only the fields the extension uses (smaller storage and snapshot). */
export function slimRecord(r) {
  const { id, name, fileType, version, architecture, sourceLanguage, targetLanguage, variant, filter_expression, attachment, decompressedHash, decompressedSize, last_modified } = r;
  return {
    id, name, fileType, version, architecture, sourceLanguage, targetLanguage,
    ...(variant ? { variant } : {}),
    ...(filter_expression ? { filter_expression } : {}),
    attachment: { hash: attachment.hash, size: attachment.size, filename: attachment.filename, location: attachment.location },
    decompressedHash, decompressedSize, last_modified,
  };
}

export const GCS_FILE_KEYS = {
  model: "model",
  lex: "lexicalShortlist",
  vocab: "vocab",
  srcvocab: "srcVocab",
  trgvocab: "trgVocab",
};

/** Remote Settings language tag -> bucket language code. */
export const GCS_LANGUAGE_ALIASES = { "zh-Hans": "zh", "zh-Hant": "zh_hant" };

export function gcsPairKey(sourceLanguage, targetLanguage) {
  const g = l => GCS_LANGUAGE_ALIASES[l] ?? l;
  return `${g(sourceLanguage)}-${g(targetLanguage)}`;
}

/**
 * CHROME-PORT (D6): attach a download location from Mozilla's public bucket
 * to each selected record. A pair's export directory is found by matching the
 * Remote Settings model's decompressedHash with the bucket index's
 * `files.model.uncompressedHash`. The index lists only current exports; pairs
 * whose shipped export is older are resolved at build time by
 * scripts/resolve-model-locations.mjs into `overrides` (keyed by model hash).
 * File names may differ between the two (e.g. "enzh" vs "enzh_hant"); every
 * file is verified against the record's decompressedHash when downloaded.
 * Records of pairs that cannot be located are dropped.
 *
 * @param {ModelRecord[]} selected
 * @param {{ baseUrl?: string, models: Record<string, Array<any>> }} gcsIndex
 * @param {Record<string, Record<string, string>>} [overrides] modelHash -> { fileType: path }
 * @param {string} [baseUrl]
 */
export function attachDownloadLocations(selected, gcsIndex, overrides = {}, baseUrl = gcsIndex.baseUrl ?? DEFAULT_MODELS_BASE) {
  const groups = new Map();
  for (const r of selected) {
    const key = nonPivotKey(r.sourceLanguage, r.targetLanguage, r.variant);
    if (!groups.has(key)) {
      groups.set(key, []);
    }
    groups.get(key).push(r);
  }
  const out = [];
  for (const group of groups.values()) {
    const model = group.find(r => r.fileType === "model");
    const entries = gcsIndex.models?.[gcsPairKey(model.sourceLanguage, model.targetLanguage)] ?? [];
    const entry = entries.find(e => e.files?.model?.uncompressedHash === model.decompressedHash);
    const paths = overrides[model.decompressedHash] ??
      (entry && Object.fromEntries(Object.entries(GCS_FILE_KEYS).map(([t, k]) => [t, entry.files[k]?.path])));
    if (!paths) {
      continue;
    }
    if (group.every(r => paths[r.fileType])) {
      out.push(...group.map(r => ({ ...r, download: { url: `${baseUrl}/${paths[r.fileType]}`, compression: "gzip" } })));
    }
  }
  return out;
}

/** Pairs (as nonPivotKey) whose records could not be located. */
export function unlocatedPairs(selected, located) {
  const pairs = list => new Set(list.filter(r => r.fileType === "model").map(r => nonPivotKey(r.sourceLanguage, r.targetLanguage, r.variant)));
  const have = pairs(located);
  return [...pairs(selected)].filter(p => !have.has(p));
}

/** Upper bound for one decompressed model file (the largest `base` model is ~60 MB). */
export const MAX_MODEL_FILE_BYTES = 512 * 1024 * 1024;

/**
 * Remote records name OPFS files (id), size a buffer (decompressedSize) and
 * verify the bytes (decompressedHash). Check their shape before any of that.
 */
export function isSafeModelRecord(record) {
  return (
    /^[A-Za-z0-9_-]{1,128}$/.test(record?.id ?? "") &&
    /^[0-9a-f]{64}$/.test(record.decompressedHash ?? "") &&
    Number.isSafeInteger(record.decompressedSize) &&
    record.decompressedSize > 0 &&
    record.decompressedSize <= MAX_MODEL_FILE_BYTES &&
    typeof record.download?.url === "string" &&
    record.download.url.startsWith("https://")
  );
}
