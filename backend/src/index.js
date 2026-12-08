const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const { RedisStore } = require("rate-limit-redis");
const cookieParser = require("cookie-parser");
const PDFDocument = require("pdfkit");
const { verifyPaymentToken, generatePaymentToken, requireAuth, logout, COOKIE_OPTIONS } = require("./auth");
const { getPatientPaymentData, storePaymentLinkInMonday, recordPaymentInMonday, writeLongText } = require("./monday");
const { redis, getPaymentToken, getTokenForItem, markTokenPaid, isChargeProcessed, markChargeProcessed, logEvent } = require("./redis");
const { COMPANY, COLUMNS, SECONDARY_BOARD_ID, SEND_INVOICE_GROUP_ID } = require("./config");
const { sendSMS, buildPaymentMessage, buildFollowUpMessage } = require("./ringcentral");
const { enqueueSMS } = require("./smsQueue");
const { sendThankYou } = require("./thankYou");
const { sendCashPayThankYou } = require("./cashPay/thankYou");
const { getOrder: getCashPayOrder } = require("./cashPay/monday");
const cashPay = require("./cashPay");
const paymentPlan = require("./paymentPlan");
const planMonday = require("./paymentPlan/monday");
const { createStripeApi } = require("./paymentPlan/stripeApi");
const { createRedisWatch, withTimeout } = require("./redisWatch");
const { notify, ntfyConfigured } = require("./ntfy");
const { alertNow, onceEvery, retriedFailures, missingSettings, installCrashAlerts, safeError } = require("./alertWatch");

// A crash pushes one alert with its error, then exits 1 as before (alertWatch.js).
installCrashAlerts();
const alertOncePerHour = onceEvery();
const stripeRecordFailures = retriedFailures();

/* A payment Stripe took that we failed to record. Stripe retries the webhook (we answer 500), so: a warn on the
   first failure, an error if it is still failing (3 tries or an hour), an info once it records after all. */
function paymentRecordFailed({ key, kind, flow, itemId, chargeId, error }) {
  const level = stripeRecordFailures.failed(key);
  if (!level) return;
  alertNow({
    kind, level,
    what: level === "error" ? `${flow} payment still not recorded on Monday` : `${flow} payment not recorded on Monday (Stripe will retry)`,
    impact: "The patient was charged but Monday does not show it paid" + (flow === "cash pay" ? " (the order stays held at the ordering gate)." : " (they may be chased for a balance they paid)."),
    check: "Railway logs for coins-form-payment (the error), then the Stripe event's delivery attempts",
    detail: `Failed ${stripeRecordFailures.fails(key)} time(s). Error: ${safeError(error)}`,
    ids: { item: itemId, payment: chargeId }, tags: ["moneybag"],
  });
}
function paymentRecordOk({ key, flow, itemId, chargeId }) {
  if (!stripeRecordFailures.succeeded(key)) return;
  alertNow({
    kind: "payment-recorded-after-retry", level: "info",
    what: `${flow} payment recorded after a retry`,
    impact: "None now: Monday shows the payment.", check: "Nothing",
    ids: { item: itemId, payment: chargeId }, tags: ["white_check_mark"],
  });
}

const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);

const app = express();

// ─── Security headers ───
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      ...helmet.contentSecurityPolicy.getDefaultDirectives(),
      "script-src": ["'self'", "https://js.stripe.com"],
      "frame-src": ["'self'", "https://js.stripe.com", "https://hooks.stripe.com"],
      "style-src": ["'self'", "https:", "'unsafe-inline'"],
      "font-src": ["'self'", "https:", "data:"],
      "img-src": ["'self'", "data:", "https:"],
    },
  },
}));

// ─── CORS ───
const ALLOWED_ORIGINS = [
  "https://invoice.medicallymodern.com",
  "https://medically-modern.github.io",
  process.env.PAYMENT_URL,
  "http://localhost:5173",
  "http://localhost:8080",
].filter(Boolean);

app.use(cors({
  origin(origin, cb) {
    if (!origin) return cb(null, true);
    if (ALLOWED_ORIGINS.some((o) => origin.startsWith(o))) return cb(null, true);
    cb(new Error("Not allowed by CORS"));
  },
  credentials: true,
}));

// ═══════════════════════════════════════════════════════
// STRIPE WEBHOOK — raw body, BEFORE express.json()
// Handles: checkout.session.completed (Stripe Checkout)
// ═══════════════════════════════════════════════════════

