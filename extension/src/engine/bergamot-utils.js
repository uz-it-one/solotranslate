/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/*
 * Ported from mozilla-firefox/firefox@e031e2f9d340859e65a967a863f358e50ca390ab:
 *   toolkit/components/translations/content/translations-engine.worker.js
 *   (cleanText, MODEL_FILE_ALIGNMENTS, BergamotUtils, Engine)
 *
 * Classic script (no ES module syntax): loaded with importScripts() inside the
 * engine worker, after vendor/bergamot/bergamot-translator.js (loadBergamot).
 * Every intentional deviation from upstream is marked with "CHROME-PORT:".
 */

"use strict";

/* global loadBergamot */

/**
 * The alignment for each file type, file type strings should be same as in the
 * model registry.
 */
const MODEL_FILE_ALIGNMENTS = {
  model: 256,
  lex: 64,
  vocab: 64,
  srcvocab: 64,
  trgvocab: 64,
};

/**
 * This regex matches the whitespace before and after a text, so that it is preserved.
 */
const WHITESPACE_REGEX = /^(\s*)(.*?)(\s*)$/s;

/**
 * Intl.Segmenter fails to break a sentence when a Left Double Quotation Mark
 * (U+201C) follows full-width punctuation; inserting a space works around it.
 * See upstream for the detailed explanation.
 */
const FULL_WIDTH_PUNCTUATION_REGEX = /([。！？])“/g;
const FULL_WIDTH_PUNCTUATION_LANGUAGE_TAGS = ["ja", "ko", "zh"];

/**
 * Do any cleaning steps for the text that are required before sending it into
 * the translation engine.
 *
 * @param {string} sourceLanguage
 * @param {string} sourceText
 * @returns {{ whitespaceBefore: string, whitespaceAfter: string, cleanedSourceText: string }}
 */
function cleanText(sourceLanguage, sourceText) {
  const result = WHITESPACE_REGEX.exec(sourceText);
  if (!result) {
    throw new Error("The whitespace regex should always return a result.");
  }
  const whitespaceBefore = result[1];
  const whitespaceAfter = result[3];
  let cleanedSourceText = result[2];

  // Remove any soft hyphens, as they will break tokenization.
  cleanedSourceText = cleanedSourceText.replaceAll("­", "");

  if (FULL_WIDTH_PUNCTUATION_LANGUAGE_TAGS.includes(sourceLanguage)) {
    cleanedSourceText = cleanedSourceText.replaceAll(
      FULL_WIDTH_PUNCTUATION_REGEX,
      "$1 “"
    );
  }

  return { whitespaceBefore, whitespaceAfter, cleanedSourceText };
}

/**
 * Static utilities to help work with the Bergamot wasm module.
 */
class BergamotUtils {
  /**
   * Initialize the Bergamot wasm module.
   *
   * CHROME-PORT: accepts a pre-compiled WebAssembly.Module (compiled once in the
   * offscreen document and shared with every worker) instead of an ArrayBuffer,
   * and instantiates it through emscripten's `instantiateWasm` hook.
   *
   * @param {{ wasmModule?: WebAssembly.Module, wasmBinary?: ArrayBuffer, initialMemory?: number }} options
   * @returns {Promise<any>} The Bergamot module.
   */
  static initializeWasm({ wasmModule, wasmBinary, initialMemory }) {
    return new Promise((resolve, reject) => {
      /** @type {any} */
      const moduleArg = {
        // Upstream starts with 40MiB and lets the heap grow.
        INITIAL_MEMORY: initialMemory ?? 41_943_040,
        print: () => {},
        printErr: (...args) => console.warn("Bergamot:", ...args),
        onAbort(what) {
          reject(new Error(`Error loading Bergamot wasm module: ${what}`));
        },
        onRuntimeInitialized: async () => {
          await Promise.resolve();
          resolve(bergamot);
        },
      };
      if (wasmModule) {
        moduleArg.instantiateWasm = (info, receiveInstance) => {
          const instance = new WebAssembly.Instance(wasmModule, info);
          receiveInstance(instance, wasmModule);
          return instance.exports;
        };
      } else {
        moduleArg.wasmBinary = wasmBinary;
      }
      const bergamot = loadBergamot(moduleArg);
    });
  }

