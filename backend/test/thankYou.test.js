// The thank-you text after a payment (Josh, 2026-12-08): coinsurance paid in
// full, the last payment of a plan, and a paid cash pay order.
// Run: npm test  (node --test, no dependency added). No Monday, Redis or
// RingCentral is called: every one is a fake below.

const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");

const { buildThankYouMessage } = require("../src/ringcentral");
const { sendThankYou } = require("../src/thankYou");
const { sendCashPayThankYou } = require("../src/cashPay/thankYou");
const plan = require("../src/paymentPlan");
const config = require("../src/paymentPlan/config");

const read = (p) => readFileSync(join(__dirname, "..", p), "utf8");
const CLOSING = "Feel free to text us with any questions!";

function fakeRedis() {
  const m = new Map();
  return {
    m,
    async get(k) { return m.has(k) ? m.get(k) : null; },
    async set(k, v, ...args) {
      if (args.includes("NX") && m.has(k)) return null;
      m.set(k, v);
      return "OK";
    },
    async del(k) { m.delete(k); },
  };
}
const PATIENT = { name: "Jane Doe", phone: "5165551234", payLinkUrl: "https://invoice.medicallymodern.com?token=fromMonday" };
const LIVE = { SMS_LIVE: "true", PAYMENT_URL: "https://invoice.medicallymodern.com" };

function secondaryDeps(over = {}) {
  const texts = [];
  return {
    texts,
    deps: {
      redis: fakeRedis(),
      getPatientPaymentData: async () => PATIENT,
      getTokenForItem: async () => null,
      enqueueSMS: async (j) => texts.push(j),
      env: LIVE,
      ...over,
    },
  };
}

// ─── wording ───
test("the text thanks them, by first name, with the amount and the receipt link alone on its line", () => {
  const t = buildThankYouMessage("Jane Doe", 42.1, "https://invoice.medicallymodern.com?token=abc");
  assert.equal(t, [
    "Hi Jane, this is Medically Modern. Thank you! We received your payment of $42.10. You can download your receipt (for FSA/HSA) below.",
    "",
    "https://invoice.medicallymodern.com?token=abc",
    "",
    CLOSING,
  ].join("\n"));
});

test("with no receipt link (cash pay) it drops the receipt part", () => {
  assert.equal(buildThankYouMessage("Jane Doe", "120", null),
    `Hi Jane, this is Medically Modern. Thank you! We received your payment of $120.00.\n\n${CLOSING}`);
});

test("a blank amount never texts $NaN", () => {
  assert.match(buildThankYouMessage("Jane", "", null), /We received your payment\./);
  assert.doesNotMatch(buildThankYouMessage("Jane", undefined, null), /NaN/);
});

test("the text stays plain GSM-7", () => {
  assert.ok(/^[\x0A\x20-\x7E]*$/.test(buildThankYouMessage("Jane Doe", 5, "https://x.test?token=a")));
});

// ─── coinsurance / plan (Secondary Claims) ───
test("it queues the thank-you with the patient's own token as the receipt link", async () => {
  const { texts, deps } = secondaryDeps();
  const r = await sendThankYou({ itemId: "123", amount: 42.1, paymentToken: "tok1" }, deps);
  assert.equal(r.sent, true);
  assert.equal(texts.length, 1);
  assert.equal(texts[0].textType, "thankyou");
  assert.equal(texts[0].phone, PATIENT.phone);
  assert.match(texts[0].message, /\$42\.10/);
  assert.ok(texts[0].message.split("\n").includes("https://invoice.medicallymodern.com?token=tok1"));
});

test("with no token in Redis it falls back to the row's Pay Link URL", async () => {
  const { texts, deps } = secondaryDeps();
  await sendThankYou({ itemId: "123", amount: 10 }, deps);
  assert.ok(texts[0].message.split("\n").includes(PATIENT.payLinkUrl));
});

test("⚠️ once per row: a second call (Stripe retry, a plan's second 'complete' event) sends nothing", async () => {
  const { texts, deps } = secondaryDeps();
  await sendThankYou({ itemId: "123", amount: 10 }, deps);
  const r = await sendThankYou({ itemId: "123", amount: 10 }, deps);
  assert.equal(r.reason, "already thanked");
  assert.equal(texts.length, 1);
});

test("SMS_LIVE off: only [TEST] rows are texted, as every other text", async () => {
  const off = secondaryDeps({ env: { SMS_LIVE: "" } });
  assert.equal((await sendThankYou({ itemId: "1", amount: 1 }, off.deps)).reason, "SMS_LIVE is off");
  const test_ = secondaryDeps({ env: { SMS_LIVE: "" }, getPatientPaymentData: async () => ({ ...PATIENT, name: "[TEST] Jane" }) });
  assert.equal((await sendThankYou({ itemId: "1", amount: 1 }, test_.deps)).sent, true);
});

test("no phone: nothing sent, and the row is not marked thanked", async () => {
  const { deps } = secondaryDeps({ getPatientPaymentData: async () => ({ ...PATIENT, phone: "" }) });
  assert.equal((await sendThankYou({ itemId: "9", amount: 1 }, deps)).reason, "no phone");
  assert.equal(deps.redis.m.size, 0);
});

