// ─── Payment plans for a secondary-claims balance: configuration ───
//
// Josh, 2026-11-30: a patient who can't pay their balance at once is put on a
// Stripe invoice payment plan ("Request in multiple installments" in Stripe's
// invoice editor) instead of the pay-in-full link. A rep sets the row's Send
// Invoice column to "Payment plan"; this service creates the plan, texts the
// patient its Stripe link, and records every installment on the Secondary
// Claims row the way the pay-in-full link records its one payment.
//
// Read from Stripe's docs (docs.stripe.com/invoicing/payment-plans, 2026-11-30):
// a PUBLIC PREVIEW feature on the Payment Plan API, called with the preview
// API version below; `send_invoice` invoices only; Stripe never auto-charges an
// installment — the patient pays each one on the invoice's hosted page; events
// `payment_plan.installment_paid` / `.installment_due` / `.updated` carry the
// whole PaymentPlan with its `installments` array.

/** The API version Stripe's payment-plan guide sends with every call. */
const STRIPE_PREVIEW_VERSION = "2026-08-26.preview";
const STRIPE_API = "https://api.stripe.com/v1";

/** The Send Invoice status column and the label that starts a plan. */
const SEND_INVOICE_COLUMN = "color_mm3x6qe6";
const PLAN_TRIGGER_LABEL = "Payment plan";

/**
 * The two columns a plan needs on the Secondary Claims board. Configured, not
 * hard-coded, because they are created on the board as a separate, off-hours
 * step (Josh's rule for structural board changes); the route refuses to run
 * until both are set.
 *  - PLAN_PAYMENTS_COLUMN (number): how many payments, entered by the rep.
 *  - PLAN_STATUS_COLUMN (text): what the service writes back — the plan, what
 *    is paid, what is next, and the patient's plan link.
 */
function planColumns(env = process.env) {
  return {
    payments: String(env.PLAN_PAYMENTS_COLUMN || "").trim(),
    status: String(env.PLAN_STATUS_COLUMN || "").trim(),
  };
}

/** Fewer than 2 is just pay in full; Stripe's editor stops at 50. */
const LIMITS = { MIN_PAYMENTS: 2, MAX_PAYMENTS: 50 };

/** Stripe metadata `service`, beside the existing "pay-secondary" and "cash-pay". */
const PLAN_SERVICE = "pay-secondary-plan";

/** Redis keys. The plan record has no TTL: a plan runs for months. */
const REDIS_KEYS = {
  plan: (itemId) => `pay-secondary:plan:${itemId}`,
  planByStripeId: (planId) => `pay-secondary:plan-id:${planId}`,
  lock: (itemId) => `pay-secondary:plan-lock:${itemId}`,
  event: (eventId) => `pay-secondary:plan-event:${eventId}`,
  /* The Stripe endpoint's signing secret when the setup route made it (see
     index.js setupStripeWebhook); STRIPE_PLAN_WEBHOOK_SECRET wins if set. */
  stripeWebhookSecret: "pay-secondary:plan-stripe-whsec",
};

/** The events the plan endpoint listens for (Stripe's guide, 2026-11-30). */
const PLAN_EVENTS = [
  "payment_plan.installment_paid",
  "payment_plan.updated",
  "payment_plan.installment_due",
];

module.exports = {
  STRIPE_PREVIEW_VERSION,
  STRIPE_API,
  SEND_INVOICE_COLUMN,
  PLAN_TRIGGER_LABEL,
  planColumns,
  LIMITS,
  PLAN_SERVICE,
  REDIS_KEYS,
  PLAN_EVENTS,
};
