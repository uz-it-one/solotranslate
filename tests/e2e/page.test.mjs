// Phase 3: page translation layer (ported TranslationsDocument in a content
// script). DOM behaviour is checked with the mocked engine against Firefox's
// own test pages and expected outputs (tests/browser/browser_translations_*.js);
// the real engine is checked on small en/ja/ko fixtures.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { launchWithExtension, serveFixtures } from "./browser.mjs";

let ctx, h;
before(async () => {
  ({ ctx, harness: h } = await launchWithExtension({ profile: "page" }));
  await serveFixtures(ctx);
  await h.evaluate(() => t.install(["en-ko-base", "ja-en-base", "ko-en-base", "en-ja-base-memory"]));
});
after(async () => ctx?.close());

const ev = (fn, arg) => h.evaluate(fn, arg);

async function open(url) {
  const page = await ctx.newPage();
  await page.goto(url);
  return page;
}

async function translate(urlPart, src, trg, extra) {
  const r = await ev(([u, s, t2, e]) => t.translateTab(u, s, t2, e), [urlPart, src, trg, extra ?? {}]);
  assert.equal(r.ok, true, r.error);
  assert.ok(r.frames.length >= 1 && r.frames.every(f => f.ok), JSON.stringify(r.frames));
  return r;
}

const text = (page, selector) => page.locator(selector).first().innerText();
async function waitText(page, selector, expected, timeout = 30000) {
  await page.waitForFunction(
    ([sel, exp]) => document.querySelector(sel)?.innerText.trim() === exp,
    [selector, expected],
    { timeout }
  ).catch(async () => assert.fail(`${selector}: expected "${expected}", got "${await text(page, selector)}"`));
}

test("mocked engine: Firefox full-page test (content-eager)", async () => {
  await ev(() => t.saveSettings({ mockEngine: true }));
  await ev(() => t.closeOffscreen());
  const page = await open("https://b4c.test/upstream/translations-tester-es.html");
  await translate("translations-tester-es.html", "es", "en", { mode: "content-eager" });
  // Expectations copied from browser_translations_full_page.js.
  await waitText(page, "h1", "DON QUIJOTE DE LA MANCHA [es to en]");
  await waitText(page, "p:last-of-type", "— PUES, AUNQUE MOVÁIS MÁS BRAZOS QUE LOS DEL GIGANTE BRIAREO, ME LO HABÉIS DE PAGAR. [es to en]");
  await page.evaluate(() => { document.querySelector("h1").innerText = "Este es un titulo"; });
  await waitText(page, "h1", "ESTE ES UN TITULO [es to en]");
  assert.equal(
    (await text(page, "header")).trim(),
    "The following is an excerpt from Don Quijote de la Mancha, which is in the public domain",
    "other languages are not translated"
  );
  assert.equal(await page.evaluate(() => document.documentElement.lang), "en");
  // In-viewport attribute translation.
  await page.waitForFunction(() => document.querySelector("h1").title === "ESTE ES EL TÍTULO DEL ENCABEZADO DE PÁGINA [es to en]");
  const status = await ev(() => t.tabStatus("translations-tester-es.html"));
  const top = status.frames.find(f => f.isTopFrame);
  assert.ok(top.firstVisibleMs !== null && top.firstVisibleMs < 3000, `first visible ${top.firstVisibleMs}`);
  await page.waitForFunction(() => true);
  await page.close();
});

test("mocked engine: shadow DOM (open, nested)", async () => {
  const page = await open("https://b4c.test/upstream/translations-tester-shadow-dom-es.html");
  await translate("translations-tester-shadow-dom-es.html", "es", "en");
  const shadowText = (hostSel, innerSel) =>
    page.evaluate(([h2, i]) => {
      let root = document.querySelector(h2).shadowRoot;
      if (i) root = root.querySelector(i).shadowRoot;
      return root.querySelector("p").textContent;
    }, [hostSel, innerSel]);
  await page.waitForFunction(() => document.querySelector("#host").shadowRoot.querySelector("p").textContent.includes("[es to en]"));
  assert.equal(await shadowText("#host"), "THIS IS SHADOW DOM CONTENT [es to en]");
  await page.waitForFunction(() => document.querySelector("#host").shadowRoot.querySelector("#innerHost").shadowRoot.querySelector("p").textContent.includes("[es to en]"));
  assert.equal(await shadowText("#host", "#innerHost"), "THIS IS CONTENT IN A NESTED SHADOW DOM [es to en]");
  await page.waitForFunction(() => document.querySelector("#host2").shadowRoot.querySelector("p").textContent.includes("[es to en]"));
  await page.close();
});