  /**
   * Copy the model blobs into aligned wasm memory.
   *
   * @param {any} bergamot
   * @param {Record<string, ArrayBuffer>} languageModelFiles fileType -> bytes
   */
  static allocateModelMemory(bergamot, languageModelFiles) {
    const results = {};
    for (const [fileType, buffer] of Object.entries(languageModelFiles)) {
      const alignment = MODEL_FILE_ALIGNMENTS[fileType];
      if (!alignment) {
        throw new Error(`Unknown file type: "${fileType}"`);
      }
      const alignedMemory = new bergamot.AlignedMemory(
        buffer.byteLength,
        alignment
      );
      alignedMemory.getByteArrayView().set(new Uint8Array(buffer));
      results[fileType] = alignedMemory;
    }
    return results;
  }

  /**
   * Construct a single translation model.
   *
   * @param {any} bergamot
   * @param {{
   *   sourceLanguage: string,
   *   targetLanguage: string,
   *   files: Record<string, ArrayBuffer>,
   *   modelName: string,
   *   workspace?: number,
   * }} payload
   */
  static constructSingleTranslationModel(bergamot, payload) {
    const { sourceLanguage, targetLanguage, files, modelName } = payload;
    const { model, lex, vocab, srcvocab, trgvocab } =
      BergamotUtils.allocateModelMemory(bergamot, files);

    const vocabList = new bergamot.AlignedMemoryList();
    if (vocab) {
      vocabList.push_back(vocab);
    } else if (srcvocab && trgvocab) {
      vocabList.push_back(srcvocab);
      vocabList.push_back(trgvocab);
    } else {
      throw new Error("Vocabulary key is not found.");
    }

    const config = BergamotUtils.generateTextConfig({
      "beam-size": "1",
      normalize: "1.0",
      "word-penalty": "0",
      "max-length-break": "128",
      "mini-batch-words": "1024",
      // CHROME-PORT: workspace is configurable (upstream hardcodes 128).
      workspace: String(payload.workspace ?? 128),
      "max-length-factor": "2.0",
      "skip-cost": "true",
      "cpu-threads": "0",
      quiet: "true",
      "quiet-translation": "true",
      "gemm-precision": modelName.endsWith("intgemm8.bin")
        ? "int8shiftAll"
        : "int8shiftAlphaAll",
      alignment: "soft",
    });

    return new bergamot.TranslationModel(
      sourceLanguage,
      targetLanguage,
      config,
      model,
      lex ?? null,
      vocabList,
      null // no quality model
    );
  }

  /**
   * Generate a config for the Marian translation service. It requires specific whitespace.
   *
   * @param {Record<string, string>} config
   */
  static generateTextConfig(config) {
    const indent = "            ";
    let result = "\n";
    for (const [key, value] of Object.entries(config)) {
      result += `${indent}${key}: ${value}\n`;
    }
    return result + indent;
  }
}

/**
 * The Engine is created once per language pair (or pivot chain) per worker.
 *
 * CHROME-PORT: `translateBatch` translates many texts in one call to
 * BlockingService.translate (VectorString), instead of one text per call. This
 * lets Bergamot batch sentences across requests, which matters with the
 * fallback (non-mozIntGemm) GEMM that Chrome has to use.
 */
