// ─── RingCentral SMS Integration ───
// Authenticates via JWT grant, sends SMS to patients with payment links.
// Access token is cached in memory and refreshed when expired.

const RC_SERVER = process.env.RC_SERVER || "https://platform.ringcentral.com";
const RC_CLIENT_ID = process.env.RC_CLIENT_ID;
const RC_CLIENT_SECRET = process.env.RC_CLIENT_SECRET;
const RC_JWT = process.env.RC_JWT;
const RC_FROM_NUMBER = process.env.RC_FROM_NUMBER || "+13475037148";

let cachedToken = null;
let tokenExpiresAt = 0;

async function getAccessToken() {
  // Return cached token if still valid (with 60s buffer)
  if (cachedToken && Date.now() < tokenExpiresAt - 60_000) {
    return cachedToken;
  }

  const credentials = Buffer.from(`${RC_CLIENT_ID}:${RC_CLIENT_SECRET}`).toString("base64");

  const res = await fetch(`${RC_SERVER}/restapi/oauth/token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: `Basic ${credentials}`,
    },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: RC_JWT,
    }),
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`RC auth failed (${res.status}): ${err}`);
  }

  const data = await res.json();
  cachedToken = data.access_token;
  tokenExpiresAt = Date.now() + data.expires_in * 1000;

  console.log("[ringcentral] Access token refreshed");
  return cachedToken;
}

// ─── Normalize phone to E.164 (+1XXXXXXXXXX) ───

function normalizePhone(raw) {
  if (!raw) return null;
  // Strip everything except digits
  const digits = raw.replace(/\D/g, "");
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  if (digits.startsWith("+")) return raw.replace(/[^\d+]/g, "");
  return null;
}

// ─── Send SMS ───

async function sendSMS(toNumber, messageText) {
  const to = normalizePhone(toNumber);
  if (!to) throw new Error(`Invalid phone number: ${toNumber}`);

  if (!RC_CLIENT_ID || !RC_JWT) {
    throw new Error("RingCentral credentials not configured");
  }

  const token = await getAccessToken();

  const res = await fetch(`${RC_SERVER}/restapi/v1.0/account/~/extension/~/sms`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      from: { phoneNumber: normalizePhone(RC_FROM_NUMBER) },
      to: [{ phoneNumber: to }],
      text: messageText,
    }),
  });

  if (!res.ok) {
    const err = await res.text();
    // If token expired mid-request, clear cache and throw
    if (res.status === 401) {
      cachedToken = null;
      tokenExpiresAt = 0;
    }
    throw new Error(`RC SMS failed (${res.status}): ${err}`);
  }

  const data = await res.json();
  console.log(`[ringcentral] SMS sent to ${to} (messageId: ${data.id})`);
  return data;
}

// ─── Build payment text message ───

function buildPaymentMessage(patientName, paymentLink, amount) {
  const firstName = patientName.split(/[\s,]+/)[0];
  const amountStr = amount ? ` of $${parseFloat(amount).toFixed(2)}` : "";
  return [
    `Hi ${firstName}, this is Medically Modern. Your insurance has processed your claim and there is a remaining balance. View your statement below.`,
    ``,
    `${paymentLink}`,
    ``,
    `Feel free to text us with any questions!`,
  ].join("\n");
}

/**
 * The cash pay text.
 *
 * ⚠️ **Mirrors `buildPaymentMessage` deliberately** (Josh, 2026-09-22: *"the
 * text should mirror what coins form does"*) — same greeting, same "this is
 * Medically Modern", same blank line, same bare link alone on its own line,
 * same "Feel free to text us with any questions!" closing line (Brandon,
 * 2026-09-25). A patient who has had one of these before should not be able to
 * tell the two apart, and the link being alone on its line — nothing touching
 * it — is what makes it tappable in every SMS client. Only the REASON differs:
 * there is no insurance claim here, they are paying for the supplies up front.
 *
 * ⚠️ The amount is optional for the same reason it is in buildPaymentMessage —
 * a blank one degrades to "your order" rather than texting a patient "$NaN".
 */
function buildCashPayMessage(patientName, paymentLink, amount) {
  const firstName = String(patientName || "").split(/[\s,]+/)[0] || "there";
  const amountStr = amount ? `$${parseFloat(amount).toFixed(2)}` : "your order";
  return [
    `Hi ${firstName}, this is Medically Modern. Your diabetes supplies come to ${amountStr}. You can pay securely below.`,
    ``,
    `${paymentLink}`,
    ``,
    `Feel free to text us with any questions!`,
  ].join("\n");
}

function buildFollowUpMessage(patientName, paymentLink) {
  const firstName = patientName.split(/[\s,]+/)[0];
  return [
    `Hi ${firstName}, this is Medically Modern. This is a friendly reminder that you have an outstanding balance after your insurance processed your claim. View your statement below.`,
    ``,
    `${paymentLink}`,
    ``,
    `Feel free to text us with any questions!`,
  ].join("\n");
}

/**
 * The thank-you text, sent once a payment lands (coinsurance in full, the last
 * payment of a plan, or a cash pay order). Same shape as the other texts:
 * greeting, "this is Medically Modern", the link alone on its own line, the
 * questions line last.
 *
 * `receiptLink` is the patient's own pay link, which shows the FSA/HSA receipt
 * once the balance is paid. Cash pay has no receipt page, so it passes none and
 * the text drops that part. A blank amount degrades to "your payment" rather
 * than texting "$NaN".
 */
function buildThankYouMessage(patientName, amount, receiptLink) {
  const firstName = String(patientName || "").split(/[\s,]+/)[0] || "there";
  const n = parseFloat(amount);
  const paid = n > 0 ? `your payment of $${n.toFixed(2)}` : "your payment";
  const thanks = `Hi ${firstName}, this is Medically Modern. Thank you! We received ${paid}.`;
  if (!receiptLink) return [thanks, ``, `Feel free to text us with any questions!`].join("\n");
  return [
    `${thanks} You can download your receipt (for FSA/HSA) below.`,
    ``,
    `${receiptLink}`,
    ``,
    `Feel free to text us with any questions!`,
  ].join("\n");
}

// ─── Check message delivery status ───

async function getMessageStatus(messageId) {
  if (!messageId) return "Unknown";

  const token = await getAccessToken();

  const res = await fetch(`${RC_SERVER}/restapi/v1.0/account/~/extension/~/message-store/${messageId}`, {
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });

  if (!res.ok) {
    if (res.status === 401) {
      cachedToken = null;
      tokenExpiresAt = 0;
    }
    throw new Error(`RC status check failed (${res.status})`);
  }

  const data = await res.json();
  // messageStatus: "Queued", "Sent", "Delivered", "DeliveryFailed", "SendingFailed"
  return data.messageStatus || "Unknown";
}

module.exports = {
  sendSMS,
  normalizePhone,
  buildPaymentMessage,
  buildFollowUpMessage,
  buildCashPayMessage,
  buildThankYouMessage,
  getMessageStatus,
};
