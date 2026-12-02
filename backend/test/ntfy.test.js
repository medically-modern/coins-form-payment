// Run: npm test  (node --test, no dependency added)
//
// backend/src/ntfy.js: every push goes out in the one alert format (§5.134 step 2):
// lvl- / svc- / kind- tags, priority from the level, the runbook link.

const test = require("node:test");
const assert = require("node:assert/strict");

const { notify, levelFor, tagsWithLevel } = require("../src/ntfy");

test("level follows priority unless given", () => {
  assert.equal(levelFor("high"), "warn");
  assert.equal(levelFor("5"), "error");
  assert.equal(levelFor("default"), "info");
  assert.equal(levelFor("high", "error"), "error");
  assert.equal(tagsWithLevel("rotating_light", "high", "error"), "rotating_light,lvl-error");
  assert.equal(tagsWithLevel("", "default"), "lvl-info");
});

test("notify sends the one alert format (§5.134 step 2): kind, level, priority from the level, runbook", async () => {
  const saved = { url: process.env.NTFY_URL, topic: process.env.NTFY_TOPIC, fetch: globalThis.fetch, svc: process.env.RAILWAY_SERVICE_NAME };
  const calls = [];
  process.env.NTFY_URL = "https://ntfy.invalid";
  process.env.NTFY_TOPIC = "t";
  delete process.env.RAILWAY_SERVICE_NAME;
  globalThis.fetch = async (url, opts) => { calls.push({ url, opts }); return { ok: true, status: 200 }; };
  try {
    await notify({ kind: "redis-unreachable", title: "x", body: "b", priority: "high", tags: "rotating_light", level: "error", impact: "i", check: "c" });
    await notify({ kind: "redis-recovered", title: "y", body: "b", priority: "default", tags: "white_check_mark", level: "info" });
    assert.equal(calls[0].url, "https://ntfy.invalid/t");
    const rb = "https://github.com/medically-modern/coins-form-payment/blob/main/docs/alerts.md#redis-unreachable";
    assert.deepEqual(calls[0].opts.headers, {
      Title: "coins-form-payment: x", Priority: "5",
      Tags: "lvl-error,svc-coins-form-payment,kind-redis-unreachable,rotating_light", Click: rb,
    });
    assert.equal(calls[0].opts.body, `Impact: i\nCheck: c\nb\nRunbook: ${rb}`);
    assert.equal(calls[1].opts.headers.Tags, "lvl-info,svc-coins-form-payment,kind-redis-recovered,white_check_mark");
    assert.equal(calls[1].opts.headers.Priority, "2");
    globalThis.fetch = async () => ({ ok: false, status: 502 });
    await assert.rejects(notify({ kind: "redis-recovered", title: "z" }), /ntfy HTTP 502/);
  } finally {
    globalThis.fetch = saved.fetch;
    if (saved.url === undefined) delete process.env.NTFY_URL; else process.env.NTFY_URL = saved.url;
    if (saved.topic === undefined) delete process.env.NTFY_TOPIC; else process.env.NTFY_TOPIC = saved.topic;
    if (saved.svc !== undefined) process.env.RAILWAY_SERVICE_NAME = saved.svc;
  }
});
