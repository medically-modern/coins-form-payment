// Payment plans for a secondary-claims balance (Josh, 2026-11-30): the pure
// rules, the create flow against fakes, and the Stripe event recording.
// No Stripe, monday or Redis is called — every one is a fake below.

const test = require("node:test");
const assert = require("node:assert/strict");

const rules = require("../src/paymentPlan/rules");
const config = require("../src/paymentPlan/config");
const plan = require("../src/paymentPlan");

// ─── fakes ───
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
function fakeMonday({ patient, payments = "3", email = "jane@example.com" } = {}) {
  const writes = [];
  return {
    writes,
    SECONDARY_BOARD_ID: "18413019028",
    COLUMNS: { PATIENT_PAID_AMOUNT: "paid_amt", PATIENT_PAID_DATE: "paid_date", STRIPE_CHARGE_ID: "charge", SECONDARY_STATUS: "sec_status", PATIENT_STRIPE_EMAIL: "email_col" },
    async getPatientPaymentData() { return patient; },
    async readColumnText(id, col) { return col === "email_col" ? email : payments; },
    async writeText(id, col, v) { writes.push(["text", col, v]); },
    async writeNumber(id, col, v) { writes.push(["number", col, v]); },
    async writeDate(id, col, v) { writes.push(["date", col, v]); },
    async writeStatusLabel(id, col, v) { writes.push(["status", col, v]); },
  };
}
function fakeStripe({ failOn } = {}) {
  const calls = [];
  return {
    calls,
    async del(path) { calls.push(["DELETE " + path]); return { deleted: true }; },
    async post(path, params) {
      calls.push([path, params]);
      if (failOn === path) throw new Error(`Stripe POST ${path}: refused`);
      if (path === "/customers") return { id: "cus_1" };
      if (path === "/invoices") return { id: "in_1" };
      if (path === "/invoiceitems") return { id: "ii_1" };
      if (path === "/payment_plans") return { id: "pp_1" };
      if (path === "/payment_plans/pp_1") return { id: "pp_1" };
      if (path === "/invoices/in_1/finalize") return { id: "in_1", hosted_invoice_url: "https://invoice.stripe.com/i/test" };
      throw new Error(`unexpected ${path}`);
    },
  };
}
const ENV = { PAYMENT_PLANS: "1", PLAN_PAYMENTS_COLUMN: "numeric_pp", PLAN_STATUS_COLUMN: "text_ps", SMS_LIVE: "true" };
const PATIENT = { name: "Jane Doe", phone: "5555550100", dos: "2026-10-01", totalPatientOwes: 150, isPaid: false, stripeChargeId: "" };
const NOW = new Date("2026-11-30T17:00:00Z");

// ─── rules ───
test("the payment count must be a whole number from 2 to 50", () => {
  assert.equal(rules.paymentsFromText("3"), 3);
  assert.equal(rules.paymentsFromText(" 12 "), 12);
  assert.equal(rules.paymentsFromText("50"), 50);
  for (const bad of ["", "1", "0", "51", "2.5", "three", null, undefined, "-3"]) {
    assert.equal(rules.paymentsFromText(bad), null, `refuses ${JSON.stringify(bad)}`);
  }
});

test("amounts split to whole cents, differ by at most a cent, and add up exactly", () => {
  assert.deepEqual(rules.splitCents(15000, 3), [5000, 5000, 5000]);
  assert.deepEqual(rules.splitCents(10000, 3), [3334, 3333, 3333]);
  for (const [t, n] of [[103069, 7], [1, 2], [99999, 50]]) {
    const a = rules.splitCents(t, n);
    assert.equal(a.reduce((x, y) => x + y, 0), t);
    assert.ok(Math.max(...a) - Math.min(...a) <= 1);
  }
});

test("later payments fall monthly on the same Eastern day, clamped to the month's end", () => {
  const ds = rules.laterDueDates(3, new Date("2026-01-31T15:00:00Z"));
  const day = (s) => new Date(s * 1000).toISOString().slice(0, 10);
  assert.deepEqual(ds.map(day), ["2026-02-28", "2026-03-31"]);
  // 11 pm Eastern on Nov 30 is Dec 1 in UTC: the plan still starts on the 30th.
  const late = rules.laterDueDates(2, new Date("2026-12-01T04:00:00Z"));
  assert.equal(day(late[0]), "2026-12-30");
});

