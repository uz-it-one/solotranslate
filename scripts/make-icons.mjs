// Render extension/icons/icon.svg to the PNG sizes the manifest needs.
import { chromium } from "playwright-core";
import { readFile } from "node:fs/promises";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const svg = await readFile(path.join(ROOT, "extension/icons/icon.svg"), "utf8");
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || "/Applications/Chromium.app/Contents/MacOS/Chromium" });
const page = await browser.newPage();
for (const size of [16, 32, 48, 128]) {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(`<html><body style="margin:0;background:transparent">${svg.replace("<svg ", `<svg width="${size}" height="${size}" `)}</body></html>`);
  await page.screenshot({ path: path.join(ROOT, `extension/icons/icon-${size}.png`), omitBackground: true });
}
await browser.close();
console.log("icons written");
