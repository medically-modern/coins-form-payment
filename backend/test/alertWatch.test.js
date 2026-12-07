// Run: npm test  (node --test, no dependency added)
//
// backend/src/alertWatch.js (§5.134 step 4): crash alerts that keep Node's exit 1, the dedupe, the
// retried-failure ladder for Stripe webhooks, the missing-settings check, and safeError's scrubbing.
// Then that each work-losing catch in the code calls an alert with its kind.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { EventEmitter } = require("node:events");

const { safeError, onceEvery, retriedFailures, missingSettings, REQUIRED_SETTINGS, installCrashAlerts, alertNow } = require("../src/alertWatch");

test("a crash alerts once, then exits 1 as Node would", async () => {
  const sent = [];
  const exits = [];
  const proc = new EventEmitter();
  installCrashAlerts({ send: async (a) => { sent.push(a); }, exit: (c) => exits.push(c), proc, timeoutMs: 50 });
  proc.emit("unhandledRejection", new Error("Cannot read x of undefined"));
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(exits, [1]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, "process-crashed");
  assert.equal(sent[0].level, "error");
  assert.match(sent[0].detail, /Cannot read x/);
  proc.emit("uncaughtException", new Error("second"));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(sent.length, 1, "one alert per crash");
});

test("a crash still exits 1 when the push hangs or throws", async () => {
  const exits = [];
  const proc = new EventEmitter();
  installCrashAlerts({ send: () => new Promise(() => {}), exit: (c) => exits.push(c), proc, timeoutMs: 20 });
  proc.emit("uncaughtException", new Error("boom"));
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(exits, [1]);
  const exits2 = [];
  const proc2 = new EventEmitter();
  installCrashAlerts({ send: () => { throw new Error("ntfy down"); }, exit: (c) => exits2.push(c), proc: proc2, timeoutMs: 20 });
  proc2.emit("uncaughtException", new Error("boom"));
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(exits2, [1]);
});

test("onceEvery: one per key per window", () => {
  let t = 0;
  const once = onceEvery(1000, () => t);
  assert.equal(once("a"), true);
  assert.equal(once("a"), false);
  assert.equal(once("b"), true);
  t = 1000;
  assert.equal(once("a"), true);
});

test("retriedFailures: warn first, error once when it keeps failing, recovery only after an alert", () => {
  let t = 0;
  const r = retriedFailures({ errorAfter: 3, errorAfterMs: 60_000, now: () => t });
  assert.equal(r.succeeded("pi_1"), false, "a payment that never failed has no recovery alert");
  assert.equal(r.failed("pi_1"), "warn");
  assert.equal(r.failed("pi_1"), null);
  assert.equal(r.failed("pi_1"), "error");
  assert.equal(r.failed("pi_1"), null);
  assert.equal(r.fails("pi_1"), 4);
  assert.equal(r.succeeded("pi_1"), true);
  assert.equal(r.succeeded("pi_1"), false);
  assert.equal(r.failed("pi_2"), "warn");
  t = 60_000;
  assert.equal(r.failed("pi_2"), "error", "an hour of failing is an error too");
});

test("missingSettings names only the unset required variables", () => {
  const all = Object.fromEntries(REQUIRED_SETTINGS.map((k) => [k, "x"]));
  assert.deepEqual(missingSettings(all), []);
  assert.deepEqual(missingSettings({ ...all, MONDAY_TOKEN: " ", RC_JWT: undefined }), ["MONDAY_TOKEN", "RC_JWT"]);
});

test("safeError blanks emails and formatted phones, keeps item ids, cuts to 200", () => {
  const s = safeError(new Error("bad jane.doe@example.com (516) 555-1234 +15165551234 516-555-1234 item 18413019028"));
  assert.ok(!/example\.com|555/.test(s), s);
  assert.match(s, /18413019028/);
  assert.equal(safeError("x".repeat(500)).length, 200);
  assert.equal(safeError(undefined), "unknown error");
});

test("alertNow never throws, even when the sender throws or rejects", async () => {
  alertNow({ kind: "x" }, () => { throw new Error("sync"); });
  alertNow({ kind: "x" }, async () => { throw new Error("async"); });
  await new Promise((r) => setImmediate(r));
});

test("each work-losing catch calls an alert with its kind", () => {
  const src = (f) => fs.readFileSync(path.join(__dirname, "../src", f), "utf8");
  const expect = {
    "index.js": ["stripe-signature-failed", "cash-payment-not-recorded", "payment-not-recorded", "payment-recorded-after-retry",
      "pay-link-not-made", "payment-text-not-sent", "checkout-failed", "patient-message-not-saved", "started-without-settings"],
    "smsQueue.js": ["monday-write-failed", "payment-text-not-sent"],
    "cashPay/index.js": ["monday-write-failed", "cash-pay-link-not-made", "cash-pay-text-not-sent"],
    "paymentPlan/index.js": ["monday-write-failed", "stripe-signature-failed", "plan-payment-not-recorded", "payment-recorded-after-retry", "payment-plan-not-created"],
  };
  for (const [file, kinds] of Object.entries(expect)) {
    const s = src(file);
    for (const k of kinds) assert.ok(s.includes(`"${k}"`), `${file} sends ${k}`);
  }
  assert.match(src("index.js"), /installCrashAlerts\(\);/);
});
