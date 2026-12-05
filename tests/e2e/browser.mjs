// Shared Playwright launcher: Playwright's bundled Chromium (install it with
// `npm run test:setup`), headful by default (HEADLESS=1 for headless), with
// the test build of the extension loaded. CHROME_PATH selects another
// Chromium-based browser that still accepts --load-extension.
import { chromium } from "playwright-core";
import { rm } from "node:fs/promises";
import path from "node:path";
import { build } from "../../scripts/build.mjs";

export const ROOT = path.resolve(import.meta.dirname, "../..");
export const CHROME = process.env.CHROME_PATH || undefined;
const HEADLESS = !!process.env.HEADLESS;

/**
 * Bundled Chromium through the "chromium" channel: unlike the default
 * headless shell, it loads extensions in headless mode too.
 */
const browserChoice = () => (CHROME ? { executablePath: CHROME } : { channel: "chromium" });

export async function launchWithExtension({ profile = "e2e" } = {}) {
  const extDir = await build({ testBuild: true, out: path.join(ROOT, "build/extension-test") });
  const userDataDir = path.join(ROOT, `.cache/profile-${profile}`);
  await rm(userDataDir, { recursive: true, force: true });
  const ctx = await chromium.launchPersistentContext(userDataDir, {
    ...browserChoice(),
    headless: HEADLESS,
    viewport: { width: 1280, height: 900 },
    args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`, "--no-first-run"],
  });
  let [sw] = ctx.serviceWorkers();
  if (!sw) sw = await ctx.waitForEvent("serviceworker");
  const extId = new URL(sw.url()).host;
  const harness = await ctx.newPage();
  await harness.goto(`chrome-extension://${extId}/test/harness.html`);
  await harness.waitForFunction(() => document.title === "harness-ready");
  return { ctx, extId, harness, sw };
}

import { readFile } from "node:fs/promises";

const FIXTURE_ROOTS = {
  upstream: path.join(ROOT, "upstream/firefox/toolkit/components/translations/tests/browser"),
  fixtures: path.join(ROOT, "tests/fixtures"),
};

function contentTypeFor(file) {
  if (file.endsWith(".html")) return "text/html; charset=utf-8";
  if (file.endsWith(".pdf")) return "application/pdf";
  return "application/octet-stream";
}

/** Serve test pages at https://b4c.test/{upstream,fixtures}/<file>. */
export async function serveFixtures(ctx) {
  await ctx.route("https://b4c.test/**", async route => {
    const url = new URL(route.request().url());
    const [, root, ...rest] = url.pathname.split("/");
    const base = FIXTURE_ROOTS[root];
    if (!base) {
      return route.fulfill({ status: 404, body: "not found" });
    }
    try {
      const body = await readFile(path.join(base, ...rest));
      const headers = {};
      if (url.searchParams.has("trusted-types")) {
        // Pages that enforce Trusted Types for DOM sinks.
        headers["Content-Security-Policy"] = "require-trusted-types-for 'script'; trusted-types default";
      }
      await route.fulfill({ status: 200, body, headers, contentType: contentTypeFor(rest.at(-1)) });
    } catch {
      await route.fulfill({ status: 404, body: "not found" });
    }
  });
}

import { spawn } from "node:child_process";
import { chromium as chromiumCdp } from "playwright-core";

/**
 * Launch with production permissions (no <all_urls>) over CDP, so tests can
 * click the toolbar action (Extensions.triggerAction), which grants activeTab
 * exactly as a user click does.
 */
export async function launchWithActiveTabOnly({ profile = "activetab", port = 9334 } = {}) {
  const extDir = await build({ testBuild: true, out: path.join(ROOT, "build/extension-activetab"), grantAllUrls: false });
  const userDataDir = path.join(ROOT, `.cache/profile-${profile}`);
  await rm(userDataDir, { recursive: true, force: true });
  const proc = spawn(CHROME ?? chromiumCdp.executablePath(), [
    ...(HEADLESS ? ["--headless=new"] : []),
    `--user-data-dir=${userDataDir}`, `--remote-debugging-port=${port}`, "--enable-unsafe-extension-debugging",
    `--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`, "--no-first-run", "--no-default-browser-check", "about:blank",
  ], { stdio: "ignore" });
  let browser;
  for (let i = 0; i < 50 && !browser; i++) {
    await new Promise(r => setTimeout(r, 200));
    browser = await chromiumCdp.connectOverCDP(`http://127.0.0.1:${port}`).catch(() => null);
  }
  const ctx = browser.contexts()[0];
  const isOurs = w => w.url().endsWith("src/background/sw.js");
  const sw = ctx.serviceWorkers().find(isOurs) ?? (await ctx.waitForEvent("serviceworker", { predicate: isOurs }));
  const extId = new URL(sw.url()).host;
  const harness = await ctx.newPage();
  await harness.goto(`chrome-extension://${extId}/test/harness.html`);
  await harness.waitForFunction(() => document.title === "harness-ready");
  const cdp = await browser.newBrowserCDPSession();
  async function clickAction(page) {
    const { targetInfos } = await cdp.send("Target.getTargets", { filter: [{ type: "tab" }] });
    const target = targetInfos.find(t => t.url === page.url());
    await cdp.send("Extensions.triggerAction", { id: extId, targetId: target.targetId });
  }
  async function close() {
    await browser.close().catch(() => {});
    proc.kill();
  }
  return { ctx, harness, extId, sw, clickAction, close };
}
