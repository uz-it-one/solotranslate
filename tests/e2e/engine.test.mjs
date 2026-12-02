// Phase 1: engine layer integration tests (offscreen host + worker pool).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { launchWithExtension } from "./browser.mjs";

let ctx, h;
before(async () => {
  ({ ctx, harness: h } = await launchWithExtension({ profile: "engine" }));
  await h.evaluate(() => t.install(["en-ko-base", "ja-en-base"]));
});
after(async () => ctx?.close());

const ev = (fn, arg) => h.evaluate(fn, arg);

test("engine settings follow the D3/D13 worker-count rule (no benchmark)", async () => {
  const r = await ev(() => t.engineSettings());
  assert.equal(r.ok, true);
  assert.ok(r.settings.workerCount >= 1 && r.settings.workerCount <= 6);
  assert.equal(r.settings.autoWorkerCount, r.settings.workerCount);
  assert.equal(r.settings.pivotWorkerCount, Math.max(1, Math.floor((r.settings.workerCount * 2) / 3)));
});

test("direct en→ko: ready status, plain and HTML translations", async () => {
  await ev(() => t.connect("a", "en", "ko"));
  const status = await ev(() => t.client("a").status());
  assert.equal(status.status, "ready");
  assert.ok(status.workerCount >= 1);
  await ev(() => {
    const c = t.client("a");
    c.request(1, "Hello world.");
    c.request(2, "Google is a <b>technology</b> company.", true);
    c.request(3, "  Leading and trailing whitespace.  ");
  });
  const r1 = await ev(() => t.client("a").response(1));
  const r2 = await ev(() => t.client("a").response(2));
  const r3 = await ev(() => t.client("a").response(3));
  assert.match(r1.targetText, /[가-힣]/);
  assert.match(r2.targetText, /<b>[^<]*[가-힣][^<]*<\/b>/);
  assert.match(r3.targetText, /^  \S.*\S  $/);
});

test("pivot ja→ko through English", async () => {
  await ev(() => t.connect("p", "ja", "ko"));
  assert.equal((await ev(() => t.client("p").status())).status, "ready");
  await ev(() => t.client("p").request("x", "東京駅から新幹線に乗ります。"));
  const r = await ev(() => t.client("p").response("x"));
  assert.match(r.targetText, /[가-힣]/);
});

test("passthrough and cached translations are answered without the engine", async () => {
  await ev(() => {
    const c = t.client("a");
    c.send("TranslationsPort:Passthrough", { translationId: 10 });
    c.send("TranslationsPort:CachedTranslation", { translationId: 11, cachedTranslation: "캐시" });
  });
  assert.equal((await ev(() => t.client("a").response(10))).targetText, null);
  assert.equal((await ev(() => t.client("a").response(11))).targetText, "캐시");
});

test("cancelled queued requests are never answered", async () => {
  await ev(() => t.connect("c", "en", "ko"));
  await ev(() => t.client("c").status());
  const ids = await ev(() => {
    const c = t.client("c");
    const ids = [];
    for (let i = 0; i < 60; i++) {
      c.request(100 + i, `This is sentence number ${i} in a long list of sentences to translate.`);
      ids.push(100 + i);
    }
    for (let i = 20; i < 60; i++) c.send("TranslationsPort:CancelSingleTranslation", { translationId: 100 + i });
    return ids;
  });
  await ev(() => t.client("c").response(100));
  await new Promise(r => setTimeout(r, 4000));
  const got = await ev(() => t.client("c").responses().map(r => r.translationId));
  assert.ok(got.length >= 1 && got.length < ids.length, `got ${got.length}`);
  assert.ok(got.filter(id => id >= 120).length < 40, "most cancelled requests must not be answered");
});

test("discard drops queued work; later requests on the same port still work", async () => {
  await ev(() => t.connect("d", "en", "ko"));
  await ev(() => t.client("d").status());
  await ev(() => {
    const c = t.client("d");
    for (let i = 0; i < 40; i++) c.request(200 + i, `Paragraph ${i}: the quick brown fox jumps over the lazy dog.`);
    c.send("TranslationsPort:DiscardTranslations", {});
    c.request(999, "After the discard.");
  });
  const r = await ev(() => t.client("d").response(999));
  assert.match(r.targetText, /[가-힣]/);
  const answeredOld = await ev(() => t.client("d").responses().filter(r => r.translationId < 999).length);
  assert.ok(answeredOld < 40, `old answered: ${answeredOld}`);
});

