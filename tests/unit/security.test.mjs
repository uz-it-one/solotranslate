import { test } from "node:test";
import assert from "node:assert/strict";
import { isSafeModelRecord, MAX_MODEL_FILE_BYTES } from "../../extension/src/shared/registry.js";
import { isUnsafeUrl } from "../../extension/src/content/dom-polyfills.js";
import { opfsPathFor } from "../../extension/src/shared/model-store.js";
import { isExtensionPageSender, CONTENT_SCRIPT_MESSAGES, MSG } from "../../extension/src/shared/messages.js";

const record = {
  id: "131492f6-af64-425f-8b4c-ae4a3f68e394",
  decompressedHash: "992bd4fe0c88dc5693515c5e872459c32bc43329db775d3d3349d480449354ec",
  decompressedSize: 2623776,
  download: { url: "https://storage.googleapis.com/x/lex.bin.gz", compression: "gzip" },
};

test("remote model records are shape-checked before download", () => {
  assert.equal(isSafeModelRecord(record), true);
  assert.equal(isSafeModelRecord({ ...record, id: "../../evil" }), false, "path in id");
  assert.equal(isSafeModelRecord({ ...record, id: "" }), false);
  assert.equal(isSafeModelRecord({ ...record, decompressedHash: "abc" }), false);
  assert.equal(isSafeModelRecord({ ...record, decompressedSize: MAX_MODEL_FILE_BYTES + 1 }), false, "huge buffer");
  assert.equal(isSafeModelRecord({ ...record, decompressedSize: "12" }), false);
  assert.equal(isSafeModelRecord({ ...record, download: { url: "http://example.com/x" } }), false, "plain http");
  assert.equal(isSafeModelRecord(null), false);
  assert.throws(() => opfsPathFor("../x"));
  assert.equal(opfsPathFor(record.id), `models/${record.id}.bin`);
});

test("sanitizer: script URLs are detected even with hidden whitespace", () => {
  assert.equal(isUnsafeUrl("javascript:alert(1)"), true);
  assert.equal(isUnsafeUrl("  JavaScript:alert(1)"), true);
  assert.equal(isUnsafeUrl("java\nscript:alert(1)"), true);
  assert.equal(isUnsafeUrl("java\tscript:alert(1)"), true);
  assert.equal(isUnsafeUrl("\u0001javascript:alert(1)"), true);
  assert.equal(isUnsafeUrl("data:text/html,<script>"), true);
  assert.equal(isUnsafeUrl("https://example.com/javascript:"), false);
  assert.equal(isUnsafeUrl("/wiki/Page"), false);
});

test("only the extension's own pages may send privileged messages", () => {
  globalThis.chrome = { runtime: { id: "abc", getURL: p => `chrome-extension://abc/${p}` } };
  try {
    assert.equal(isExtensionPageSender({ id: "abc", url: "chrome-extension://abc/src/ui/popup.html" }), true);
    assert.equal(isExtensionPageSender({ id: "abc", url: "https://example.com/", tab: { id: 1 } }), false, "content script");
    assert.equal(isExtensionPageSender({ id: "other", url: "chrome-extension://other/x.html" }), false);
    assert.equal(isExtensionPageSender({ id: "abc" }), false);
    assert.deepEqual([...CONTENT_SCRIPT_MESSAGES].sort(), [MSG.ENSURE_ENGINE_HOST, MSG.PAGE_EVENT].sort());
  } finally {
    delete globalThis.chrome;
  }
});