app.post("/webhook/stripe", express.raw({ type: "application/json" }), async (req, res) => {
  const sig = req.headers["stripe-signature"];
  const endpointSecret = process.env.STRIPE_WEBHOOK_SECRET;

  let event;
  try {
    if (endpointSecret && sig) {
      event = stripe.webhooks.constructEvent(req.body, sig, endpointSecret);
    } else {
      event = JSON.parse(req.body.toString());
      console.log("[stripe] WARNING: No webhook secret — skipping signature verification");
    }
  } catch (err) {
    console.error("[stripe] Webhook signature verification failed:", err.message);
    // An attack, or a rotated signing secret (then every real payment is refused): once an hour.
    if (alertOncePerHour("stripe-signature")) {
      alertNow({
        kind: "stripe-signature-failed", level: "warn", what: "Stripe webhook refused: bad signature",
        impact: "If the signing secret was rotated, no payment is recorded on Monday until it matches; if it is a stranger, nothing.",
        check: "Stripe dashboard > Webhooks: failed deliveries to /webhook/stripe; STRIPE_WEBHOOK_SECRET on Railway (Josh)",
        detail: `Error: ${safeError(err)}`,
      });
    }
    return res.status(400).json({ error: "Webhook signature verification failed" });
  }

  console.log(`[stripe] Event received: ${event.type}`);

  if (event.type === "checkout.session.completed") {
    const session = event.data.object;

    /* ─── Cash pay: a different board, a different flow ───
       ⚠️ Branches on `metadata.service`, which both flows set on their own
       sessions, and returns BEFORE the pay-secondary path below. The two must
       never both run on one session: this one writes the New Order Board, that
       one writes Secondary Claims, and each would be writing the other's board
       with an item id that means nothing on it.
       ⚠️ A 500 here is deliberate — Stripe retries it. A payment we took and
       failed to record is the worst state this service has, because the
       ordering gate then holds an order the patient has already paid for. */
    if (session.metadata?.service === "cash-pay") {
      const failKey = `cash:${session.payment_intent || session.id}`;
      const ids = { key: failKey, kind: "cash-payment-not-recorded", flow: "cash pay", itemId: session.metadata?.itemId, chargeId: session.payment_intent || session.id };
      try {
        await cashPay.handleStripeSession(session);
      } catch (err) {
        console.error("[cash-pay] Error recording payment:", err.message);
        paymentRecordFailed({ ...ids, error: err });
        return res.status(500).json({ error: "Failed to record cash payment" });
      }
      paymentRecordOk(ids);
      sendCashPayThankYou(session, { redis, getOrder: getCashPayOrder }); // never rejects; not awaited
      return res.json({ received: true, service: "cash-pay" });
    }

    const itemId = session.metadata?.itemId;
    const paymentToken = session.metadata?.paymentToken;
    const chargeId = session.payment_intent; // PaymentIntent ID serves as charge ID

    if (!itemId) {
      console.warn("[stripe] checkout.session.completed but no itemId in metadata:", session.id);
      return res.json({ received: true });
    }

    // ─── Idempotency guard ───
    if (chargeId) {
      const alreadyProcessed = await isChargeProcessed(chargeId);
      if (alreadyProcessed) {
        console.log(`[stripe] Duplicate webhook for charge ${chargeId} — skipping`);
        return res.json({ received: true, duplicate: true });
      }
    }

    const amountPaid = (session.amount_total || 0) / 100; // cents → dollars
    // Email the patient entered at Stripe Checkout (collected by default), so it's
    // already on the session object — no extra Stripe API call needed at write-time.
    const customerEmail = session.customer_details?.email || null;

    try {
      // Write to Monday: amount, date, charge ID, email, status → "Review"
      await recordPaymentInMonday(itemId, {
        amount: amountPaid,
        stripeChargeId: chargeId || session.id,
        email: customerEmail,
      });

      // Mark token as paid in Redis
      if (paymentToken) {
        await markTokenPaid(paymentToken, {
          stripeSessionId: session.id,
          stripeChargeId: chargeId,
          paidAmount: amountPaid,
        });
      }

      // Mark charge as processed (idempotency)
      if (chargeId) {
        await markChargeProcessed(chargeId, itemId);
      }

      console.log(`[stripe] Payment recorded for item ${itemId}: $${amountPaid}`);
      // The thank-you text: after the payment is recorded, never rejects, not awaited (./thankYou.js).
      sendThankYou({ itemId, amount: amountPaid, paymentToken }, { redis, getPatientPaymentData, getTokenForItem, enqueueSMS });
      paymentRecordOk({ key: `pay:${chargeId || session.id}`, kind: "payment-not-recorded", flow: "coinsurance", itemId, chargeId: chargeId || session.id });
    } catch (err) {
      console.error("[stripe] Error recording payment:", err.message);
      paymentRecordFailed({ key: `pay:${chargeId || session.id}`, kind: "payment-not-recorded", flow: "coinsurance", itemId, chargeId: chargeId || session.id, error: err });
      // Return 500 so Stripe retries
      return res.status(500).json({ error: "Failed to record payment" });
    }
  }

  // Also handle payment_intent.payment_failed for logging
  if (event.type === "payment_intent.payment_failed") {
    const pi = event.data.object;
    const itemId = pi.metadata?.itemId;
    if (itemId) {
      console.warn(`[stripe] Payment failed for item ${itemId}: ${pi.last_payment_error?.message}`);
    }
  }

  res.json({ received: true });
});

// ─── Payment plans (./paymentPlan): Stripe's installment events. OFF unless
// PAYMENT_PLANS=1. Its own raw-body route and signing secret, so it sits up
// here with the other Stripe webhook, above express.json(). ───
const planDeps = {
  redis, monday: planMonday, stripeApi: createStripeApi(), enqueueSMS,
  // The thank-you text when the LAST payment of a plan lands (./thankYou.js).
  thankYou: (args) => sendThankYou(args, { redis, getPatientPaymentData, getTokenForItem, enqueueSMS }),
};
paymentPlan.registerStripeWebhook(app, { express, stripeWebhooks: stripe.webhooks, deps: planDeps });

