// Popup, options (language manager, settings), always-translate.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { launchWithExtension, serveFixtures, ROOT } from "./browser.mjs";

let ctx, h, extId;
const SHOTS = path.join(ROOT, ".cache/screenshots");
before(async () => {
  ({ ctx, harness: h, extId } = await launchWithExtension({ profile: "ui" }));
  await serveFixtures(ctx);
  await h.evaluate(() => t.install(["ko-en-base", "en-ja-base-memory"]));
  await mkdir(SHOTS, { recursive: true });
});
after(async () => ctx?.close());

async function openPopupFor(urlPart) {
  const tabId = await h.evaluate(u => t.tabId(u), urlPart);
  const popup = await ctx.newPage();
  await popup.setViewportSize({ width: 340, height: 420 });
  await popup.goto(`chrome-extension://${extId}/src/ui/popup.html?tabId=${tabId}`);
  return popup;
}

test("popup: detects Korean, translates ko→ja, shows progress and completion", async () => {
  const page = await ctx.newPage();
  await page.goto("https://b4c.test/fixtures/ko-article.html?popup");
  const popup = await openPopupFor("ko-article.html?popup");
  await popup.waitForFunction(() => document.querySelector("#source option:checked")?.textContent.includes("("));
  assert.equal(await popup.locator("#source").inputValue(), "ko");
  await popup.selectOption("#target", "ja");
  await popup.waitForFunction(() => !document.querySelector("#translate").disabled);
  await popup.screenshot({ path: path.join(SHOTS, "popup-ready.png") });
  await popup.click("#translate");
  await page.waitForFunction(() => /[぀-ヿ一-鿿]/.test(document.querySelector("h1").innerText), null, { timeout: 60000 });
  await popup.waitForFunction(() => /\d/.test(document.querySelector("#status").textContent) && !document.querySelector("#original").hidden, null, { timeout: 30000 });
  await popup.screenshot({ path: path.join(SHOTS, "popup-translated.png") });
  await popup.close();
  await page.close();
});

test("popup: missing models offer a download with the size", async () => {
  const page = await ctx.newPage();
  await page.goto("https://b4c.test/upstream/translations-tester-es.html?popup");
  const popup = await openPopupFor("translations-tester-es.html?popup");
  await popup.waitForFunction(() => document.querySelector("#source option:checked")?.value === "es");
  await popup.selectOption("#target", "ko");
  await popup.waitForSelector("#download:not([hidden])");
  assert.equal(await popup.locator("#translate").isDisabled(), true);
  assert.match(await popup.locator("#download-button").innerText(), /MB/);
  await popup.screenshot({ path: path.join(SHOTS, "popup-download.png") });
  await popup.close();
  await page.close();
});

test("popup: protected pages explain they cannot be translated", async () => {
  const page = await ctx.newPage();
  await page.goto("chrome://version");
  const popup = await openPopupFor("chrome://version");
  await popup.waitForSelector("#message:not([hidden])");
  assert.equal(await popup.locator("#translate").isDisabled(), true);
  await popup.close();
  await page.close();
});

test("popup: PDF pages explain that PDFs cannot be translated", async () => {
  const page = await ctx.newPage();
  await page.goto("https://b4c.test/fixtures/sample.pdf").catch(() => {});
  const popup = await openPopupFor("sample.pdf");
  await popup.waitForSelector("#message:not([hidden])");
  assert.match(await popup.locator("#message").innerText(), /PDF/);
  assert.equal(await popup.locator("#translate").isDisabled(), true);
  assert.equal(await popup.locator("#download").isHidden(), true);
  await popup.close();
  await page.close();
});

test("popup: offline, a missing language cannot be downloaded", async () => {
  const page = await ctx.newPage();
  await page.goto("https://b4c.test/upstream/translations-tester-es.html?offline");
  const popup = await openPopupFor("translations-tester-es.html?offline");
  await popup.waitForFunction(() => document.querySelector("#source option:checked")?.value === "es");
  await ctx.setOffline(true);
  try {
    await popup.waitForFunction(() => document.querySelector("#download-button")?.disabled && !document.querySelector("#message").hidden);
    assert.match(await popup.locator("#message").innerText(), /offline|오프라인|オフライン/i);
  } finally {
    await ctx.setOffline(false);
  }
  await popup.waitForFunction(() => !document.querySelector("#download-button").disabled);
  await popup.close();
  await page.close();
});

