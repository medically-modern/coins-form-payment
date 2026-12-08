// ─── Payment plans for a secondary-claims balance: the two webhooks ───
//
// A rep sets the claim row's Send Invoice column to "Payment plan" (Josh,
// 2026-11-30). A monday webhook calls POST /webhook/monday/payment-plan; this
// creates a Stripe invoice for the row's balance with a payment plan of the
// number of payments in Plan Payments (equal amounts, the first due today, the
// rest monthly), texts the patient the invoice's Stripe page, and writes the
// plan to Plan Status. Stripe then calls POST /webhook/stripe/payment-plan for
// every installment paid or falling due; each paid one updates Patient Paid
// Amount / Date the way the pay-in-full link does, and the last one also
// writes the Stripe charge id and Secondary Status → Review, exactly as a
// pay-in-full payment does.
//
// ⚠️ OFF unless PAYMENT_PLANS=1. ⚠️ Nothing in the pay-in-full or cash pay
// flows changes: own routes, own secrets, own Stripe client (./stripeApi.js).

const {
  SEND_INVOICE_COLUMN, PLAN_TRIGGER_LABEL, planColumns, PLAN_SERVICE, REDIS_KEYS,
  PLAN_EVENTS, STRIPE_PREVIEW_VERSION,
} = require("./config");
const {
  paymentsFromText, balanceCents, planRefusal, splitCents, firstDueDate, laterDueDates, daysUntil,
  scheduleParams, summarizePlan, statusLine, planMessage, planDueMessage, money, cleanEmail,
} = require("./rules");
const { eventStatusLabel, etDateString } = require("../cashPay/rules");
const { alertNow, onceEvery, retriedFailures, safeError } = require("../alertWatch");

// Failures that used to reach only the log (../alertWatch.js).
const alertOnce = onceEvery();
const planEventFailures = retriedFailures();

const enabled = (env = process.env) => env.PAYMENT_PLANS === "1";

/**
 * The monday webhook's secret, looked for in the header, `?key=` and the path —
 * all three, for the reason recorded in cashPay/index.js (monday sends its own
 * Authorization header, which would shadow the first). Unset disables the
 * route: it creates Stripe invoices and texts patients.
 */
function webhookSecretOk(req, res, env = process.env) {
  const expected = env.PAYMENT_PLAN_WEBHOOK_SECRET;
  if (!expected) {
    res.status(503).json({ error: "Payment plans are not configured on this server." });
    return false;
  }
  const candidates = [
    String(req.headers?.authorization || "").replace(/^Bearer\s+/i, ""),
    String(req.query?.key || ""),
    String(req.params?.secret || ""),
  ];
  if (!candidates.some((got) => got.length === expected.length && got === expected)) {
    res.status(401).json({ error: "Unauthorized" });
    return false;
  }
  return true;
}