app.use(express.json());
app.use(cookieParser());
app.set("trust proxy", 1);

// ─── Health check ───
// ABOVE `app.use(globalLimiter)` on purpose: that limiter keeps its counts in
// Redis, so with Redis down every route behind it hangs or 500s, /health
// included, and the one route meant to say "Redis is down" couldn't answer
// (2026-10-21: it timed out for 60 s while the Stripe webhook, mounted above
// the limiter, answered in half a second). Its ping is bounded too. It stays
// 200 either way and says the state in the body, so a deploy health check
// never holds a release back over Redis; the watchdog's alert is the alarm.
const redisWatch = createRedisWatch({ ping: () => redis.ping(), notify });
app.get("/health", async (req, res) => {
  let redisOk = false;
  try { await withTimeout(redis.ping(), 2000); redisOk = true; } catch { redisOk = false; }
  const w = redisWatch.state;
  res.json({
    status: redisOk ? "ok" : "degraded",
    service: "pay-secondary",
    redis: redisOk ? "connected" : "disconnected",
    redisDownSince: w.downSince ? new Date(w.downSince).toISOString() : null,
    alerts: ntfyConfigured(),
    stripe: !!process.env.STRIPE_SECRET_KEY,
    friday: require("./cashPay/monday").fridayForward.status(),
    // the Friday read shadow (src/fridayShadow.js, one instance in src/friday.js): on or off and why, and its counts
    friday_shadow: require("./friday").fridayShadow.health(),
    timestamp: new Date().toISOString(),
  });
});

// ─── Rate limiters ───
const redisStore = (prefix) => new RedisStore({ sendCommand: (...args) => redis.call(...args), prefix: `rl:payment:${prefix}:` });
const globalLimiter = rateLimit({ windowMs: 60_000, max: 60, standardHeaders: true, legacyHeaders: false, store: redisStore("global") });
const authLimiter = rateLimit({ windowMs: 60_000, max: 10, standardHeaders: true, legacyHeaders: false, store: redisStore("auth") });
const apiLimiter = rateLimit({ windowMs: 60_000, max: 30, standardHeaders: true, legacyHeaders: false, store: redisStore("api") });

app.use(globalLimiter);

/* ⚠️ Mounted HERE, and the position is both halves of it: after
   `express.json()` because the route reads a JSON body, and after
   `app.use(globalLimiter)` because an endpoint that mints Stripe payment links
   must not be the one route in this service that skips rate limiting. Its own
   limiter is tighter again — a rep presses Generate once per order, so ten a
   minute is already far more than the real thing.
   (The Stripe webhook is the one that must stay ABOVE `express.json()`: it
   needs the raw body to verify a signature — CLAUDE.md §6.) */
const cashPayLimiter = rateLimit({
  windowMs: 60_000, max: 10, standardHeaders: true, legacyHeaders: false,
  store: redisStore("cash-pay"),
});
cashPay.register(app, { stripe, limiter: cashPayLimiter });
// The monday side of payment plans: Send Invoice → "Payment plan" creates one.
paymentPlan.registerMondayWebhook(app, { deps: planDeps });
paymentPlan.registerSetupRoute(app, { deps: planDeps });
paymentPlan.registerVoidRoute(app, { deps: planDeps });

// ═══════════════════════════════════════════════════════
// AUTH ROUTES
// ═══════════════════════════════════════════════════════

app.get("/auth/verify/:token", authLimiter, async (req, res) => {
  try {
    const { token } = req.params;
    const result = await verifyPaymentToken(token);
    if (result.error) {
      return res.status(result.status).json({ error: result.error });
    }
    res.cookie("session", result.jwt, COOKIE_OPTIONS);
    res.json({ success: true, itemId: result.itemId, token: result.jwt, isPaid: result.isPaid });
  } catch (err) {
    console.error("[auth] Error verifying payment token:", err.message);
    res.status(500).json({ error: "Something went wrong. Please try again." });
  }
});

app.get("/auth/check", requireAuth, (req, res) => {
  res.json({ authenticated: true, itemId: req.itemId });
});

app.post("/auth/logout", requireAuth, async (req, res) => {
  try {
    const jwt = require("jsonwebtoken");
    const sessionToken = req.cookies?.session || req.headers.authorization?.slice(7);
    const decoded = jwt.decode(sessionToken);
    if (decoded?.jti && decoded?.exp) {
      await logout(decoded.jti, decoded.exp);
    }
    res.clearCookie("session", { ...COOKIE_OPTIONS, maxAge: 0 });
    res.json({ success: true });
  } catch (err) {
    console.error("[auth] Logout error:", err.message);
    res.clearCookie("session", { ...COOKIE_OPTIONS, maxAge: 0 });
    res.json({ success: true });
  }
});

// ═══════════════════════════════════════════════════════
// ADMIN ROUTES
// ═══════════════════════════════════════════════════════

