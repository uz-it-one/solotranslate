import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  compareVersions, isBetterRecordVersion, evaluateFilterExpression, desktopReleaseEnv,
  selectRecords, recordsForLanguage, listLanguages,
} from "../../extension/src/shared/registry.js";

const snapshot = JSON.parse(readFileSync(new URL("../../extension/vendor/registry-snapshot.json", import.meta.url)));
const env = desktopReleaseEnv("mac");

test("version comparison matches Mozilla's for the forms in use", () => {
  assert.ok(compareVersions("3.0a1", "3.0") < 0);
  assert.ok(compareVersions("3.0a", "3.0a1") < 0);
  assert.ok(compareVersions("3.1", "3.0") > 0);
  assert.equal(compareVersions("3", "3.0"), 0);
  assert.ok(isBetterRecordVersion(3, 3, "3.0", undefined));
  assert.ok(!isBetterRecordVersion(3, 3, "4.0a1", undefined));
  assert.ok(!isBetterRecordVersion(3, 3, "2.9", undefined));
  assert.ok(isBetterRecordVersion(3, 3, "3.1", "3.0"));
});

test("filter expressions: desktop release", () => {
  assert.equal(evaluateFilterExpression("", env), true);
  assert.equal(evaluateFilterExpression("env.appinfo.OS == 'Android'", env), false);
  assert.equal(evaluateFilterExpression("env.appinfo.OS != 'Android'", env), true);
  assert.equal(evaluateFilterExpression("env.channel == 'default' || env.channel == 'nightly'", env), false);
  assert.equal(evaluateFilterExpression("env.version|versionCompare('130') >= 0", env), false, "unknown syntax excluded");
});

test("selection picks Firefox desktop models: en→ko base 3.0 with lex", () => {
  const sel = selectRecords(snapshot.records, { env });
  const enko = sel.filter(r => r.sourceLanguage === "en" && r.targetLanguage === "ko");
  assert.deepEqual(enko.map(r => r.fileType).sort(), ["lex", "model", "vocab"]);
  assert.ok(enko.every(r => r.version === "3.0" && r.architecture === "base"));
  const enja = sel.filter(r => r.sourceLanguage === "en" && r.targetLanguage === "ja");
  assert.ok(enja.length >= 3 && enja.every(r => r.architecture === "base-memory"));
  assert.ok(!sel.some(r => r.filter_expression?.includes("== 'Android'")));
  // One model per pair.
  const models = sel.filter(r => r.fileType === "model").map(r => `${r.sourceLanguage},${r.targetLanguage}`);
  assert.equal(new Set(models).size, models.length);
});

test("language list and per-language records", () => {
  const sel = selectRecords(snapshot.records, { env });
  const langs = listLanguages(sel);
  const ko = langs.find(l => l.language === "ko");
  assert.ok(ko.toPivot && ko.fromPivot && ko.downloadSize > 50e6);
  assert.ok(!langs.some(l => l.language === "en"));
  assert.ok(langs.length > 40, `languages: ${langs.length}`);
  const recs = recordsForLanguage(sel, "ja");
  assert.ok(recs.some(r => r.sourceLanguage === "ja") && recs.some(r => r.targetLanguage === "ja"));
  assert.deepEqual(recordsForLanguage(sel, "en"), []);
});

test("download locations come from Mozilla's public bucket (D6)", async () => {
  const { attachDownloadLocations, DEFAULT_MODELS_BASE } = await import("../../extension/src/shared/registry.js");
  const gcs = JSON.parse(readFileSync(new URL("../../extension/vendor/models-index-snapshot.json", import.meta.url)));
  const sel = selectRecords(snapshot.records, { env });
  const overrides = JSON.parse(readFileSync(new URL("../../extension/vendor/models-overrides.json", import.meta.url)));
  const located = attachDownloadLocations(sel, gcs, overrides);
  const enko = located.filter(r => r.sourceLanguage === "en" && r.targetLanguage === "ko");
  assert.equal(enko.length, 3);
  for (const r of enko) {
    assert.ok(r.download.url.startsWith(DEFAULT_MODELS_BASE + "/models/en-ko/"));
    assert.ok(r.download.url.endsWith(`/${r.name}.gz`));
  }
  const { unlocatedPairs } = await import("../../extension/src/shared/registry.js");
  // Known gap: Firefox's shipped hr/sr/bs→en models are not in the public bucket.
  assert.deepEqual(unlocatedPairs(sel, located).sort(), ["bs,en", "hr,en", "sr,en"]);
  assert.ok(located.some(r => r.sourceLanguage === "az" && r.targetLanguage === "en"), "az→en via build-time override");
  assert.ok(located.some(r => r.targetLanguage === "zh-Hant"), "zh-Hant via bucket alias");
});