test("the schedule is Stripe's fixed-amount shape with EVERY due date absolute (Stripe refuses a mix)", () => {
  const first = rules.firstDueDate(NOW);
  assert.equal(first, Math.floor(NOW.getTime() / 1000) + 900, "the first payment is due 15 minutes after the plan is made");
  const s = rules.scheduleParams([5000, 5000], [1790000000], first);
  assert.equal(s.type, "amounts_due");
  const [a, b] = s.amounts_due.amounts;
  assert.deepEqual(a.fixed_amount, { amount: 5000, currency: "usd" });
  assert.deepEqual(a.due_date, { type: "absolute", absolute: first });
  assert.deepEqual(b.due_date, { type: "absolute", absolute: 1790000000 });
  assert.ok(s.amounts_due.amounts.every((x) => x.due_date.type === "absolute"));
});

test("params encode the way Stripe's form API reads them", () => {
  const body = rules.formEncode({
    collects_on: [{ type: "invoice_details", invoice_details: { invoice: "in_1" } }],
    schedule: { amounts_due: { amounts: [{ fixed_amount: { amount: 5 } }] } },
    payment_settings: { payment_method_types: ["card"] },
    skip: undefined,
  }).toString();
  const decoded = decodeURIComponent(body);
  assert.ok(decoded.includes("collects_on[0][type]=invoice_details"));
  assert.ok(decoded.includes("collects_on[0][invoice_details][invoice]=in_1"));
  assert.ok(decoded.includes("schedule[amounts_due][amounts][0][fixed_amount][amount]=5"));
  assert.ok(decoded.includes("payment_settings[payment_method_types][0]=card"));
  assert.ok(!decoded.includes("skip"));
});

test("a plan's installments read as paid so far, what is next and whether it is done", () => {
  const s = rules.summarizePlan({ installments: [
    { due_date: 1, amount_due: 5000, amount_paid: 5000, amount_forgiven: 0, status: "paid" },
    { due_date: 2, amount_due: 5000, amount_paid: 0, amount_forgiven: 0, status: "past_due" },
    { due_date: 3, amount_due: 5000, amount_paid: 0, amount_forgiven: 0, status: "open" },
  ] });
  assert.equal(s.paidCount, 1);
  assert.equal(s.paidCents, 5000);
  assert.equal(s.totalCents, 15000);
  assert.equal(s.pastDue, 1);
  assert.deepEqual(s.next, { amountCents: 5000, dueDate: 2 });
  assert.equal(s.complete, false);
  const done = rules.summarizePlan({ installments: [
    { due_date: 1, amount_due: 5000, amount_paid: 5000, status: "paid" },
    { due_date: 2, amount_due: 5000, amount_paid: 5000, status: "paid" },
  ] });
  assert.equal(done.complete, true);
  assert.equal(rules.summarizePlan({}).complete, false, "no installments is never 'complete'");
});

test("refusals: no plan twice, none on a paid or empty balance, none without a count", () => {
  const ok = { patient: PATIENT, paymentsText: "3", existingPlan: null, email: "jane@example.com" };
  assert.equal(rules.planRefusal(ok), "");
  assert.match(rules.planRefusal({ ...ok, existingPlan: { planId: "pp" } }), /already has a payment plan/);
  assert.match(rules.planRefusal({ ...ok, patient: { ...PATIENT, isPaid: true } }), /already paid/);
  assert.match(rules.planRefusal({ ...ok, patient: { ...PATIENT, totalPatientOwes: 0 } }), /no balance/);
  assert.match(rules.planRefusal({ ...ok, paymentsText: "" }), /number of payments/);
  assert.match(rules.planRefusal({ ...ok, patient: null }), /could not be read/);
});

test("no patient email, no plan — and never a company inbox in its place (Josh)", async () => {
  const base = { patient: PATIENT, paymentsText: "3", existingPlan: null };
  for (const bad of ["", "   ", "not-an-email", null, undefined]) {
    assert.match(rules.planRefusal({ ...base, email: bad }), /Patient Stripe Email/);
  }
  const stripeApi = fakeStripe();
  const monday = fakeMonday({ patient: PATIENT, email: "" });
  const r = await plan.createPlan("123", { redis: fakeRedis(), monday, stripeApi, enqueueSMS: async () => {}, env: ENV, now: NOW });
  assert.equal(r.ok, false);
  assert.equal(stripeApi.calls.length, 0, "refused before anything is made in Stripe");
  const src = require("node:fs").readFileSync(require("node:path").join(__dirname, "../src/paymentPlan/index.js"), "utf8");
  assert.ok(!/records@|@medicallymodern\.com/.test(src), "no company address as a fallback");
});