class BergamotEngine {
  /**
   * @param {any} bergamot
   * @param {string} sourceLanguage
   * @param {string} targetLanguage
   * @param {Array<Parameters<typeof BergamotUtils.constructSingleTranslationModel>[1]>} modelPayloads
   */
  constructor(bergamot, sourceLanguage, targetLanguage, modelPayloads, { cacheSize = 0 } = {}) {
    this.bergamot = bergamot;
    this.sourceLanguage = sourceLanguage;
    this.targetLanguage = targetLanguage;
    if (modelPayloads.length < 1 || modelPayloads.length > 2) {
      throw new Error("One or two (pivot) models must be provided.");
    }
    this.models = modelPayloads.map(p =>
      BergamotUtils.constructSingleTranslationModel(bergamot, p)
    );
    this.cacheSize = cacheSize;
    /**
     * CHROME-PORT (decision D7): upstream uses one BlockingService with the
     * sentence cache disabled, because a cache shared across frames/origins
     * could leak translations between them (mozilla/firefox-translations#288).
     * Here each cache key (the requesting frame's origin, assigned by the
     * engine host from chrome.runtime.Port.sender.origin) owns the cache: the
     * service (and its cache) is recreated when the key changes.
     */
    this.service = null;
    this.serviceKey = null;
  }

  #serviceFor(cacheKey) {
    const key = this.cacheSize > 0 ? cacheKey ?? "" : "";
    if (this.service && this.serviceKey === key) {
      return this.service;
    }
    // Bergamot cannot run two cached BlockingServices at once, so the cache
    // is isolated by recreating the service (wiping the cache) whenever the
    // requesting origin changes. The models are kept.
    this.service?.delete();
    this.service = new this.bergamot.BlockingService({ cacheSize: this.cacheSize });
    this.serviceKey = key;
    this.serviceSwitches = (this.serviceSwitches ?? 0) + 1;
    return this.service;
  }

  /**
   * Synchronously translate a batch.
   *
   * @param {Array<{ sourceText: string, isHTML: boolean }>} items
   * @param {string} [cacheKey] Origin of the requesting frame (cache isolation).
   * @returns {string[]} Target texts in the same order.
   */
  translateBatch(items, cacheKey) {
    const { bergamot } = this;
    const service = this.#serviceFor(cacheKey);
    const messages = new bergamot.VectorString();
    const options = new bergamot.VectorResponseOptions();
    const cleaned = [];
    /** @type {any} */
    let responses = null;
    try {
      for (const { sourceText, isHTML } of items) {
        const c = cleanText(this.sourceLanguage, sourceText);
        cleaned.push(c);
        // Empty paragraphs break the translation; they are passed through below.
        if (c.cleanedSourceText) {
          messages.push_back(c.cleanedSourceText);
          options.push_back({ qualityScores: false, alignment: true, html: isHTML });
        }
      }
      if (messages.size() > 0) {
        responses =
          this.models.length === 1
            ? service.translate(this.models[0], messages, options)
            : service.translateViaPivoting(
                this.models[0],
                this.models[1],
                messages,
                options
              );
      }
      const out = [];
      let r = 0;
      for (const c of cleaned) {
        const target = c.cleanedSourceText
          ? responses.get(r++).getTranslatedText()
          : "";
        out.push(c.whitespaceBefore + target + c.whitespaceAfter);
      }
      return out;
    } finally {
      messages.delete();
      options.delete();
      responses?.delete();
    }
  }
}

// DEBUG-BEGIN (test/dev builds only; scripts/build.mjs strips DEBUG blocks from release builds)
/**
 * Ported MockedEngine: uppercases text instead of translating. Used for DOM
 * tests without models.
 */
class MockedEngine {
  constructor(sourceLanguage, targetLanguage) {
    this.sourceLanguage = sourceLanguage;
    this.targetLanguage = targetLanguage;
  }

  translateBatch(items) {
    return items.map(({ sourceText, isHTML }) => {
      const html = isHTML ? ", html" : "";
      return `${sourceText.toUpperCase()} [${this.sourceLanguage} to ${this.targetLanguage}${html}]`;
    });
  }
}
// DEBUG-END