// POST /admin/generate-token — Create payment link for a Monday item
// Accepts: { itemId } (Monday item ID from Secondary Claims Board)
app.post("/admin/generate-token", async (req, res) => {
  try {
    const apiKey = req.headers["x-api-key"];
    if (apiKey !== process.env.ADMIN_API_KEY) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    const { itemId } = req.body;
    if (!itemId) {
      return res.status(400).json({ error: "itemId required (Monday item ID from Secondary Claims Board)" });
    }

    // Verify item exists and get patient data
    const patientData = await getPatientPaymentData(String(itemId));
    if (!patientData) {
      return res.status(404).json({ error: "Item not found on Secondary Claims Board" });
    }

    if (patientData.totalPatientOwes <= 0) {
      return res.status(400).json({
        error: "No patient balance found",
        detail: "Subitems show $0 owed. Check that ERA line items have coinsurance/deductible amounts.",
      });
    }

    // Generate token (idempotent — returns existing if present)
    const token = await generatePaymentToken(String(itemId));
    const paymentUrl = process.env.PAYMENT_URL || "https://medically-modern.github.io/coins-form-payment";
    const link = `${paymentUrl}?token=${token}`;

    // Write token + link + sent date to Monday + set status
    await storePaymentLinkInMonday(String(itemId), token, link);
    console.log(`[admin] Payment token generated for item ${itemId} (${patientData.name})`);

    res.json({
      success: true,
      itemId: String(itemId),
      patientName: patientData.name,
      totalOwed: patientData.totalPatientOwes,
      link,
      token,
      expiresIn: "30 days",
    });
  } catch (err) {
    console.error("[admin] Error generating token:", err.message, err.stack);
    res.status(500).json({ error: "Failed to generate payment token" });
  }
});

// ═══════════════════════════════════════════════════════
// MONDAY WEBHOOK — auto-generate pay link on "Send Invoice"
// ═══════════════════════════════════════════════════════
//
// Monday automation: "When item moves to Send Invoice group → send webhook"
// Payload contains event.pulseId (item ID). We generate the token
// and write it back to the Monday item columns.

app.post("/webhook/monday", async (req, res) => {
  // ─── Monday challenge handshake ───
  if (req.body.challenge) {
    console.log("[monday-wh] Challenge received");
    return res.json({ challenge: req.body.challenge });
  }

  // ─── Validate webhook secret (optional but recommended) ───
  const webhookSecret = process.env.MONDAY_WEBHOOK_SECRET;
  if (webhookSecret) {
    const authHeader = req.headers.authorization;
    if (authHeader !== webhookSecret) {
      console.warn("[monday-wh] Invalid webhook secret");
      return res.status(401).json({ error: "Unauthorized" });
    }
  }

  const event = req.body.event;
  if (!event) {
    return res.status(400).json({ error: "No event in payload" });
  }

  const itemId = String(event.pulseId);
  const boardId = String(event.boardId || "");
  const groupId = event.groupId || event.destGroupId;

  console.log(`[monday-wh] Event received: item=${itemId} board=${boardId} group=${groupId}`);

  // ─── Guard: only process items on the correct board + group ───
  if (boardId && boardId !== SECONDARY_BOARD_ID) {
    console.log(`[monday-wh] Ignoring — wrong board (${boardId})`);
    return res.json({ ok: true, skipped: true, reason: "wrong board" });
  }

  if (groupId && groupId !== SEND_INVOICE_GROUP_ID) {
    console.log(`[monday-wh] Ignoring — wrong group (${groupId})`);
    return res.json({ ok: true, skipped: true, reason: "wrong group" });
  }

  if (!itemId || itemId === "undefined") {
    return res.status(400).json({ error: "Missing pulseId" });
  }

  try {
    // ─── Idempotent: if token exists, ensure Monday has the link and return it ───
    const existingToken = await getTokenForItem(itemId);
    if (existingToken) {
      const paymentUrl = process.env.PAYMENT_URL || "https://invoice.medicallymodern.com";
      const link = `${paymentUrl}?token=${existingToken}`;
      await storePaymentLinkInMonday(itemId, existingToken, link);
      console.log(`[monday-wh] Item ${itemId} already has a token — wrote link to Monday`);
      return res.json({ ok: true, itemId, link, reason: "existing token synced" });
    }

    // ─── Verify item exists and has a balance ───
    const patientData = await getPatientPaymentData(itemId);
    if (!patientData) {
      console.warn(`[monday-wh] Item ${itemId} not found on board`);
      return res.status(404).json({ error: "Item not found" });
    }

    if (patientData.totalPatientOwes <= 0) {
      console.warn(`[monday-wh] Item ${itemId} (${patientData.name}) has $0 balance — skipping`);
      return res.json({ ok: true, skipped: true, reason: "zero balance" });
    }

    // ─── Generate token + write to Monday ───
    const token = await generatePaymentToken(itemId);
    const paymentUrl = process.env.PAYMENT_URL || "https://medically-modern.github.io/coins-form-payment";
    const link = `${paymentUrl}?token=${token}`;

    await storePaymentLinkInMonday(itemId, token, link);

    console.log(`[monday-wh] Payment link generated for item ${itemId} (${patientData.name}): $${patientData.totalPatientOwes}`);

    res.json({
      ok: true,
      itemId,
      patientName: patientData.name,
      totalOwed: patientData.totalPatientOwes,
      link,
    });
  } catch (err) {
    console.error(`[monday-wh] Error processing item ${itemId}:`, err.message, err.stack);
    // Answered 200, so Monday never resends it: this row has no pay link until someone re-fires it.
    if (alertOncePerHour(`pay-link:${itemId}`)) {
      alertNow({
        kind: "pay-link-not-made", level: "error", what: "pay link not made for a Send Invoice row",
        impact: "This row has no pay link and Monday will not resend the webhook; no text can go out for it.",
        check: "Railway logs for coins-form-payment (the error) and GET /health (redis); then move the row out of Send Invoice and back in",
        detail: `Error: ${safeError(err)}`, ids: { item: itemId }, tags: ["warning"],
      });
    }
    // Return 200 so Monday doesn't retry endlessly — log the error
    res.json({ ok: false, error: err.message });
  }
});