test("popup: a download in progress shows its progress, not the button", async () => {
  const page = await ctx.newPage();
  await page.goto("https://b4c.test/upstream/translations-tester-es.html?downloading");
  await h.evaluate(() => chrome.runtime.sendMessage({ type: "b4c:download-language", language: "es" }));
  try {
    const popup = await openPopupFor("translations-tester-es.html?downloading");
    await popup.waitForFunction(() => document.querySelector("#source option:checked")?.value === "es");
    await popup.selectOption("#target", "en");
    await popup.waitForFunction(() => !document.querySelector("#download-progress").hidden);
    assert.equal(await popup.locator("#download-button").isDisabled(), true);
    assert.match(await popup.locator("#download-button").innerText(), /%/);
    await popup.close();
  } finally {
    await h.evaluate(async () => {
      await chrome.runtime.sendMessage({ type: "b4c:cancel-download", language: "es" });
      await chrome.runtime.sendMessage({ type: "b4c:delete-language", language: "es" });
    });
  }
  await page.close();
});

test("options: language list, search, download and delete", async () => {
  const opt = await ctx.newPage();
  await opt.setViewportSize({ width: 900, height: 1000 });
  await opt.goto(`chrome-extension://${extId}/src/ui/options.html`);
  await opt.waitForSelector("#languages li");
  assert.ok((await opt.locator("#languages li").count()) > 40);
  await opt.screenshot({ path: path.join(SHOTS, "options.png"), fullPage: true });
  // Search by language code (names are localized to the browser UI language).
  await opt.fill("#search", "ro");
  await opt.waitForFunction(() => document.querySelectorAll("#languages li").length >= 1 && document.querySelectorAll("#languages li").length <= 3);
  const ro = opt.locator('#languages li[data-language="ro"]');
  await ro.getByRole("button").first().click();
  await opt.waitForFunction(() => document.querySelector('#languages li[data-language="ro"] .progress, #languages li[data-language="ro"] .ok'), null, { timeout: 30000 });
  await opt.waitForFunction(() => document.querySelector('#languages li[data-language="ro"] .ok'), null, { timeout: 180000 });
  await ro.locator("button.danger").click();
  await opt.waitForFunction(() => !document.querySelector('#languages li[data-language="ro"] .ok'), null, { timeout: 30000 });
  await opt.close();
});

test("options: settings are saved; worker count is a user choice, no mode setting", async () => {
  const opt = await ctx.newPage();
  await opt.goto(`chrome-extension://${extId}/src/ui/options.html`);
  await opt.waitForSelector("#workers option", { state: "attached" });
  assert.equal(await opt.locator("input[name=mode]").count(), 0);
  await opt.selectOption("#workers", "3");
  await opt.fill("#never-sites", "https://example.com/path\nexample.org");
  await opt.click("#save");
  await opt.waitForFunction(() => document.querySelector("#saved").textContent);
  const s = await h.evaluate(() => t.loadSettings());
  assert.deepEqual(s.neverTranslateSites, ["example.com", "example.org"]);
  assert.equal(s.workerCount, 3);
  assert.equal("translationsMode" in s, false);
  assert.equal((await h.evaluate(() => t.engineSettings())).settings.workerCount, 3);
  await opt.screenshot({ path: path.join(SHOTS, "options.png"), fullPage: true });
  await h.evaluate(() => t.saveSettings({ workerCount: "auto", neverTranslateSites: [] }));
  await opt.close();
});

test("options: the built-in translation toggle holds Chrome's offer off and restores it", async () => {
  const builtin = () => h.evaluate(() => chrome.privacy.services.translationServiceEnabled.get({}));
  assert.deepEqual(await builtin(), { levelOfControl: "controllable_by_this_extension", value: true });
  const opt = await ctx.newPage();
  await opt.goto(`chrome-extension://${extId}/src/ui/options.html`);
  await opt.waitForSelector("#builtin-translate:not([disabled])");
  assert.equal(await opt.isChecked("#builtin-translate"), false);

  await opt.check("#builtin-translate");
  await opt.waitForFunction(async () => (await chrome.privacy.services.translationServiceEnabled.get({})).value === false);
  assert.deepEqual(await builtin(), { levelOfControl: "controlled_by_this_extension", value: false });

  // The state comes from the browser setting, so a reload shows it checked.
  await opt.reload();
  await opt.waitForFunction(() => document.querySelector("#builtin-translate").checked);

  await opt.uncheck("#builtin-translate");
  await opt.waitForFunction(async () => (await chrome.privacy.services.translationServiceEnabled.get({})).value === true);
  assert.deepEqual(await builtin(), { levelOfControl: "controllable_by_this_extension", value: true });
  await opt.close();
});

test("always-translate: a Korean page is translated on load", async () => {
  await h.evaluate(() => t.saveSettings({ alwaysTranslateLanguages: ["ko"], targetLanguage: "en" }));
  const page = await ctx.newPage();
  await page.goto("https://b4c.test/fixtures/ko-article.html?always");
  await page.waitForFunction(() => !/[가-힣]/.test(document.querySelector("li").innerText), null, { timeout: 60000 });
  await h.evaluate(() => t.saveSettings({ alwaysTranslateLanguages: [], targetLanguage: "auto" }));
  await page.close();
});