// ─── create ───
test("creating a plan: one customer, invoice, item and plan, finalized, recorded, texted", async () => {
  const redis = fakeRedis();
  const monday = fakeMonday({ patient: PATIENT, payments: "3" });
  const stripeApi = fakeStripe();
  const texts = [];
  const r = await plan.createPlan("123", { redis, monday, stripeApi, enqueueSMS: async (j) => texts.push(j), env: ENV, now: NOW });
  assert.equal(r.ok, true);
  assert.deepEqual(stripeApi.calls.map((c) => c[0]), ["/customers", "/invoices", "/invoiceitems", "/payment_plans", "/payment_plans/pp_1", "/invoices/in_1/finalize"]);
  assert.equal(stripeApi.calls[0][1].email, "jane@example.com", "the patient's own email is on the Stripe customer");
  const inv = stripeApi.calls[1][1];
  assert.equal(inv.collection_method, "send_invoice");
  assert.deepEqual(inv.payment_settings, { payment_method_types: ["card"] });
  assert.equal(inv.metadata.itemId, "123");
  assert.equal(stripeApi.calls[2][1].amount, 15000, "the invoice is the row's whole balance");
  const amounts = stripeApi.calls[3][1].schedule.amounts_due.amounts.map((a) => a.fixed_amount.amount);
  assert.deepEqual(amounts, [5000, 5000, 5000]);
  const rec = JSON.parse(redis.m.get(config.REDIS_KEYS.plan("123")));
  assert.equal(rec.invoiceId, "in_1");
  assert.equal(rec.url, "https://invoice.stripe.com/i/test");
  assert.equal(redis.m.get(config.REDIS_KEYS.planByStripeId("pp_1")), "123");
  const status = monday.writes.find((w) => w[1] === "text_ps")[2];
  assert.match(status, /0 of 3 paid \(\$0\.00 of \$150\.00\)/);
  assert.match(status, /https:\/\/invoice\.stripe\.com\/i\/test/);
  assert.equal(texts.length, 1);
  assert.match(texts[0].message, /3 payments of \$50\.00/);
  assert.match(texts[0].message, /https:\/\/invoice\.stripe\.com\/i\/test/);
});

test("a plan Stripe refuses deletes its own draft invoice", async () => {
  const stripeApi = fakeStripe({ failOn: "/payment_plans" });
  const redis = fakeRedis();
  await assert.rejects(plan.createPlan("123", { redis, monday: fakeMonday({ patient: PATIENT }), stripeApi, enqueueSMS: async () => {}, env: ENV, now: NOW }));
  assert.deepEqual(stripeApi.calls[stripeApi.calls.length - 1], ["DELETE /invoices/in_1"]);
  assert.equal(redis.m.get(config.REDIS_KEYS.plan("123")), undefined, "no plan recorded, so a retry is allowed");
});

test("a refused plan makes nothing in Stripe and says why on the row", async () => {
  const monday = fakeMonday({ patient: PATIENT, payments: "" });
  const stripeApi = fakeStripe();
  const r = await plan.createPlan("123", { redis: fakeRedis(), monday, stripeApi, enqueueSMS: async () => {}, env: ENV, now: NOW });
  assert.equal(r.ok, false);
  assert.equal(stripeApi.calls.length, 0);
  assert.match(monday.writes[0][2], /^Payment plan not created: Enter the number of payments/);
});

test("with SMS_LIVE off only a [TEST] patient is texted, as the pay-in-full flow does", async () => {
  const texts = [];
  await plan.createPlan("123", { redis: fakeRedis(), monday: fakeMonday({ patient: PATIENT }), stripeApi: fakeStripe(), enqueueSMS: async (j) => texts.push(j), env: { ...ENV, SMS_LIVE: "" }, now: NOW });
  assert.equal(texts.length, 0);
});

// ─── Stripe events ───
async function withPlan() {
  const redis = fakeRedis();
  await redis.set(config.REDIS_KEYS.planByStripeId("pp_1"), "123");
  await redis.set(config.REDIS_KEYS.plan("123"), JSON.stringify({ invoiceId: "in_1", url: "https://invoice.stripe.com/i/test" }));
  return redis;
}
const ev = (type, installments, metadata) => ({ id: "evt_1", type, data: { object: { id: "pp_1", installments, metadata } } });