test("⚠️ it never rejects: a Monday or queue failure is swallowed (the payment is already recorded)", async () => {
  const a = secondaryDeps({ getPatientPaymentData: async () => { throw new Error("monday down"); } });
  assert.equal((await sendThankYou({ itemId: "1", amount: 1 }, a.deps)).sent, false);
  const b = secondaryDeps({ enqueueSMS: async () => { throw new Error("redis down"); } });
  assert.equal((await sendThankYou({ itemId: "2", amount: 1 }, b.deps)).sent, false);
});

test("the SMS queue does not stamp Pay Link Sent Date for a thank-you", () => {
  const src = read("src/smsQueue.js");
  const at = src.indexOf("COLUMNS.PAY_LINK_SENT_DATE");
  assert.match(src.slice(Math.max(0, at - 400), at), /if \(job\.textType !== "thankyou"\)/);
});

test("/webhook/stripe thanks the patient only AFTER the payment is recorded", () => {
  const src = read("src/index.js");
  const recorded = src.indexOf("await recordPaymentInMonday(itemId");
  const thanked = src.indexOf("sendThankYou({ itemId, amount: amountPaid");
  assert.ok(recorded > -1 && thanked > recorded);
  const cash = src.indexOf("await cashPay.handleStripeSession(session)");
  const cashThanked = src.indexOf("sendCashPayThankYou(session");
  assert.ok(cash > -1 && cashThanked > cash);
});

test("/api/me never sends the pay link URL to the browser", () => {
  assert.match(read("src/index.js"), /const \{ itemId, payLinkUrl, \.\.\.safeData \} = data;/);
});

// ─── payment plan: only the LAST payment thanks ───
async function withPlan() {
  const redis = fakeRedis();
  await redis.set(config.REDIS_KEYS.planByStripeId("pp_1"), "123");
  await redis.set(config.REDIS_KEYS.plan("123"), JSON.stringify({ invoiceId: "in_1", url: "https://invoice.stripe.com/i/test" }));
  return redis;
}
const monday = () => ({
  COLUMNS: { PATIENT_PAID_AMOUNT: "a", PATIENT_PAID_DATE: "d", STRIPE_CHARGE_ID: "c", SECONDARY_STATUS: "s" },
  async writeText() {}, async writeNumber() {}, async writeDate() {}, async writeStatusLabel() {},
});
const ev = (installments) => ({ id: "evt", type: "payment_plan.installment_paid", data: { object: { id: "pp_1", installments } } });

test("a plan's first payment does not thank; the last one does, with the whole amount", async () => {
  const calls = [];
  const deps = async () => ({ redis: await withPlan(), monday: monday(), enqueueSMS: async () => {}, thankYou: async (a) => calls.push(a), env: { PLAN_STATUS_COLUMN: "ps" } });
  await plan.recordPlanEvent(ev([
    { due_date: 1, amount_due: 5000, amount_paid: 5000, status: "paid" },
    { due_date: 2, amount_due: 5000, amount_paid: 0, status: "open" },
  ]), await deps());
  assert.equal(calls.length, 0);
  await plan.recordPlanEvent(ev([
    { due_date: 1, amount_due: 5000, amount_paid: 5000, status: "paid" },
    { due_date: 2, amount_due: 5000, amount_paid: 5000, status: "paid" },
  ]), await deps());
  assert.deepEqual(calls, [{ itemId: "123", amount: "100.00" }]);
});

// ─── cash pay ───
const ORDER = { itemId: "77", name: "Jane Doe", phone: "5165551234" };
const cashSession = { id: "cs_1", amount_total: 12000, metadata: { service: "cash-pay", itemId: "77" } };

test("a paid cash pay order is thanked with the amount Stripe took, and no receipt link", async () => {
  const sent = [];
  const r = await sendCashPayThankYou(cashSession, { redis: fakeRedis(), getOrder: async () => ORDER, send: async (to, body) => sent.push([to, body]), env: LIVE });
  assert.equal(r.sent, true);
  assert.equal(sent[0][0], ORDER.phone);
  assert.equal(sent[0][1], `Hi Jane, this is Medically Modern. Thank you! We received your payment of $120.00.\n\n${CLOSING}`);
});

test("⚠️ cash pay: once per order, and a coinsurance session is never touched", async () => {
  const sent = [];
  const deps = { redis: fakeRedis(), getOrder: async () => ORDER, send: async (...a) => sent.push(a), env: LIVE };
  await sendCashPayThankYou(cashSession, deps);
  await sendCashPayThankYou(cashSession, deps);
  assert.equal(sent.length, 1);
  const other = await sendCashPayThankYou({ metadata: { service: "pay-secondary", itemId: "77" } }, deps);
  assert.equal(other.sent, false);
});

test("⚠️ cash pay: a RingCentral failure never rejects", async () => {
  const r = await sendCashPayThankYou(cashSession, { redis: fakeRedis(), getOrder: async () => ORDER, send: async () => { throw new Error("rc 401"); }, env: LIVE });
  assert.equal(r.sent, false);
});

test("cash pay's thank-you never reaches the Secondary Claims board", () => {
  const src = read("src/cashPay/thankYou.js").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  assert.equal(/SECONDARY_BOARD_ID|require\("\.\.\/monday"\)|require\("\.\.\/smsQueue"\)/.test(src), false);
});
