// Phase 2: registry + downloads against the real Mozilla registry/CDN.
// Downloads the smallest language (~28 MB) once.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { launchWithExtension } from "./browser.mjs";

let ctx, h;
before(async () => {
  ({ ctx, harness: h } = await launchWithExtension({ profile: "models" }));
});
after(async () => ctx?.close());

const ev = (fn, arg) => h.evaluate(fn, arg);
const sw = msg => ev(m => t.sw(m), msg);
const MSG = () => ev(() => t.MSG);

test("language list comes from the live registry with install states", async () => {
  const M = await MSG();
  const r = await sw({ type: M.LIST_LANGUAGES });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.source, "live");
  assert.ok(r.languages.length > 40);
  const ko = r.languages.find(l => l.language === "ko");
  assert.equal(ko.state, "not-installed");
  assert.ok(ko.downloadSize > 50e6);
  assert.ok(ko.toPivot && ko.fromPivot);
  // D6: the shipped hr→en model is not in Mozilla's public bucket: target-only.
  const hr = r.languages.find(l => l.language === "hr");
  assert.deepEqual([hr.toPivot, hr.fromPivot], [false, true]);
  assert.ok(r.languages.find(l => l.language === "zh-Hant")?.toPivot, "zh-Hant resolved via bucket alias");
});

test("download, use and delete a language (ro)", async () => {
  const M = await MSG();
  const started = await sw({ type: M.DOWNLOAD_LANGUAGE, language: "ro" });
  assert.equal(started.ok, true, started.error);
  // Wait for completion via broadcast progress.
  await h.waitForFunction(() => t.progress().some(p => p.language === "ro" && p.state !== "downloading"), null, { timeout: 180000 });
  const final = (await ev(() => t.progress())).filter(p => p.language === "ro").at(-1);
  assert.equal(final.state, "done", final.error);
  assert.ok(final.received > 20e6, `${final.received}/${final.total}`);
  const progressEvents = (await ev(() => t.progress())).filter(p => p.language === "ro" && p.state === "downloading");
  assert.ok(progressEvents.length > 2, "progress is reported while downloading");

  const list = await sw({ type: M.LIST_LANGUAGES });
  assert.equal(list.languages.find(l => l.language === "ro").state, "installed");
  const files = await ev(() => t.listInstalledFiles());
  assert.ok(files.some(f => f.sourceLanguage === "ro" && f.fileType === "lex"), "lex files are installed (D5)");

  const pair = await sw({ type: M.GET_PAIR_STATUS, sourceLanguage: "ro", targetLanguage: "en" });
  assert.deepEqual([pair.installed, pair.pivot], [true, false]);

  await ev(() => t.connect("ro", "ro", "en"));
  assert.equal((await ev(() => t.client("ro").status())).status, "ready");
  await ev(() => t.client("ro").request(1, "Bună ziua, lume!"));
  const r = await ev(() => t.client("ro").response(1));
  assert.match(r.targetText, /hello|good|day|world/i);

  // Re-running the download is a no-op (resume semantics: nothing left to fetch).
  await sw({ type: M.DOWNLOAD_LANGUAGE, language: "ro" });
  await h.waitForFunction(() => t.progress().filter(p => p.language === "ro" && p.state === "done").length >= 2, null, { timeout: 30000 });
  const second = (await ev(() => t.progress())).filter(p => p.language === "ro").at(-1);
  assert.equal(second.files, 0);

  const del = await sw({ type: M.DELETE_LANGUAGE, language: "ro" });
  assert.equal(del.ok, true, del.error);
  assert.ok(del.deleted >= 6);
  const after = await sw({ type: M.LIST_LANGUAGES });
  assert.equal(after.languages.find(l => l.language === "ro").state, "not-installed");
  const opfs = await ev(async () => {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle("models");
    const names = [];
    for await (const [n] of dir.entries()) names.push(n);
    return names;
  });
  assert.equal(opfs.length, 0, `OPFS leftovers: ${opfs}`);
});

test("cancelling a download leaves no partial install", async () => {
  const M = await MSG();
  await sw({ type: M.DOWNLOAD_LANGUAGE, language: "el" });
  await h.waitForFunction(() => t.progress().some(p => p.language === "el" && p.received > 1e6), null, { timeout: 60000 });
  await sw({ type: M.CANCEL_DOWNLOAD, language: "el" });
  await h.waitForFunction(() => t.progress().some(p => p.language === "el" && p.state !== "downloading"), null, { timeout: 30000 });
  const last = (await ev(() => t.progress())).filter(p => p.language === "el").at(-1);
  assert.equal(last.state, "cancelled");
  const list = await sw({ type: M.LIST_LANGUAGES });
  assert.notEqual(list.languages.find(l => l.language === "el").state, "installed");
  await sw({ type: M.DELETE_LANGUAGE, language: "el" });
});

test("registry falls back to the bundled snapshot when offline", async () => {
  const M = await MSG();
  await ev(() => t.clearRegistryCache());
  await ev(() => t.saveSettings({ registryBaseUrl: "https://registry.invalid/v1" }));
  const r = await sw({ type: M.LIST_LANGUAGES });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.source, "snapshot");
  assert.ok(r.languages.length > 40);
  await ev(() => t.saveSettings({ registryBaseUrl: "https://firefox.settings.services.mozilla.com/v1" }));
  await ev(() => t.clearRegistryCache());
});