// ═══════════════════════════════════════════════════════
// MONDAY WEBHOOK — send payment text via RingCentral
// ═══════════════════════════════════════════════════════
//
// Monday automations:
//   1. "When Secondary Status changes to 'Sent to Patient'" → initial text
//   2. "When Secondary Status changes to 'Follow Up'" → follow-up reminder
// Looks up item → gets phone + pay link → sends SMS via RingCentral.

app.post("/webhook/monday/send-text", async (req, res) => {
  // ─── Monday challenge handshake ───
  if (req.body.challenge) {
    console.log("[send-text] Challenge received");
    return res.json({ challenge: req.body.challenge });
  }

  const event = req.body.event;
  if (!event) {
    return res.status(400).json({ error: "No event in payload" });
  }

  const itemId = String(event.pulseId);
  console.log(`[send-text] Event received: item=${itemId}`);

  if (!itemId || itemId === "undefined") {
    return res.status(400).json({ error: "Missing pulseId" });
  }

  try {
    // ─── Detect status type from event payload ───
    // Monday sends status changes in various formats depending on automation type
    const statusLabel = event.value?.label?.text
      || event.value?.label
      || event.columnValues?.[COLUMNS.SECONDARY_STATUS]?.label?.text
      || event.columnValues?.[COLUMNS.SECONDARY_STATUS]?.label
      || "";
    console.log(`[send-text] Status label detected: "${statusLabel}" (raw value: ${JSON.stringify(event.value)})`);
    const isFollowUp = typeof statusLabel === "string" && /follow[\s-]?up/i.test(statusLabel);
    const textType = isFollowUp ? "followup" : "initial";

    // ─── Idempotent: only for initial texts. Follow-ups can resend freely. ───
    if (!isFollowUp) {
      const smsSentKey = `pay-secondary:sms-sent:${itemId}:initial`;
      const alreadySent = await redis.get(smsSentKey);
      if (alreadySent) {
        console.log(`[send-text] Item ${itemId} already sent initial text — skipping`);
        return res.json({ ok: true, skipped: true, reason: "initial already sent" });
      }
    }

    // ─── Get patient data ───
    const patientData = await getPatientPaymentData(itemId);
    if (!patientData) {
      console.warn(`[send-text] Item ${itemId} not found`);
      return res.status(404).json({ error: "Item not found" });
    }

    // ─── TEST GUARD: controlled by SMS_LIVE env var ───
    // SMS_LIVE=true → sends to all patients
    // SMS_LIVE unset or anything else → only sends to items with [TEST] in name
    const smsLive = process.env.SMS_LIVE === "true";
    if (!smsLive && !patientData.name.includes("[TEST]")) {
      console.log(`[send-text] Item ${itemId} (${patientData.name}) skipped — SMS_LIVE is off and name missing [TEST]`);
      return res.json({ ok: true, skipped: true, reason: "SMS_LIVE is off — only [TEST] patients receive texts" });
    }

    // ─── Validate phone + pay link ───
    if (!patientData.phone) {
      console.warn(`[send-text] Item ${itemId} (${patientData.name}) has no phone number`);
      return res.json({ ok: false, error: "No phone number on file" });
    }

    // Look up existing token to build the link
    const token = await getTokenForItem(itemId);
    if (!token) {
      console.warn(`[send-text] Item ${itemId} has no payment token — generate link first`);
      return res.json({ ok: false, error: "No payment link generated yet" });
    }

    const paymentUrl = process.env.PAYMENT_URL || "https://medically-modern.github.io/coins-form-payment";
    const link = `${paymentUrl}?token=${token}`;

    // ─── Build message and enqueue ───
    const message = isFollowUp
      ? buildFollowUpMessage(patientData.name, link)
      : buildPaymentMessage(patientData.name, link, patientData.totalPatientOwes);

    await enqueueSMS({
      itemId,
      phone: patientData.phone,
      message,
      patientName: patientData.name,
      paymentToken: token,
      textType,
    });

    console.log(`[send-text] ${textType} text queued for item ${itemId} (${patientData.name})`);

    res.json({
      ok: true,
      itemId,
      patientName: patientData.name,
    });
  } catch (err) {
    console.error(`[send-text] Error for item ${itemId}:`, err.message, err.stack);
    // Answered 200, so Monday never resends it: the payment text was not queued.
    if (alertOncePerHour(`send-text:${itemId}`)) {
      alertNow({
        kind: "payment-text-not-sent", level: "error", what: "payment text not queued",
        impact: "The patient was not texted their pay link (or follow-up); Monday will not resend the webhook.",
        check: "Railway logs for coins-form-payment (the error), GET /health (redis), then the row's SMS Status",
        detail: `Error: ${safeError(err)}`, ids: { item: itemId }, tags: ["warning"],
      });
    }
    res.json({ ok: false, error: err.message });
  }
});