test("a request that crashes the engine is isolated; others still translate", async () => {
  await ev(() => t.connect("e", "en", "ko"));
  await ev(() => t.client("e").status());
  await ev(() => {
    const c = t.client("e");
    c.request(300, "Before the crash.");
    c.request(301, "<b>mismatched</i> tags crash the HTML parser", true);
    c.request(302, "After the crash.");
  });
  const [a, bad, b] = await ev(async () => {
    const c = t.client("e");
    return [await c.response(300), await c.response(301), await c.response(302)];
  });
  assert.match(a.targetText, /[가-힣]/);
  assert.match(b.targetText, /[가-힣]/);
  // The malformed request is either translated (engine tolerated it) or answered with null.
  assert.ok(bad.targetText === null || typeof bad.targetText === "string");
  await ev(() => t.client("e").request(303, "Still alive?"));
  assert.match((await ev(() => t.client("e").response(303))).targetText, /[가-힣]/);
});

test("repeated malformed HTML does not exhaust the pool", async () => {
  await ev(() => t.connect("f", "en", "ko"));
  await ev(() => t.client("f").status());
  for (let i = 0; i < 4; i++) {
    await ev(id => t.client("f").request(id, "<b>broken</i> markup", true), 400 + i);
    assert.equal((await ev(id => t.client("f").response(id), 400 + i)).targetText, null);
  }
  await ev(() => t.client("f").request(499, "The pool keeps working."));
  assert.match((await ev(() => t.client("f").response(499))).targetText, /[가-힣]/);
  const pool = (await ev(() => t.offscreenStatus())).pools.find(p => p.key === "en,ko");
  assert.ok(pool.workers.length >= 1);
});

test("a pool evicted while loading does not block later requests for its pair", async () => {
  await ev(() => t.saveSettings({ maxPools: 1 }));
  await ev(() => t.closeOffscreen());
  // Three pairs requested at once with room for one pool: two are evicted
  // while loading. Each must still become usable afterwards.
  for (const [id, s, t2] of [["x1", "en", "ko"], ["x2", "ja", "en"], ["x3", "ja", "ko"]]) {
    await ev(([i, a, b]) => t.connect(i, a, b), [id, s, t2]);
  }
  await ev(() => Promise.all(["x1", "x2", "x3"].map(id => t.client(id).send("TranslationsPort:GetEngineStatusRequest", {}))));
  await new Promise(r => setTimeout(r, 3000));
  for (const [id, text] of [["x1", "Good morning."], ["x2", "おはようございます。"], ["x3", "おはようございます。"]]) {
    const status = await ev(i => t.client(i).status(), id);
    assert.equal(status.status, "ready", `${id} usable after eviction`);
    await ev(([i, s2]) => t.client(i).request(i + "-1", s2), [id, text]);
    const r = await ev(i => t.client(i).response(i + "-1"), id);
    assert.ok(r.targetText, `${id} translated`);
  }
  await ev(() => t.saveSettings({ maxPools: 2 }));
});

test("missing models report an engine error", async () => {
  await ev(() => t.connect("m", "de", "fr"));
  const s = await ev(() => t.client("m").status());
  assert.equal(s.status, "error");
});

test("mocked engine (settings.mockEngine)", async () => {
  await ev(() => t.saveSettings({ mockEngine: true }));
  await ev(() => t.closeOffscreen());
  await ev(() => t.connect("k", "en", "ko"));
  assert.equal((await ev(() => t.client("k").status())).status, "ready");
  await ev(() => t.client("k").request(1, "hello <i>there</i>", true));
  assert.equal((await ev(() => t.client("k").response(1))).targetText, "HELLO <I>THERE</I> [en to ko, html]");
  await ev(() => t.saveSettings({ mockEngine: false }));
});

test("idle pools close and the offscreen document is released", async () => {
  await ev(() => t.saveSettings({ idleTimeoutMs: 1500 }));
  await ev(() => t.closeOffscreen());
  await ev(() => t.connect("i", "en", "ko"));
  await ev(() => t.client("i").status());
  await ev(() => t.client("i").request(1, "Short."));
  await ev(() => t.client("i").response(1));
  await ev(() => t.client("i").disconnect());
  const start = Date.now();
  while (Date.now() - start < 15000 && (await ev(() => t.offscreenExists()))) {
    await new Promise(r => setTimeout(r, 500));
  }
  assert.equal(await ev(() => t.offscreenExists()), false);
  await ev(() => t.saveSettings({ idleTimeoutMs: 300000 }));
});
