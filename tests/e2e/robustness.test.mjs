// Robustness and security scenarios (plan §4 Phase 6). Only light pipeline
// tests: load tests (long benchmark pages, several engines at once) were
// removed at the user's request.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { launchWithExtension, serveFixtures } from "./browser.mjs";

let ctx, h;
before(async () => {
  ({ ctx, harness: h } = await launchWithExtension({ profile: "robust" }));
  await serveFixtures(ctx);
  await h.evaluate(() => t.install(["en-ko-base"]));
});
after(async () => ctx?.close());

const ev = (fn, arg) => h.evaluate(fn, arg);

async function open(url) {
  const page = await ctx.newPage();
  await page.goto(url);
  await page.bringToFront();
  return page;
}

async function translate(urlPart, src, trg) {
  const r = await ev(([u, s, t2]) => t.translateTab(u, s, t2), [urlPart, src, trg]);
  assert.equal(r.ok, true, r.error);
  return r;
}

test("Trusted Types pages are translated (sanitizing parser in the isolated world)", async () => {
  const page = await open("https://b4c.test/fixtures/en-article.html?trusted-types");
  // The page itself cannot use innerHTML strings.
  const blocked = await page.evaluate(() => { try { document.body.innerHTML = "<b>x</b>"; return false; } catch { return true; } });
  assert.equal(blocked, true, "fixture enforces Trusted Types");
  await translate("en-article.html?trusted-types", "en", "ko");
  await page.waitForFunction(() => /[가-힣]/.test(document.querySelector("h1").innerText) && document.querySelector("p a"), null, { timeout: 60000 });
  await page.close();
});

test("a page that keeps re-rendering does not cause a request loop", async () => {
  await ev(() => t.closeOffscreen());
  const page = await open("https://b4c.test/fixtures/rerender.html");
  await translate("rerender.html", "en", "ko");
  await page.waitForTimeout(6000); // ~20 re-renders
  const st = await ev(() => t.offscreenStatus());
  const engineRequests = st.pools.reduce((a, p) => a + p.stats.requests, 0);
  // Re-rendered text is answered from the page's translation cache, not by the engine.
  assert.ok(engineRequests <= 10, `engine requests: ${engineRequests}`);
  await page.close();
});

test("content scripts cannot send privileged messages", async () => {
  const url = "en-article.html?content-script";
  const page = await open(`https://b4c.test/fixtures/${url}`);
  const M = await ev(() => t.MSG);
  const asPage = message => ev(([u, m]) => t.asContentScript(u, m), [url, message]);
  const koFiles = async () => (await ev(() => t.listInstalledFiles())).filter(f => f.sourceLanguage === "ko" || f.targetLanguage === "ko").length;
  const installedBefore = await koFiles();
  assert.ok(installedBefore > 0);

  // What a content script needs is allowed (and creates the offscreen document).
  assert.equal((await asPage({ type: M.ENSURE_ENGINE_HOST })).response?.ok, true);
  assert.equal(await ev(() => t.offscreenExists()), true);

  // Service-worker commands are refused.
  const refusals = [
    { type: M.DELETE_LANGUAGE, language: "ko" },
    { type: M.DOWNLOAD_LANGUAGE, language: "ro" },
    { type: M.TRANSLATE_TAB, tabId: await ev(u => t.tabId(u), url), sourceLanguage: "en", targetLanguage: "ko" },
    { type: M.CLEAR_TAB_SESSION, tabId: 1 },
    { type: M.POPUP_STATE, tabId: 1 },
  ];
  for (const message of refusals) {
    const r = await asPage(message);
    assert.equal(r.response?.ok, false, `${message.type} must be refused`);
    assert.match(r.response.error, /Not allowed/);
  }
  assert.equal(await koFiles(), installedBefore, "nothing was deleted");

  // Offscreen control messages are ignored: no download job, pools untouched.
  const evil = {
    id: "evil", decompressedSize: 4, decompressedHash: "0".repeat(64), sourceLanguage: "xx", targetLanguage: "en",
    download: { url: "https://b4c.test/evil.bin", compression: "none" },
  };
  for (const message of [
    { type: M.OFFSCREEN_DOWNLOAD, language: "evil", records: [evil] },
    { type: M.OFFSCREEN_CLOSE_POOLS },
  ]) {
    const r = await asPage(message);
    assert.notEqual(r.response?.ok, true, `${message.type} must be ignored`);
  }
  const { downloads } = await ev(() => t.sw({ type: t.MSG.DOWNLOAD_STATUS }));
  assert.equal(downloads.some(d => d.language === "evil"), false, "no download was started");
  await page.close();
});