// ═══════════════════════════════════════════════════════
// PATIENT API ROUTES (all require auth)
// ═══════════════════════════════════════════════════════

// GET /api/me — Patient-safe payment data (ERA breakdown + amounts)
app.get("/api/me", apiLimiter, requireAuth, async (req, res) => {
  try {
    const data = await getPatientPaymentData(req.itemId);
    if (!data) {
      return res.status(404).json({ error: "Patient not found" });
    }
    /* A claim on a payment plan is paid only when the plan is: Patient Paid
       Amount holds the running total, so `paidAmount > 0` would read a first
       installment as the whole balance. The charge id is written only when the
       last installment lands. */
    const plan = await paymentPlan.getPlanForItem(redis, req.itemId).catch(() => null);
    if (plan) data.isPaid = !!data.stripeChargeId;
    // Strip internal fields
    const { itemId, payLinkUrl, ...safeData } = data;
    res.json(safeData);
  } catch (err) {
    console.error("[api] Error fetching patient data:", err.message);
    res.status(500).json({ error: "Unable to load your data. Please try again." });
  }
});

// POST /api/create-checkout-session — Stripe Checkout (hosted)
app.post("/api/create-checkout-session", apiLimiter, requireAuth, async (req, res) => {
  try {
    const data = await getPatientPaymentData(req.itemId);
    if (!data) {
      return res.status(404).json({ error: "Patient not found" });
    }

    /* ⚠️ A claim on a payment plan is NEVER paid in full from here: the Pay
       button sends the patient to the plan's own Stripe page, so the old
       pay-in-full link can't charge the whole balance on top of the plan. */
    const plan = await paymentPlan.getPlanForItem(redis, req.itemId).catch(() => null);
    if (plan) {
      if (data.stripeChargeId) return res.status(400).json({ error: "This balance has already been paid." });
      if (!plan.url) return res.status(409).json({ error: "Your payment plan is being set up. Please use the link we texted you." });
      return res.json({ checkoutUrl: plan.url, paymentPlan: true });
    }

    if (data.isPaid) {
      return res.status(400).json({ error: "This balance has already been paid." });
    }

    if (data.totalPatientOwes <= 0) {
      return res.status(400).json({ error: "No balance owed." });
    }

    const amountCents = Math.round(data.totalPatientOwes * 100);
    const paymentUrl = process.env.PAYMENT_URL || "https://medically-modern.github.io/coins-form-payment";

    const session = await stripe.checkout.sessions.create({
      payment_method_types: ["card"],
      mode: "payment",
      line_items: [{
        price_data: {
          currency: "usd",
          product_data: {
            name: data.name,
            description: data.dos ? `Date of Service: ${data.dos}` : undefined,
          },
          unit_amount: amountCents,
        },
        quantity: 1,
      }],
      metadata: {
        itemId: req.itemId,
        paymentToken: req.paymentToken,
        patientName: data.name,
        dos: data.dos,
        service: "pay-secondary",
      },
      payment_intent_data: {
        metadata: {
          itemId: req.itemId,
          patientName: data.name,
          service: "pay-secondary",
        },
        statement_descriptor: "MID-ISLAND MEDICAL",
      },
      customer_email: undefined, // Patient pays via text link, no email required
      success_url: `${paymentUrl}?token=${req.paymentToken}&status=success`,
      cancel_url: `${paymentUrl}?token=${req.paymentToken}`,
    });

    await logEvent(req.paymentToken, "checkout_session_created", {
      sessionId: session.id,
      amount: data.totalPatientOwes,
    });

    console.log(`[stripe] Checkout session created for item ${req.itemId}: $${data.totalPatientOwes} (${session.id})`);

    res.json({ checkoutUrl: session.url, sessionId: session.id });
  } catch (err) {
    console.error("[stripe] Error creating checkout session:", err.message);
    // The patient is on the page and cannot pay: once an hour (a Stripe outage would fail every patient).
    if (alertOncePerHour("checkout-failed")) {
      alertNow({
        kind: "checkout-failed", level: "error", what: "a patient could not start a payment",
        impact: "Patients pressing Pay get an error; nothing is charged. They may not come back.",
        check: "Railway logs for coins-form-payment (the error), then Stripe's status page",
        detail: `Error: ${safeError(err)}`, ids: { item: req.itemId }, tags: ["warning"],
      });
    }
    res.status(500).json({ error: "Unable to initiate payment. Please try again." });
  }
});

