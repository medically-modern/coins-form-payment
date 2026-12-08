// ─── The thank-you text, Secondary Claims board (coinsurance + payment plans) ───
//
// Sent once a balance is paid: a pay-in-full Checkout payment (/webhook/stripe)
// or the LAST payment of a plan (paymentPlan recordPlanEvent). Cash pay has its
// own in cashPay/thankYou.js: smsQueue below is bound to THIS board (CLAUDE.md §3).
//
// ⚠️ It never throws. The payment is already recorded when this runs, and a
// thrown error would make Stripe retry a webhook whose money part succeeded.
// A failure is an alert, never a 500.
//
// ⚠️ Once per row, ever: an atomic SET NX before queueing. A plan reports
// "complete" on more than one event (installment_paid and updated), and Stripe
// retries webhooks; a patient must not be thanked twice. If queueing then
// fails, the key stays and nothing resends: a missed thank-you beats a double.

const { buildThankYouMessage } = require("./ringcentral");
const { alertNow, onceEvery, safeError } = require("./alertWatch");

const alertOnce = onceEvery();
const SENT_KEY = (itemId) => `pay-secondary:thankyou:${itemId}`;
const KEEP_SECONDS = 86400 * 400;

/** The patient's pay link, which shows the receipt once paid: Redis first, else the row's Pay Link URL. */
function receiptLink({ token, patient, env }) {
  if (token) return `${env.PAYMENT_URL || "https://invoice.medicallymodern.com"}?token=${token}`;
  return patient?.payLinkUrl || null;
}

/**
 * @param {object} args  { itemId, amount (dollars), paymentToken? }
 * @param {object} deps  { redis, getPatientPaymentData, getTokenForItem, enqueueSMS, env? }
 * @returns {Promise<{sent:boolean, reason?:string}>}  never rejects
 */
async function sendThankYou({ itemId, amount, paymentToken }, deps) {
  const { redis, getPatientPaymentData, getTokenForItem, enqueueSMS, env = process.env } = deps;
  const id = String(itemId || "");
  if (!id) return { sent: false, reason: "no item" };
  try {
    const patient = await getPatientPaymentData(id);
    if (!patient) return { sent: false, reason: "row not found" };
    // Same guard as every other text from this service.
    if (env.SMS_LIVE !== "true" && !String(patient.name).includes("[TEST]")) {
      return { sent: false, reason: "SMS_LIVE is off" };
    }
    if (!patient.phone) return { sent: false, reason: "no phone" };

    const first = await redis.set(SENT_KEY(id), new Date().toISOString(), "EX", KEEP_SECONDS, "NX");
    if (first !== "OK") return { sent: false, reason: "already thanked" };

    const token = paymentToken || (await getTokenForItem(id).catch(() => null));
    await enqueueSMS({
      itemId: id,
      phone: patient.phone,
      patientName: patient.name,
      paymentToken: token || undefined,
      message: buildThankYouMessage(patient.name, amount, receiptLink({ token, patient, env })),
      textType: "thankyou",
    });
    console.log(`[thank-you] Queued for item ${id}`);
    return { sent: true };
  } catch (err) {
    console.error(`[thank-you] Not sent for item ${id}:`, err.message);
    if (alertOnce("thank-you")) {
      alertNow({
        kind: "thank-you-text-not-sent", level: "warn", what: "payment thank-you text not sent",
        impact: "A patient who paid did not get the thank-you text. The payment itself is recorded. Others this hour are not alerted.",
        check: "Railway logs for coins-form-payment ([thank-you]); RingCentral / Redis / Monday per the error",
        detail: `Error: ${safeError(err)}`, ids: { item: id },
      });
    }
    return { sent: false, reason: "error" };
  }
}

module.exports = { sendThankYou, SENT_KEY };