test("an installment paid writes the running total, today's date and the plan line", async () => {
  const redis = await withPlan();
  const monday = fakeMonday({ patient: PATIENT });
  const r = await plan.recordPlanEvent(ev("payment_plan.installment_paid", [
    { due_date: 1, amount_due: 5000, amount_paid: 5000, status: "paid" },
    { due_date: 2, amount_due: 5000, amount_paid: 0, status: "open" },
  ]), { redis, monday, enqueueSMS: async () => {}, env: ENV, now: NOW });
  assert.equal(r.handled, true);
  assert.deepEqual(monday.writes.find((w) => w[1] === "paid_amt"), ["number", "paid_amt", "50.00"]);
  assert.deepEqual(monday.writes.find((w) => w[1] === "paid_date"), ["date", "paid_date", "2026-11-30"]);
  assert.ok(!monday.writes.some((w) => w[1] === "charge"), "no charge id until the plan is paid");
  assert.ok(!monday.writes.some((w) => w[1] === "sec_status"));
});

test("the last installment writes the charge id and Review, as a pay-in-full payment does", async () => {
  const monday = fakeMonday({ patient: PATIENT });
  await plan.recordPlanEvent(ev("payment_plan.installment_paid", [
    { due_date: 1, amount_due: 5000, amount_paid: 5000, status: "paid" },
    { due_date: 2, amount_due: 5000, amount_paid: 5000, status: "paid" },
  ]), { redis: await withPlan(), monday, enqueueSMS: async () => {}, env: ENV, now: NOW });
  assert.deepEqual(monday.writes.find((w) => w[1] === "charge"), ["text", "charge", "in_1"]);
  assert.deepEqual(monday.writes.find((w) => w[1] === "sec_status"), ["status", "sec_status", "Review"]);
  assert.match(monday.writes.find((w) => w[1] === "text_ps")[2], /PAID IN FULL: \$100\.00 in 2 payments/);
});

test("an installment falling due texts the patient the amount and the plan link", async () => {
  const texts = [];
  await plan.recordPlanEvent(ev("payment_plan.installment_due", [
    { due_date: 1, amount_due: 5000, amount_paid: 5000, status: "paid" },
    { due_date: 2, amount_due: 5000, amount_paid: 0, status: "open" },
  ]), { redis: await withPlan(), monday: fakeMonday({ patient: PATIENT }), enqueueSMS: async (j) => texts.push(j), env: ENV, now: NOW });
  assert.equal(texts.length, 1);
  assert.match(texts[0].message, /\$50\.00 is due today/);
  assert.equal(texts[0].textType, "plan-due");
});

test("a plan we did not make (e.g. one built by hand in Stripe) is left alone", async () => {
  const monday = fakeMonday({ patient: PATIENT });
  const r = await plan.recordPlanEvent(ev("payment_plan.installment_paid", [], {}), { redis: fakeRedis(), monday, enqueueSMS: async () => {}, env: ENV });
  assert.equal(r.handled, false);
  assert.equal(monday.writes.length, 0);
});

test("a hand-made plan is picked up once its metadata names the row", async () => {
  const monday = fakeMonday({ patient: PATIENT });
  const r = await plan.recordPlanEvent(ev("payment_plan.installment_paid", [
    { due_date: 1, amount_due: 5000, amount_paid: 5000, status: "paid" },
    { due_date: 2, amount_due: 5000, amount_paid: 0, status: "open" },
  ], { itemId: "123", service: config.PLAN_SERVICE }), { redis: fakeRedis(), monday, enqueueSMS: async () => {}, env: ENV, now: NOW });
  assert.equal(r.handled, true);
  assert.equal(r.itemId, "123");
});

// ─── the monday route's guards ───
function fakeApp() {
  const routes = {};
  return { routes, post(path, ...h) { routes[path] = h[h.length - 1]; } };
}
function call(handler, { body, query = {}, params = {}, headers = {} }) {
  return new Promise((resolve) => {
    const res = {
      code: 200,
      status(c) { this.code = c; return this; },
      json(j) { resolve({ code: this.code, body: j }); },
    };
    handler({ body, query, params, headers }, res);
  });
}

test("the monday route: secret required, OFF unless PAYMENT_PLANS=1, and only 'Payment plan' makes a plan", async () => {
  const saved = { ...process.env };
  try {
    const app = fakeApp();
    const stripeApi = fakeStripe();
    plan.registerMondayWebhook(app, { deps: { redis: fakeRedis(), monday: fakeMonday({ patient: PATIENT }), stripeApi, enqueueSMS: async () => {} } });
    const h = app.routes["/webhook/monday/payment-plan/:secret"];
    const event = (label) => ({ event: { pulseId: 123, boardId: 18413019028, value: { label: { text: label } } } });

    delete process.env.PAYMENT_PLAN_WEBHOOK_SECRET;
    assert.equal((await call(h, { body: event("Payment plan"), params: { secret: "x" } })).code, 503);

    process.env.PAYMENT_PLAN_WEBHOOK_SECRET = "s3cret";
    assert.equal((await call(h, { body: event("Payment plan"), params: { secret: "nope" } })).code, 401);
    assert.deepEqual((await call(h, { body: { challenge: "c" } })).body, { challenge: "c" });

    delete process.env.PAYMENT_PLANS;
    assert.match((await call(h, { body: event("Payment plan"), params: { secret: "s3cret" } })).body.reason, /PAYMENT_PLANS is off/);

    Object.assign(process.env, ENV);
    assert.match((await call(h, { body: event("Sent"), params: { secret: "s3cret" } })).body.reason, /not the plan trigger/);
    assert.equal(stripeApi.calls.length, 0);

    const ok = await call(h, { body: event("Payment plan"), params: { secret: "s3cret" } });
    assert.equal(ok.body.ok, true);
    assert.equal(stripeApi.calls.length, 6);
  } finally {
    process.env = saved;
  }
});