// POST /api/send-message — Patient sends a question about their statement
app.post("/api/send-message", apiLimiter, requireAuth, async (req, res) => {
  try {
    const { message } = req.body;
    if (!message || typeof message !== "string" || !message.trim()) {
      return res.status(400).json({ error: "Message is required." });
    }

    const trimmed = message.trim().slice(0, 2000); // cap length
    const timestamp = new Date().toISOString().split("T")[0];
    const formatted = `[${timestamp}] ${trimmed}`;

    await writeLongText(req.itemId, COLUMNS.PATIENT_MESSAGE, formatted);

    await logEvent(req.paymentToken, "patient_message_sent", {
      itemId: req.itemId,
      messageLength: trimmed.length,
    });

    console.log(`[api] Patient message saved for item ${req.itemId} (${trimmed.length} chars)`);
    res.json({ success: true });
  } catch (err) {
    console.error("[api] Error saving patient message:", err.message);
    if (alertOncePerHour("patient-message")) {
      alertNow({
        kind: "patient-message-not-saved", level: "warn", what: "a patient's question was not saved to Monday",
        impact: "The patient was told to try again; if they don't, nobody sees their question.",
        check: "Railway logs for coins-form-payment (the error), then Monday's status",
        detail: `Error: ${safeError(err)}`, ids: { item: req.itemId },
      });
    }
    res.status(500).json({ error: "Unable to send message. Please try again." });
  }
});

