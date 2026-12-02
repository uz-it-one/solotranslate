// D12: a translation continues while the user moves between pages of the same
// site. Runs with production permissions (activeTab only, no <all_urls>).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { launchWithActiveTabOnly, serveFixtures } from "./browser.mjs";

let env, h, ctx;
before(async () => {
  env = await launchWithActiveTabOnly({ profile: "session" });
  ({ harness: h, ctx } = env);
  await serveFixtures(ctx);
  await h.evaluate(() => t.saveSettings({ mockEngine: true }));
});
after(async () => env?.close());

const ev = (fn, arg) => h.evaluate(fn, arg);
const translated = page => page.waitForFunction(() => /\[(en|es|ko) to ko\]|\[es to ko/.test(document.querySelector("h1")?.innerText ?? ""), null, { timeout: 15000 });

async function openAndTranslate(url, source) {
  const page = await ctx.newPage();
  await page.goto(url);
  await page.bringToFront();
  await env.clickAction(page); // the user's click grants activeTab
  // Close the popup the click opened; the translation is started directly.
  for (const p of ctx.pages()) if (p.url().includes("popup.html")) await p.close();
  const tabId = await ev(async u => (await chrome.tabs.query({})).find(t => t.url === u)?.id, url);
  const r = await ev(([id, s]) => t.sw({ type: t.MSG.TRANSLATE_TAB, tabId: id, sourceLanguage: s, targetLanguage: "ko" }), [tabId, source]);
  assert.equal(r.ok, true, r.error);
  await translated(page);
  return { page, tabId };
}

test("same-origin navigation keeps translating, with activeTab only", async () => {
  const { page, tabId } = await openAndTranslate("https://b4c.test/fixtures/en-article.html", "en");
  assert.equal((await ev(id => t.sw({ type: t.MSG.GET_TAB_SESSION, tabId: id }), tabId)).session.origin, "https://b4c.test");
  // Another page of the same site.
  await page.goto("https://b4c.test/fixtures/en-article.html?next");
  await page.waitForFunction(() => document.querySelector("h1")?.innerText === "ON-DEVICE TRANSLATION [en to ko]", null, { timeout: 15000 });
  // A page in a language without models (es) is skipped, not mistranslated...
  await page.goto("https://b4c.test/upstream/translations-tester-es.html");
  await page.waitForTimeout(2000);
  assert.equal(await page.locator("h1").innerText(), "Don Quijote de La Mancha");
  // ...and the session continues on the next page.
  await page.goto("https://b4c.test/fixtures/en-article.html?again");
  await page.waitForFunction(() => document.querySelector("h1")?.innerText === "ON-DEVICE TRANSLATION [en to ko]", null, { timeout: 15000 });
  await page.close();
});

test("navigating to another site ends the session", async () => {
  const { page, tabId } = await openAndTranslate("https://b4c.test/fixtures/en-article.html?leave", "en");
  await page.goto("https://other.b4c-test.invalid/").catch(() => {});
  await page.waitForTimeout(1000);
  assert.equal((await ev(id => t.sw({ type: t.MSG.GET_TAB_SESSION, tabId: id }), tabId)).session, null);
  // Coming back to the first site does not resume it.
  await page.goto("https://b4c.test/fixtures/en-article.html?back");
  await page.waitForTimeout(2000);
  assert.equal(await page.locator("h1").innerText(), "On-device translation");
  await page.close();
});

test("show original ends the session (the reload is not translated)", async () => {
  const { page, tabId } = await openAndTranslate("https://b4c.test/fixtures/en-article.html?orig", "en");
  await ev(id => t.sw({ type: t.MSG.CLEAR_TAB_SESSION, tabId: id }), tabId);
  await page.reload();
  await page.waitForTimeout(2000);
  assert.equal(await page.locator("h1").innerText(), "On-device translation");
  await page.close();
});

test("a page already in the target language is left alone but keeps the session", async () => {
  const { page, tabId } = await openAndTranslate("https://b4c.test/fixtures/en-article.html?keep", "en");
  await page.goto("https://b4c.test/fixtures/ko-article.html?keep");
  await page.waitForTimeout(2000);
  assert.equal(await page.locator("h1").innerText(), "온디바이스 번역 테스트");
  assert.ok((await ev(id => t.sw({ type: t.MSG.GET_TAB_SESSION, tabId: id }), tabId)).session);
  await page.goto("https://b4c.test/fixtures/en-article.html?keep2");
  await page.waitForFunction(() => document.querySelector("h1")?.innerText === "ON-DEVICE TRANSLATION [en to ko]", null, { timeout: 15000 });
  await page.close();
});
