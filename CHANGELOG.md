# Changelog

## 0.1.0 — Initial version

The extension is named **solotranslate**; the repository keeps the name `bergamot4chrome`.

### Translation
- On-device page translation with the Bergamot/Marian WebAssembly engine, ported from Firefox Translations (MPL-2.0). Page text stays on the device.
- Whole-page translation, starting with the visible content (Firefox's content-eager mode).
- Any language pair: pairs without a direct model are translated through English.
- A translated tab keeps translating as the user moves between pages of the same site (same origin). This ends on another site, on "Show original", or when the tab closes.
- The engine runs in an offscreen document with a worker pool per language pair. The worker count is Auto (from cores and installed memory, up to 6) or a fixed value from 1 to 8 on the options page.
- A sentence cache is kept per origin.

### Language packs
- The list comes from Mozilla Remote Settings (`translations-models-v2`), with the same selection rules as Firefox. A bundled snapshot is the offline fallback.
- Files are downloaded from Mozilla's public model storage, checked against the record (size and SHA-256), and stored in the origin private file system.
- Language packs can be installed, updated and deleted on the options page.

### User interface
- Popup with source and target language, progress and "Show original".
- Page context menu, the `Alt+Shift+T` shortcut, and a toolbar badge.
- Options page: language packs, target language, always-translate languages and sites, never-translate sites, engine prewarm, and worker count.
- Options toggle that turns off Chrome's built-in offer to translate pages (`chrome.privacy.services.translationServiceEnabled`). It uses the optional `privacy` permission, requested when the toggle is first turned on. Turning it off, or uninstalling the extension, restores the browser setting.
- UI languages: Korean, English and Japanese.

### Security and privacy
- `activeTab` access by default. All-sites access is optional and requested only for automatic translation.
- Privileged messages are accepted only from the extension's own pages. Content scripts can only request the engine and report page events.
- Remote language pack records are validated before download: id, hash, size limit and an https URL.
- Translated HTML is sanitized before it is inserted into the page.
- Release builds strip all `// DEBUG-BEGIN … // DEBUG-END` blocks. `npm run package` checks for leftover debug code and the Web Store policies.

### Development
- Ported Firefox files are regenerated from `upstream/firefox/` with `scripts/port-upstream.mjs`. `npm run check:port` reports drift.
- Tests cover functionality, the translation pipeline and security: unit tests (Node) and browser tests (Playwright).
- Browser tests run on Playwright's bundled Chromium. `npm run test:setup` installs it, headful by default, and `HEADLESS=1` runs headless. `CHROME_PATH` selects another Chromium-based browser.
- Build and test scripts use Node.js APIs only: copy-on-write file copies, and the built-in zstd for test language packs.
