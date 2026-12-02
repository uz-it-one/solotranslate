import { test } from "node:test";
import assert from "node:assert/strict";
import { computeWorkerCount, computePivotWorkerCount, DEFAULT_SETTINGS } from "../../extension/src/shared/settings.js";
import { groupDirectModels, findModelChain } from "../../extension/src/shared/model-store.js";
import { estimateWords } from "../../extension/src/offscreen/engine-pool.js";

const GB = 1024 ** 3;

test("auto worker count: CPU, memory and the cap of 6 (D3)", () => {
  const s = DEFAULT_SETTINGS;
  assert.equal(computeWorkerCount(s, { hardwareConcurrency: 12, totalRamBytes: 64 * GB }), 6);
  assert.equal(computeWorkerCount(s, { hardwareConcurrency: 4, totalRamBytes: 64 * GB }), 2);
  assert.equal(computeWorkerCount(s, { hardwareConcurrency: 16, totalRamBytes: 8 * GB }), 4);
  assert.equal(computeWorkerCount(s, { hardwareConcurrency: 2, totalRamBytes: 4 * GB }), 1);
  assert.equal(computeWorkerCount(s, { hardwareConcurrency: 12 }), 2, "unknown RAM is conservative");
  assert.equal(computeWorkerCount({ ...s, workerCount: 8 }, { hardwareConcurrency: 4 }), 8, "manual override wins");
  assert.equal(computeWorkerCount({ ...s, workerCount: 0 }, { hardwareConcurrency: 4 }), 1);
  assert.equal(computePivotWorkerCount(6), 4);
  assert.equal(computePivotWorkerCount(1), 1);
});

const file = (src, trg, fileType, version = "3.0", architecture = "base") => ({
  recordId: `${src}${trg}-${fileType}-${version}`, name: `${fileType}.${src}${trg}`, fileType,
  sourceLanguage: src, targetLanguage: trg, version, architecture, opfsPath: `models/${src}${trg}-${fileType}-${version}.bin`,
});

test("direct models need model + vocab(s) of one version", () => {
  const m = groupDirectModels([
    file("en", "ko", "model"), file("en", "ko", "lex"), file("en", "ko", "vocab"),
    file("en", "ja", "model", "3.0", "base-memory"), file("en", "ja", "srcvocab", "3.0", "base-memory"),
    file("ko", "en", "model"), // incomplete: no vocab
  ]);
  assert.deepEqual([...m.keys()].sort(), ["en,ko"]);
  assert.deepEqual(Object.keys(m.get("en,ko").files).sort(), ["lex", "model", "vocab"]);
});

test("newest complete version wins during an upgrade", () => {
  const m = groupDirectModels([
    file("en", "ko", "model", "3.0"), file("en", "ko", "vocab", "3.0"),
    file("en", "ko", "model", "3.1"), // 3.1 still downloading (no vocab yet)
  ]);
  assert.equal(m.get("en,ko").version, "3.0");
});

test("pivot through English, never more than once", () => {
  const files = ["ja,en", "en,ko", "ko,en"].flatMap(p => {
    const [s, t] = p.split(",");
    return [file(s, t, "model"), file(s, t, "vocab")];
  });
  const m = groupDirectModels(files);
  assert.deepEqual(findModelChain(m, "ja", "ko").map(x => `${x.sourceLanguage}${x.targetLanguage}`), ["jaen", "enko"]);
  assert.equal(findModelChain(m, "en", "ko").length, 1);
  assert.equal(findModelChain(m, "ko", "ja"), null);
  assert.equal(findModelChain(m, "en", "ja"), null);
});

test("word estimate for batch budgeting", () => {
  assert.equal(estimateWords("Hello <b>big</b> world"), 3);
  assert.equal(estimateWords("東京駅"), 2);
  assert.equal(estimateWords("안녕하세요 세계"), 4);
});