/** The stored plan for a claim row, or null. Exported for the patient API. */
async function getPlanForItem(redis, itemId) {
  const raw = await redis.get(REDIS_KEYS.plan(itemId));
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

/**
 * Create the plan for one row. Returns { ok, reason?, url? }. Every refusal is
 * written to Plan Status, because the rep's only other signal is a text that
 * never goes out.
 */
async function createPlan(itemId, deps) {
  const { redis, monday, stripeApi, enqueueSMS, env = process.env, now = new Date() } = deps;
  const cols = planColumns(env);

  const writeStatus = async (text) => {
    try { await monday.writeText(itemId, cols.status, text); }
    catch (err) {
      console.error(`[plan] Could not write Plan Status for ${itemId}:`, err.message);
      if (alertOnce(`plan-status:${itemId}`)) {
        alertNow({
          kind: "monday-write-failed", level: "error", what: "Plan Status not written to Monday",
          impact: "The rep's only signal about this payment plan (made, refused, link) is missing from the row.",
          check: "Railway logs for coins-form-payment ([plan]), then Monday's status and MONDAY_TOKEN",
          detail: `Error: ${safeError(err)}`, ids: { item: itemId },
        });
      }
    }
  };

  const patient = await monday.getPatientPaymentData(itemId);
  const paymentsText = await monday.readColumnText(itemId, cols.payments);
  const email = await monday.readColumnText(itemId, monday.COLUMNS.PATIENT_STRIPE_EMAIL);
  const existingPlan = await getPlanForItem(redis, itemId);
  const refusal = planRefusal({ patient, paymentsText, existingPlan, email });
  if (refusal) {
    await writeStatus(`Payment plan not created: ${refusal}`);
    return { ok: false, reason: refusal };
  }

  const n = paymentsFromText(paymentsText);
  const totalCents = balanceCents(patient.totalPatientOwes);
  const amounts = splitCents(totalCents, n);
  const later = laterDueDates(n, now);
  const lastDue = later[later.length - 1];
  const metadata = { itemId: String(itemId), service: PLAN_SERVICE };

  const customer = await stripeApi.post("/customers", {
    name: patient.name,
    email: cleanEmail(email),
    phone: patient.phone || undefined,
    metadata,
  });
  const invoice = await stripeApi.post("/invoices", {
    customer: customer.id,
    collection_method: "send_invoice",
    days_until_due: daysUntil(lastDue, now),
    auto_advance: false,
    description: patient.dos ? `Remaining balance, date of service ${patient.dos}` : "Remaining balance",
    payment_settings: { payment_method_types: ["card"] },
    metadata,
  });
  const firstDue = firstDueDate(now);
  let plan;
  try {
    await stripeApi.post("/invoiceitems", {
      customer: customer.id,
      invoice: invoice.id,
      amount: totalCents,
      currency: "usd",
      description: patient.dos ? `Patient balance after insurance, DOS ${patient.dos}` : "Patient balance after insurance",
    });
    plan = await stripeApi.post("/payment_plans", {
      collects_on: [{ type: "invoice_details", invoice_details: { invoice: invoice.id } }],
      schedule: scheduleParams(amounts, later, firstDue),
    });
  } catch (err) {
    /* Nothing has been sent to the patient yet: delete the draft so a failed
       attempt leaves no invoice behind in Stripe. */
    try { await stripeApi.del(`/invoices/${invoice.id}`); }
    catch (e) { console.warn(`[plan] Draft invoice ${invoice.id} not deleted: ${e.message}`); }
    throw err;
  }
  /* Recorded BEFORE anything else can fail, so a second delivery of the same
     monday event finds it and never makes a second plan. */
  const record = {
    itemId: String(itemId), planId: plan.id, invoiceId: invoice.id, customerId: customer.id,
    totalCents, amounts, createdAt: now.toISOString(), url: "",
  };
  await redis.set(REDIS_KEYS.plan(itemId), JSON.stringify(record));
  await redis.set(REDIS_KEYS.planByStripeId(plan.id), String(itemId));
  /* The guide says a plan's metadata can be updated; it is a second way back to
     the row if Redis is ever lost. Never fatal. */
  try { await stripeApi.post(`/payment_plans/${plan.id}`, { metadata }); }
  catch (err) { console.warn(`[plan] Plan metadata not set on ${plan.id}: ${err.message}`); }

  const finalized = await stripeApi.post(`/invoices/${invoice.id}/finalize`, {});
  record.url = finalized.hosted_invoice_url || "";
  await redis.set(REDIS_KEYS.plan(itemId), JSON.stringify(record));

  const summary = summarizePlan(plan.installments ? plan : {
    installments: amounts.map((a, i) => ({ amount_due: a, amount_paid: 0, amount_forgiven: 0, status: "open", due_date: i === 0 ? firstDue : later[i - 1] })),
  });
  await writeStatus(statusLine(summary, record.url));

  const smsLive = env.SMS_LIVE === "true";
  if (!record.url) {
    console.warn(`[plan] Item ${itemId}: no hosted invoice URL came back — no text sent`);
  } else if (!patient.phone) {
    console.warn(`[plan] Item ${itemId}: no phone — no text sent`);
  } else if (!smsLive && !String(patient.name).includes("[TEST]")) {
    console.log(`[plan] Item ${itemId}: SMS_LIVE is off — text not sent`);
  } else {
    await enqueueSMS({
      itemId: String(itemId), phone: patient.phone, patientName: patient.name,
      message: planMessage(patient.name, record.url, amounts), textType: "plan",
    });
  }
  console.log(`[plan] Item ${itemId}: plan ${plan.id} on invoice ${invoice.id}, ${n} payments, ${money(totalCents)}`);
  return { ok: true, url: record.url, planId: plan.id };
}

/** Record what Stripe says about a plan on the claim row. */
async function recordPlanEvent(event, deps) {
  const { redis, monday, enqueueSMS, env = process.env, now = new Date() } = deps;
  const plan = event?.data?.object;
  if (!plan?.id) return { handled: false, reason: "no plan on the event" };

  const itemId = (await redis.get(REDIS_KEYS.planByStripeId(plan.id)))
    || (plan.metadata?.service === PLAN_SERVICE ? plan.metadata?.itemId : null);
  if (!itemId) return { handled: false, reason: "not one of our plans" };

  const record = await getPlanForItem(redis, itemId);
  const summary = summarizePlan(plan);
  const cols = planColumns(env);

  if (event.type === "payment_plan.installment_paid" || event.type === "payment_plan.updated") {
    await monday.writeText(itemId, cols.status, statusLine(summary, record?.url));
    if (summary.paidCents > 0) {
      await monday.writeNumber(itemId, monday.COLUMNS.PATIENT_PAID_AMOUNT, (summary.paidCents / 100).toFixed(2));
    }
    if (event.type === "payment_plan.installment_paid") {
      await monday.writeDate(itemId, monday.COLUMNS.PATIENT_PAID_DATE, etDateString(now));
    }
    if (summary.complete) {
      /* The same two writes a pay-in-full payment ends with. */
      await monday.writeText(itemId, monday.COLUMNS.STRIPE_CHARGE_ID, record?.invoiceId || plan.id);
      await monday.writeStatusLabel(itemId, monday.COLUMNS.SECONDARY_STATUS, "Review");
      /* The thank-you text, once the whole balance is paid. It never rejects and
         is once per row (a plan says complete on more than one event). */
      if (deps.thankYou) await deps.thankYou({ itemId, amount: (summary.paidCents / 100).toFixed(2) });
    }
    return { handled: true, itemId, summary };
  }

  if (event.type === "payment_plan.installment_due") {
    await monday.writeText(itemId, cols.status, statusLine(summary, record?.url));
    if (!summary.next || !record?.url) return { handled: true, itemId, texted: false };
    const patient = await monday.getPatientPaymentData(itemId);
    const smsLive = env.SMS_LIVE === "true";
    if (!patient?.phone || (!smsLive && !String(patient.name).includes("[TEST]"))) {
      return { handled: true, itemId, texted: false };
    }
    await enqueueSMS({
      itemId: String(itemId), phone: patient.phone, patientName: patient.name,
      message: planDueMessage(patient.name, record.url, summary.next.amountCents), textType: "plan-due",
    });
    return { handled: true, itemId, texted: true };
  }

  return { handled: false, reason: `ignored ${event.type}` };
}

/**
 * POST /webhook/stripe/payment-plan — mounted ABOVE express.json(), like the
 * existing Stripe webhook, because the signature is over the raw body.
 *
 * ⚠️ Its OWN endpoint and signing secret (STRIPE_PLAN_WEBHOOK_SECRET), created
 * in Stripe on the preview API version with the payment_plan.* events, so the
 * existing endpoint and its version are never touched. Unset = 503; a
 * signature that fails = 400; no unsigned fallback.
 */
function registerStripeWebhook(app, { express, stripeWebhooks, deps }) {
  app.post("/webhook/stripe/payment-plan", express.raw({ type: "application/json" }), async (req, res) => {
    const secret = process.env.STRIPE_PLAN_WEBHOOK_SECRET
      || (await deps.redis.get(REDIS_KEYS.stripeWebhookSecret).catch(() => null));
    if (!secret) return res.status(503).json({ error: "Payment plan webhook is not configured." });
    let event;
    try {
      event = stripeWebhooks.constructEvent(req.body, req.headers["stripe-signature"], secret);
    } catch (err) {
      console.error("[plan/stripe] Signature check failed:", err.message);
      if (alertOnce("plan-signature")) {
        alertNow({
          kind: "stripe-signature-failed", level: "warn", what: "Stripe payment plan webhook refused: bad signature",
          impact: "If the signing secret changed, no installment is recorded on Monday until it matches; if it is a stranger, nothing.",
          check: "Stripe dashboard > Webhooks: failed deliveries to /webhook/stripe/payment-plan; STRIPE_PLAN_WEBHOOK_SECRET (Josh)",
          detail: `Error: ${safeError(err)}`,
        });
      }
      return res.status(400).json({ error: "Webhook signature verification failed" });
    }
    if (!enabled()) return res.json({ received: true, skipped: "PAYMENT_PLANS is off" });

    const seenKey = REDIS_KEYS.event(event.id);
    if (await deps.redis.get(seenKey)) return res.json({ received: true, duplicate: true });
    try {
      const result = await recordPlanEvent(event, deps);
      await deps.redis.set(seenKey, "1", "EX", 86400 * 30);
      if (planEventFailures.succeeded(event.id)) {
        alertNow({
          kind: "payment-recorded-after-retry", level: "info", what: "payment plan event recorded after a retry",
          impact: "None now: Monday shows the installment.", check: "Nothing",
          ids: { event: event.id, item: result.itemId }, tags: ["white_check_mark"],
        });
      }
      console.log(`[plan/stripe] ${event.type} ${event.id}: ${result.handled ? `item ${result.itemId}` : result.reason}`);
      return res.json({ received: true });
    } catch (err) {
      /* 500 so Stripe retries: a payment we took and failed to record is the
         worst state this service has. */
      console.error(`[plan/stripe] ${event.type} ${event.id} failed:`, err.message);
      // Stripe retries (500): a warn on the first failure, an error if it keeps failing.
      const level = planEventFailures.failed(event.id);
      if (level) {
        const obj = (event.data && event.data.object) || {};
        alertNow({
          kind: "plan-payment-not-recorded", level,
          what: level === "error" ? `payment plan ${event.type} still not recorded` : `payment plan ${event.type} not recorded (Stripe will retry)`,
          impact: "An installment the patient paid (or a due-date text) is not on the Secondary Claims row yet.",
          check: "Railway logs for coins-form-payment ([plan/stripe]), then the event's delivery attempts in Stripe",
          detail: `Failed ${planEventFailures.fails(event.id)} time(s). Error: ${safeError(err)}`,
          ids: { event: event.id, item: obj.metadata && obj.metadata.itemId }, tags: ["moneybag"],
        });
      }
      return res.status(500).json({ error: "Failed to record payment plan event" });
    }
  });
}

/** POST /webhook/monday/payment-plan (and /:secret). */
function registerMondayWebhook(app, { deps }) {
  const handler = async (req, res) => {
    if (req.body?.challenge) return res.json({ challenge: req.body.challenge });
    if (!webhookSecretOk(req, res)) return;
    if (!enabled()) return res.json({ ok: true, skipped: true, reason: "PAYMENT_PLANS is off" });

    const event = req.body?.event;
    if (!event) return res.status(400).json({ error: "No event in payload" });
    const itemId = String(event.pulseId ?? "");
    if (!/^\d+$/.test(itemId)) return res.status(400).json({ error: "Missing pulseId" });
    const boardId = String(event.boardId ?? "");
    if (boardId && boardId !== deps.monday.SECONDARY_BOARD_ID) {
      return res.json({ ok: true, skipped: true, reason: "wrong board" });
    }
    /* ⚠️ The label guard: only a change TO "Payment plan" makes a plan, so a
       rebuilt automation that fires on "Sent" or "Follow-up" can never put a
       patient on a plan nobody chose. */
    const label = eventStatusLabel(event, SEND_INVOICE_COLUMN);
    if (label !== PLAN_TRIGGER_LABEL) {
      return res.json({ ok: true, skipped: true, reason: `label "${label}" is not the plan trigger` });
    }
    const cols = planColumns();
    if (!cols.payments || !cols.status) {
      return res.json({ ok: true, skipped: true, reason: "PLAN_PAYMENTS_COLUMN / PLAN_STATUS_COLUMN not set" });
    }

    /* One plan at a time per row: a second delivery while the first is still
       talking to Stripe must not make a second invoice. */
    const lockKey = REDIS_KEYS.lock(itemId);
    const got = await deps.redis.set(lockKey, "1", "EX", 120, "NX");
    if (got !== "OK") return res.json({ ok: true, skipped: true, reason: "already in progress" });
    try {
      const result = await createPlan(itemId, deps);
      return res.json({ ok: true, itemId, ...result });
    } catch (err) {
      console.error(`[plan] Item ${itemId}: create failed:`, err.message);
      /* A failure after the plan was recorded leaves a draft in Stripe: say
         which invoice, so it is finished or voided there rather than made twice. */
      const partial = await getPlanForItem(deps.redis, itemId).catch(() => null);
      if (alertOnce(`plan:${itemId}`)) alertNow({
        kind: "payment-plan-not-created", level: partial ? "error" : "warn",
        what: partial ? "payment plan started in Stripe but not finished" : "payment plan not created",
        impact: partial
          ? "A plan invoice exists in Stripe that the patient may not have been sent; finish or void it there, never make a second."
          : "No plan was made; Plan Status on the row says why. Nothing is retried.",
        check: "Plan Status on the row and Railway logs for coins-form-payment ([plan])",
        detail: `Error: ${safeError(err)}`, ids: { item: itemId, invoice: partial && partial.invoiceId },
      });
      const text = partial
        ? `Payment plan started in Stripe but not finished (invoice ${partial.invoiceId}): ${err.message}`
        : `Payment plan not created: ${err.message}`;
      try { await deps.monday.writeText(itemId, cols.status, text); }
      catch { /* the log line above is the record */ }
      return res.json({ ok: false, itemId, error: "create failed" });
    } finally {
      await deps.redis.del(lockKey);
    }
  };
  app.post("/webhook/monday/payment-plan", handler);
  app.post("/webhook/monday/payment-plan/:secret", handler);
}

/**
 * POST /admin/payment-plan/stripe-webhook — one-time setup.
 *
 * Creates the plan endpoint in Stripe with this service's own key, on the
 * preview API version (Stripe's versioning guide: a version other than the
 * latest is set through the API, not the Dashboard), and keeps the signing
 * secret Stripe returns in Redis, so it never passes through a person or a
 * chat. Guarded by PAYMENT_PLAN_WEBHOOK_SECRET. Idempotent: an endpoint at the
 * same URL whose secret is already stored is left alone.
 */
function registerSetupRoute(app, { deps }) {
  app.post("/admin/payment-plan/stripe-webhook", async (req, res) => {
    const expected = process.env.PAYMENT_PLAN_WEBHOOK_SECRET;
    if (!expected) return res.status(503).json({ error: "Payment plans are not configured on this server." });
    const got = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    if (got.length !== expected.length || got !== expected) return res.status(401).json({ error: "Unauthorized" });
    const url = `https://${req.get("host")}/webhook/stripe/payment-plan`;
    try {
      const list = await deps.stripeApi.get("/webhook_endpoints", { limit: 100 });
      const existing = (list?.data || []).find((e) => e.url === url);
      const stored = await deps.redis.get(REDIS_KEYS.stripeWebhookSecret);
      if (existing && (stored || process.env.STRIPE_PLAN_WEBHOOK_SECRET)) {
        return res.json({ ok: true, existing: true, id: existing.id, url, events: existing.enabled_events, api_version: existing.api_version });
      }
      if (existing) {
        return res.status(409).json({ error: `An endpoint for ${url} exists (${existing.id}) but its secret isn't stored here. Delete it in Stripe and run this again.` });
      }
      const ep = await deps.stripeApi.post("/webhook_endpoints", {
        url,
        api_version: STRIPE_PREVIEW_VERSION,
        enabled_events: PLAN_EVENTS,
        description: "coins-form-payment: secondary-claims payment plans",
      });
      if (!ep?.secret) return res.status(502).json({ error: "Stripe created the endpoint but returned no signing secret.", id: ep?.id });
      await deps.redis.set(REDIS_KEYS.stripeWebhookSecret, ep.secret);
      return res.json({ ok: true, created: true, id: ep.id, url, events: ep.enabled_events, api_version: ep.api_version });
    } catch (err) {
      console.error("[plan/setup] Could not create the Stripe endpoint:", err.message);
      return res.status(502).json({ error: err.message });
    }
  });
}

/**
 * POST /admin/payment-plan/void  { itemId }  — cancel a row's plan.
 *
 * Voids the plan's Stripe invoice with this service's own key, so its
 * remaining installments are never due (no more reminder emails or texts),
 * then forgets the plan so a new one can be made. Guarded by
 * PAYMENT_PLAN_WEBHOOK_SECRET, like the setup route. Money already paid stays
 * paid; a refund is a separate, deliberate act in Stripe. A void Stripe
 * refuses is returned as-is and nothing is forgotten.
 */
function registerVoidRoute(app, { deps }) {
  app.post("/admin/payment-plan/void", async (req, res) => {
    const expected = process.env.PAYMENT_PLAN_WEBHOOK_SECRET;
    if (!expected) return res.status(503).json({ error: "Payment plans are not configured on this server." });
    const got = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    if (got.length !== expected.length || got !== expected) return res.status(401).json({ error: "Unauthorized" });
    const itemId = String(req.body?.itemId ?? "");
    if (!/^\d+$/.test(itemId)) return res.status(400).json({ error: "itemId is required" });
    const record = await getPlanForItem(deps.redis, itemId);
    if (!record?.invoiceId) return res.status(404).json({ error: "No payment plan recorded for this row." });
    let voided;
    try {
      voided = await deps.stripeApi.post(`/invoices/${record.invoiceId}/void`, {});
    } catch (err) {
      console.error(`[plan/void] Item ${itemId}: void refused:`, err.message);
      return res.status(502).json({ error: err.message, invoiceId: record.invoiceId });
    }
    await deps.redis.del(REDIS_KEYS.plan(itemId));
    if (record.planId) await deps.redis.del(REDIS_KEYS.planByStripeId(record.planId));
    const cols = planColumns();
    try { await deps.monday.writeText(itemId, cols.status, `Payment plan VOIDED (invoice ${record.invoiceId}); nothing more is due.`); }
    catch (err) { console.warn(`[plan/void] Plan Status not written for ${itemId}: ${err.message}`); }
    console.log(`[plan/void] Item ${itemId}: invoice ${record.invoiceId} voided (status ${voided?.status})`);
    return res.json({ ok: true, itemId, invoiceId: record.invoiceId, status: voided?.status });
  });
}

module.exports = {
  registerVoidRoute,
  registerSetupRoute,
  enabled,
  webhookSecretOk,
  getPlanForItem,
  createPlan,
  recordPlanEvent,
  registerStripeWebhook,
  registerMondayWebhook,
};
