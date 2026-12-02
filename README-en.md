# Bergamot for Chrome

[한국어](README.md) | **English** | [日本語](README-ja.md)

## Introduction

Bergamot for Chrome brings Firefox's on-device translation to Chrome. The Bergamot+Marian translation engine translates directly on your computer, so web pages are never sent anywhere.

- Translates entire web pages.
- Download only the languages you need. It uses Marian translation models.
- Use the toolbar button, the page's context menu or the `Alt+Shift+T` shortcut.
- Pages in chosen languages or on chosen sites can be translated automatically as they open.
- In the settings, you can turn off the browser's built-in translation offer and translate with this extension instead.
- The UI is available in Korean, English and Japanese.

## Chrome Web Store

[![Install from the Chrome Web Store](https://img.shields.io/badge/Chrome%20Web%20Store-Install-4285F4?style=for-the-badge&logo=googlechrome&logoColor=white)](https://chromewebstore.google.com/detail/EXTENSION_ID) <!-- TODO: replace EXTENSION_ID with the real ID once published -->

## Build guide

### Requirements

- Node.js 24 or later, npm
- Browser for tests: Playwright's bundled Chromium (install it with `npm run test:setup`)

### Build and install

```sh
npm install
npm run build            # release build -> build/extension
npm run package          # release package -> dist/bergamot4chrome-<version>.zip (with Web Store policy checks)
```

1. Open `chrome://extensions` in Chrome and turn on **Developer mode**.
2. Click **Load unpacked** and choose the `build/extension` folder.
3. On the extension's settings page, download the language packs you need.
4. On a page you want to translate, click the toolbar button.

Release builds are made with the debug code (`// DEBUG-BEGIN` … `// DEBUG-END` blocks) cut out. `npm run package` raises an error if any debug code or test page is left.

### Updating from Firefox

Code taken from Firefox is maintained as the original sources in `upstream/firefox/` plus changes marked with `CHROME-PORT:` comments.

```sh
FIREFOX_SHA=<new sha> scripts/fetch-firefox-sources.sh   # refresh the originals in upstream/
node scripts/port-upstream.mjs                            # re-apply the CHROME-PORT changes
scripts/vendor-engine-prebuilt.sh                         # matching engine wasm and glue code
NODE_USE_ENV_PROXY=1 node scripts/snapshot-registry.mjs   # bundled language pack list snapshots
NODE_USE_ENV_PROXY=1 node scripts/resolve-model-locations.mjs
```

### Project layout

| Path | Contents |
|---|---|
| `extension/` | The extension (manifest, sources, translation engine) |
| `extension/vendor/bergamot/` | Bergamot WASM and emscripten glue code, pinned as a pair (see `BUILD_INFO.json`) |
| `upstream/firefox/` | The Firefox sources the port is based on |
| `scripts/` | Scripts to fetch sources, prepare the engine, build and package |
| `tests/` | Unit tests and browser (e2e) tests |

### Developer documents

- [CHANGELOG.md](CHANGELOG.md): changes by version

## Debug guide

### Test build

```sh
npm run build -- --test  # test build -> build/extension-test
```

A test build is the release build plus:

- debug code: the log-level switch, the mocked engine, and an engine-state hook for DevTools
- a test page (`test/harness.html`) and the local language packs from `models-cache/`
- access to all sites (for automated tests)

Load `build/extension-test` as an unpacked extension to use the tools below.

### Test page console

Open `chrome-extension://<extension ID>/test/harness.html` and use the `t` object in the DevTools console.

```js
await t.install(["en-ko-base"]);                                        // install a language pack from models-cache right away
await t.translateTab("example.com", "en", "ko", { logLevel: "Debug" }); // translate the tab whose URL contains the text, with a log level
await t.tabStatus("example.com");                                       // translation progress of the tab
await t.engineSettings();                                               // engine settings (worker count and more)
await t.offscreenStatus();                                              // engine pools and downloads
await t.saveSettings({ mockEngine: true });                             // mocked engine: uppercases text to check the pipeline alone
```

- Log levels: `All`, `Trace`, `Debug`, `Info`, `Log`, `Warn`, `Error`, `Off`.
- Logs appear in the translated page's DevTools console with the `Translations:` prefix.

### Inspecting each part of the extension

Open each part's DevTools from the extension's card in `chrome://extensions`.

| Part | Where | What to look at |
|---|---|---|
| Service worker | the **service worker** link | message handling, language pack list, tab sessions |
| Translation engine (offscreen document) | **Inspect views: offscreen.html** (shown while translating) | `b4cEngineHost.snapshot()` in the console for the engine pools |
| Page translation layer | the translated page's DevTools | console logs, translated nodes |

### Automated tests

```sh
npm run test:setup                                      # install Playwright's bundled Chromium (once)
npm run fetch-test-models -- en-ko ko-en en-ja ja-en   # download test language packs into models-cache/
npm test                                                # unit tests + port check + browser tests
```

- Browser tests run Playwright's bundled Chromium (Chrome for Testing). Playwright installs the build for your operating system.
- To test with another Chromium-based browser, set `CHROME_PATH` to its executable.
- Add `HEADLESS=1` for a headless run.
- The tests cover features, the translation pipeline and security checks.

## License

[MPL-2.0](LICENSE)

- Files taken from Firefox keep their MPL-2.0 headers and their origin (`Ported from mozilla-firefox/firefox@<sha>:<path>`).
- Licenses of the components used with the translation engine are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
- The language packs are translation models distributed under MPL-2.0 by Mozilla's [mozilla/translations](https://github.com/mozilla/translations) project.
- This extension is an independent project built on Mozilla's open source code and models.
