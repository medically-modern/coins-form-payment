// ─── The thank-you text for a paid cash pay order (New Order Board) ───
//
// ⚠️ Not smsQueue: that is bound to the Secondary Claims board and would write
// this order's SMS Status onto a claims row (CLAUDE.md §3). `ringcentral.sendSMS`
// is the board-agnostic sender, as the cash pay link text uses.
//
// ⚠️ It never throws: the payment is recorded before this runs, and a thrown
// error would 500 the Stripe webhook and re-run a payment that already landed.
// ⚠️ Once per order, by an atomic SET NX (Stripe retries webhooks).
// No receipt link: cash pay has no receipt page (CLAUDE.md §8, "Not built").

const { sendSMS, buildThankYouMessage } = require("../ringcentral");
const { alertNow, onceEvery, safeError } = require("../alertWatch");

const alertOnce = onceEvery();
const SENT_KEY = (itemId) => `cash-pay:thankyou:${itemId}`;
const KEEP_SECONDS = 86400 * 400;

/**
 * @param {object} session  the Stripe Checkout session (metadata.service === "cash-pay")
 * @param {object} deps     { redis, getOrder, sendSMS?, env? }
 * @returns {Promise<{sent:boolean, reason?:string}>}  never rejects
 */
async function sendCashPayThankYou(session, deps) {
  const { redis, getOrder, send = sendSMS, env = process.env } = deps;
  const id = String(session?.metadata?.itemId || "");
  if (session?.metadata?.service !== "cash-pay" || !id) return { sent: false, reason: "not a cash pay order" };
  try {
    const order = await getOrder(id);
    if (!order) return { sent: false, reason: "order not found" };
    if (env.SMS_LIVE !== "true" && !String(order.name).includes("[TEST]")) {
      return { sent: false, reason: "SMS_LIVE is off" };
    }
    if (!order.phone) return { sent: false, reason: "no phone" };

    const first = await redis.set(SENT_KEY(id), new Date().toISOString(), "EX", KEEP_SECONDS, "NX");
    if (first !== "OK") return { sent: false, reason: "already thanked" };

    const amount = session.amount_total ? (session.amount_total / 100).toFixed(2) : "";
    await send(order.phone, buildThankYouMessage(order.name, amount, null));
    console.log(`[cash-pay/thank-you] Sent for order ${id}`);
    return { sent: true };
  } catch (err) {
    console.error(`[cash-pay/thank-you] Not sent for order ${id}:`, err.message);
    if (alertOnce("cash-thank-you")) {
      alertNow({
        kind: "thank-you-text-not-sent", level: "warn", what: "cash pay thank-you text not sent",
        impact: "A patient who paid did not get the thank-you text. The payment itself is recorded. Others this hour are not alerted.",
        check: "Railway logs for coins-form-payment ([cash-pay/thank-you]); RingCentral sign-in (RC_*) if a 401/403",
        detail: `Error: ${safeError(err)}`, ids: { item: id },
      });
    }
    return { sent: false, reason: "error" };
  }
}

module.exports = { sendCashPayThankYou, SENT_KEY };