test("the setup route makes the Stripe endpoint on the preview version and keeps its secret server-side", async () => {
  const saved = { ...process.env };
  try {
    process.env.PAYMENT_PLAN_WEBHOOK_SECRET = "s3cret";
    const app = fakeApp();
    const redis = fakeRedis();
    const posted = [];
    const stripeApi = {
      async get() { return { data: [] }; },
      async post(path, params) { posted.push([path, params]); return { id: "we_1", secret: "whsec_x", enabled_events: params.enabled_events, api_version: params.api_version }; },
    };
    plan.registerSetupRoute(app, { deps: { redis, stripeApi } });
    const h = app.routes["/admin/payment-plan/stripe-webhook"];
    const req = (auth) => new Promise((resolve) => {
      const res = { code: 200, status(c) { this.code = c; return this; }, json(j) { resolve({ code: this.code, body: j }); } };
      h({ headers: { authorization: auth }, get: () => "coins.example" }, res);
    });
    assert.equal((await req("Bearer wrong")).code, 401);
    const r = await req("Bearer s3cret");
    assert.equal(r.body.created, true);
    assert.equal(posted[0][1].api_version, config.STRIPE_PREVIEW_VERSION);
    assert.deepEqual(posted[0][1].enabled_events, config.PLAN_EVENTS);
    assert.equal(posted[0][1].url, "https://coins.example/webhook/stripe/payment-plan");
    assert.equal(redis.m.get(config.REDIS_KEYS.stripeWebhookSecret), "whsec_x");
    assert.ok(!JSON.stringify(r.body).includes("whsec_x"), "the secret never leaves the server");
  } finally {
    process.env = saved;
  }
});

test("the void route voids the plan's invoice, forgets the plan, and leaves it when Stripe refuses", async () => {
  const saved = { ...process.env };
  try {
    Object.assign(process.env, ENV, { PAYMENT_PLAN_WEBHOOK_SECRET: "s3cret" });
    const redis = await withPlan();
    await redis.set(config.REDIS_KEYS.plan("123"), JSON.stringify({ invoiceId: "in_1", planId: "pp_1", url: "u" }));
    const posted = [];
    let refuse = true;
    const stripeApi = { async post(path) { posted.push(path); if (refuse) throw new Error("Stripe POST: refused"); return { id: "in_1", status: "void" }; } };
    const monday = fakeMonday({ patient: PATIENT });
    const app = fakeApp();
    plan.registerVoidRoute(app, { deps: { redis, stripeApi, monday } });
    const h = app.routes["/admin/payment-plan/void"];
    const send = (auth, body) => new Promise((resolve) => {
      const res = { code: 200, status(c) { this.code = c; return this; }, json(j) { resolve({ code: this.code, body: j }); } };
      h({ headers: { authorization: auth }, body }, res);
    });
    assert.equal((await send("Bearer nope", { itemId: "123" })).code, 401);
    assert.equal((await send("Bearer s3cret", { itemId: "999" })).code, 404);
    assert.equal((await send("Bearer s3cret", { itemId: "123" })).code, 502);
    assert.ok(redis.m.has(config.REDIS_KEYS.plan("123")), "a refused void forgets nothing");
    refuse = false;
    const ok = await send("Bearer s3cret", { itemId: "123" });
    assert.equal(ok.body.status, "void");
    assert.deepEqual(posted, ["/invoices/in_1/void", "/invoices/in_1/void"]);
    assert.ok(!redis.m.has(config.REDIS_KEYS.plan("123")));
    assert.ok(!redis.m.has(config.REDIS_KEYS.planByStripeId("pp_1")));
    assert.match(monday.writes.find((w) => w[1] === "text_ps")[2], /VOIDED/);
  } finally {
    process.env = saved;
  }
});