// GET /api/receipt — Generate FSA/HSA-suitable PDF receipt
app.get("/api/receipt", apiLimiter, requireAuth, async (req, res) => {
  try {
    const data = await getPatientPaymentData(req.itemId);
    if (!data) {
      return res.status(404).json({ error: "Patient not found" });
    }

    if (!data.isPaid) {
      return res.status(400).json({ error: "No payment has been recorded for this balance." });
    }

    // Fetch payment method details from Stripe
    let paymentMethodSummary = "Card";
    try {
      if (data.stripeChargeId && data.stripeChargeId.startsWith("pi_")) {
        const pi = await stripe.paymentIntents.retrieve(data.stripeChargeId, {
          expand: ["payment_method"],
        });
        if (pi.payment_method?.card) {
          const card = pi.payment_method.card;
          const brand = (card.brand || "Card").charAt(0).toUpperCase() + (card.brand || "card").slice(1);
          paymentMethodSummary = `${brand} ending in ${card.last4}`;
        }
      }
    } catch (stripeErr) {
      console.warn("[receipt] Could not fetch payment method from Stripe:", stripeErr.message);
    }

    // Generate receipt number: REC-<itemId last 6>-<date YYMMDD>
    const paidDateStr = data.paidDate || new Date().toISOString().split("T")[0];
    const dateCompact = paidDateStr.replace(/-/g, "").slice(2); // YYMMDD
    const receiptNumber = `REC-${String(req.itemId).slice(-6)}-${dateCompact}`;

    // Generate PDF
    const doc = new PDFDocument({ size: "LETTER", margin: 50 });

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="receipt-${data.name.replace(/\s+/g, "-")}-${data.dos || "payment"}.pdf"`);
    doc.pipe(res);

    // ─── Company Header ───
    doc.fontSize(15).font("Helvetica-Bold").text(COMPANY.name, { align: "center" });
    doc.fontSize(10).font("Helvetica").text(COMPANY.address, { align: "center" });
    doc.text(`Supplier NPI: ${COMPANY.npi}  \u00b7  Tax ID: ${COMPANY.taxId}`, { align: "center" });
    doc.moveDown(1.5);

    // ─── Title + Receipt Number ───
    doc.fontSize(18).font("Helvetica-Bold").text("PATIENT RECEIPT", { align: "center" });
    doc.fontSize(10).font("Helvetica").text(`Receipt #: ${receiptNumber}`, { align: "center" });
    doc.moveDown(1.5);

    // ─── Patient & Claim Info (two-column layout) ───
    const infoTop = doc.y;
    const leftCol = 60;
    const rightCol = 320;

    doc.fontSize(10).font("Helvetica-Bold").text("Patient:", leftCol, infoTop);
    doc.font("Helvetica").text(data.name, leftCol + 55, infoTop);

    doc.font("Helvetica-Bold").text("Date of Service:", leftCol, infoTop + 18);
    doc.font("Helvetica").text(data.dos || "N/A", leftCol + 100, infoTop + 18);

    doc.font("Helvetica-Bold").text("Date Paid:", leftCol, infoTop + 36);
    doc.font("Helvetica").text(paidDateStr, leftCol + 68, infoTop + 36);

    // Right column
    doc.font("Helvetica-Bold").text("Primary Payor:", rightCol, infoTop);
    doc.font("Helvetica").text(data.primaryPayor || "N/A", rightCol + 90, infoTop);

    if (data.secondaryPayer) {
      doc.font("Helvetica-Bold").text("Secondary Payor:", rightCol, infoTop + 18);
      doc.font("Helvetica").text(data.secondaryPayer, rightCol + 105, infoTop + 18);
    }

    doc.font("Helvetica-Bold").text("Confirmation:", rightCol, infoTop + 36);
    doc.fontSize(8).font("Helvetica").text(data.stripeChargeId || "N/A", rightCol + 80, infoTop + 37);

    // ─── Ordering provider (row 4) — required for HSA/FSA substantiation ───
    const hasProvider = !!(data.doctorName || data.doctorNpi);
    if (hasProvider) {
      doc.fontSize(10);
      if (data.doctorName) {
        doc.font("Helvetica-Bold").text("Ordering Provider:", leftCol, infoTop + 54);
        doc.font("Helvetica").text(data.doctorName, leftCol + 100, infoTop + 54, { width: 145 });
      }
      if (data.doctorNpi) {
        doc.font("Helvetica-Bold").text("Provider NPI:", rightCol, infoTop + 54);
        doc.font("Helvetica").text(data.doctorNpi, rightCol + 80, infoTop + 54);
      }
    }

    doc.y = infoTop + (hasProvider ? 78 : 60);
    doc.moveDown(1);

    // ─── Divider ───
    doc.moveTo(50, doc.y).lineTo(562, doc.y).stroke();
    doc.moveDown(0.8);

    // ─── Itemized Charges Header ───
    doc.fontSize(11).font("Helvetica-Bold").text("AMOUNT PAID BY PATIENT AFTER INSURANCE", leftCol);
    doc.moveDown(0.6);

    // Column headers
    const tableLeft = 60;
    const tableRight = 540;
    const amountCol = 470;
    doc.fontSize(9).font("Helvetica-Bold");
    doc.text("Item", tableLeft, doc.y);
    doc.text("HCPCS", 280, doc.y);
    doc.text("Amount", amountCol, doc.y);
    doc.moveDown(0.3);
    doc.moveTo(tableLeft, doc.y).lineTo(tableRight, doc.y).lineWidth(0.5).stroke();
    doc.moveDown(0.4);

    // Line items
    doc.fontSize(10).font("Helvetica");
    for (const li of data.lineItems) {
      const modStr = li.modifiers ? ` ${li.modifiers}` : "";
      const y = doc.y;
      doc.text(li.name, tableLeft, y, { width: 210 });
      doc.text(`${li.hcpcCode}${modStr}`, 280, y, { width: 150 });
      doc.text(li.patientOwes > 0 ? `$${li.patientOwes.toFixed(2)}` : "$0.00", amountCol, y, { width: 70, align: "right" });
      doc.moveDown(0.3);
    }

    doc.moveDown(0.3);
    doc.moveTo(tableLeft, doc.y).lineTo(tableRight, doc.y).lineWidth(0.5).stroke();
    doc.moveDown(0.5);

    // ─── Total ───
    doc.fontSize(12).font("Helvetica-Bold");
    doc.text("TOTAL PAID", tableLeft, doc.y, { width: 400 });
    doc.fontSize(14).text(`$${data.paidAmount.toFixed(2)}`, amountCol - 20, doc.y - 16, { width: 90, align: "right" });
    doc.moveDown(1);

    // ─── Payment Method ───
    doc.fontSize(10).font("Helvetica-Bold").text("Payment Method:", tableLeft, doc.y);
    doc.font("Helvetica").text(paymentMethodSummary, tableLeft + 100, doc.y);
    doc.moveDown(2);

    // ─── Divider ───
    doc.moveTo(50, doc.y).lineTo(562, doc.y).lineWidth(0.5).stroke();
    doc.moveDown(1);

    // ─── FSA/HSA Notice ───
    doc.fontSize(9).font("Helvetica-Oblique")
      .text("This receipt is suitable for FSA / HSA reimbursement under IRS 213(d).", { align: "center" });
    doc.moveDown(0.5);
    doc.fontSize(8).font("Helvetica")
      .text(`Receipt #${receiptNumber}  \u00b7  Generated ${new Date().toISOString().split("T")[0]}`, { align: "center" });

    doc.end();
  } catch (err) {
    console.error("[receipt] Error generating PDF:", err.message);
    res.status(500).json({ error: "Unable to generate receipt." });
  }
});

// ─── Backward-compat: keep old stripe-config + create-payment-intent for any in-flight sessions ───
app.get("/api/stripe-config", apiLimiter, requireAuth, (req, res) => {
  res.json({ publishableKey: process.env.STRIPE_PUBLISHABLE_KEY });
});

// ─── Start server ───
const PORT = process.env.PORT || 3002;
app.listen(PORT, () => {
  console.log(`[pay-secondary] Payment API running on port ${PORT}`);
  if (!ntfyConfigured()) {
    console.error("[redis-watch] NTFY_URL / NTFY_TOPIC are not set: a Redis outage will NOT push an alert");
  }
  redisWatch.start();
  // Without these the service takes payments it cannot record, or cannot mint links / send texts at all.
  const missing = missingSettings();
  if (missing.length) {
    console.error(`[startup] Missing required settings: ${missing.join(", ")}`);
    alertNow({
      kind: "started-without-settings", level: "error", what: "started without required settings",
      impact: "Pay links, payments being recorded or texts fail until the variables are set.",
      check: "The Railway variables of coins-form-payment (names in the alert; Josh changes them)",
      detail: `Missing: ${missing.join(", ")}`,
    });
  }
});