test("mocked engine: closed shadow roots are reached via chrome.dom", async () => {
  const page = await open("https://b4c.test/fixtures/en-article.html?closed");
  await page.evaluate(() => {
    const host = document.createElement("div");
    document.body.append(host);
    // The page keeps its own reference; the extension can only reach the
    // closed root through chrome.dom.openOrClosedShadowRoot.
    window.__closedRoot = host.attachShadow({ mode: "closed" });
    window.__closedRoot.innerHTML = "<p id='closed'>closed shadow text</p>";
  });
  await translate("en-article.html?closed", "en", "ko");
  await page.waitForFunction(() => document.querySelector("h1").innerText.includes("[en to ko]"));
  await page.waitForFunction(() => window.__closedRoot.querySelector("p").textContent === "CLOSED SHADOW TEXT [en to ko]", null, { timeout: 15000 });
  await page.close();
});

test("mocked engine: iframes are translated in every frame", async () => {
  const page = await open("https://b4c.test/upstream/translations-tester-iframe-es.html");
  const r = await translate("translations-tester-iframe-es.html", "es", "en");
  assert.ok(r.frames.length >= 2, `frames: ${r.frames.length}`);
  const frame = page.frames().find(f => f.url().includes("frame=top"));
  await frame.waitForFunction(() => document.querySelector("h1")?.innerText === "DON QUIJOTE DE LA MANCHA [es to en]");
  await page.close();
});

test("mocked engine: notranslate, code and the page's own scripts are left alone", async () => {
  const page = await open("https://b4c.test/fixtures/en-article.html?plain");
  await translate("en-article.html?plain", "en", "ko");
  await waitText(page, "h1", "ON-DEVICE TRANSLATION [en to ko]");
  assert.equal((await text(page, ".notranslate")).trim(), "Brand Name Do Not Translate");
  assert.equal((await text(page, "code")).trim(), "const value = 42;");
  // The isolated-world polyfills must not leak into the page's world.
  assert.equal(
    await page.evaluate(() => "documentGlobal" in Node.prototype || "flattenedTreeParentNode" in Node.prototype || "parseFromSafeString" in DOMParser.prototype),
    false
  );
  await page.close();
});

test("real engine: en→ko keeps inline markup", async () => {
  await ev(() => t.saveSettings({ mockEngine: false }));
  await ev(() => t.closeOffscreen());
  const page = await open("https://b4c.test/fixtures/en-article.html?real");
  await translate("en-article.html?real", "en", "ko");
  await page.waitForFunction(() => /[가-힣]/.test(document.querySelector("h1").innerText), null, { timeout: 60000 });
  await page.waitForFunction(() => /[가-힣]/.test(document.querySelector("p").innerText), null, { timeout: 60000 });
  const p = await page.evaluate(() => ({ a: document.querySelector("p a")?.textContent, b: document.querySelector("p b")?.textContent, href: document.querySelector("p a")?.getAttribute("href") }));
  assert.ok(p.a && p.b, `inline elements kept: ${JSON.stringify(p)}`);
  assert.equal(p.href, "#x");
  await page.close();
});

test("real engine: ja→ko through the English pivot", async () => {
  const page = await open("https://b4c.test/fixtures/ja-article.html");
  const detection = await ev(() => t.detect("ja-article.html"));
  assert.equal(detection.detection.language, "ja");
  await translate("ja-article.html", "ja", "ko");
  await page.waitForFunction(() => /[가-힣]/.test(document.querySelector("h1").innerText) && /[가-힣]/.test(document.querySelectorAll("p")[1].innerText), null, { timeout: 60000 });
  await page.close();
});

test("real engine: ko→en and ko→ja (fixture)", async () => {
  const page = await open("https://b4c.test/fixtures/ko-article.html");
  assert.equal((await ev(() => t.detect("ko-article.html"))).detection.language, "ko");
  await translate("ko-article.html", "ko", "en");
  await page.waitForFunction(() => /[A-Za-z]{3,}/.test(document.querySelector("h1").innerText) && !/[가-힣]/.test(document.querySelector("li").innerText), null, { timeout: 60000 });
  const page2 = await open("https://b4c.test/fixtures/ko-article.html?ja");
  await translate("ko-article.html?ja", "ko", "ja");
  await page2.waitForFunction(() => /[぀-ヿ一-鿿]/.test(document.querySelector("h1").innerText) && !/[가-힣]/.test(document.querySelector("li").innerText), null, { timeout: 60000 });
  await page.close();
  await page2.close();
});
