// ─── Payment plans: the pure rules ───
//
// Everything here is plain data in, plain data out, so it is tested without
// Stripe, monday or Redis (test/paymentPlanRules.test.js).

const { LIMITS } = require("./config");

/** The number of payments a rep typed, or null when it is not a usable count. */
function paymentsFromText(raw) {
  const t = String(raw ?? "").trim();
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  if (n < LIMITS.MIN_PAYMENTS || n > LIMITS.MAX_PAYMENTS) return null;
  return n;
}

/** A balance in dollars (a number from the row) as whole cents, or null. */
function balanceCents(dollars) {
  const n = Number(dollars);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n * 100);
}

/**
 * Why a plan can't be made for this row, or "" when it can.
 * `patient` is `transformToPaymentData`'s shape; `existingPlan` the stored record.
 */
/** A usable email address, or "" — Stripe refuses a send_invoice plan without one. */
function cleanEmail(raw) {
  const t = String(raw ?? "").trim();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(t) ? t : "";
}

function planRefusal({ patient, paymentsText, existingPlan, email }) {
  if (!patient) return "The claim row could not be read.";
  if (existingPlan) return "This claim already has a payment plan.";
  if (patient.isPaid) return "This balance is already paid.";
  if (balanceCents(patient.totalPatientOwes) === null) return "There is no balance owed on this claim.";
  if (paymentsFromText(paymentsText) === null) {
    return `Enter the number of payments (${LIMITS.MIN_PAYMENTS}–${LIMITS.MAX_PAYMENTS}) in Plan Payments first.`;
  }
  /* Josh, 2026-11-30: the patient's own email or no plan — never a company
     inbox. Stripe requires one on a send_invoice invoice and sends the
     installment reminders to it. */
  if (!cleanEmail(email)) return "Add the patient's email in Patient Stripe Email first.";
  return "";
}

/**
 * Split a total into `n` payments of whole cents. The remainder cents go on
 * the FIRST payments, one each, so the amounts differ by at most a cent and
 * always add up to the total exactly (Stripe requires fixed amounts to equal
 * the invoice's amount_due).
 */
function splitCents(totalCents, n) {
  const base = Math.floor(totalCents / n);
  const extra = totalCents - base * n;
  return Array.from({ length: n }, (_, i) => base + (i < extra ? 1 : 0));
}

/** The Eastern calendar day of an instant, as {y, m (1-12), d}. */
function etParts(now) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(now);
  const get = (t) => Number(parts.find((p) => p.type === t)?.value);
  return { y: get("year"), m: get("month"), d: get("day") };
}

/**
 * Unix seconds for each payment after the first: the same day of the month as
 * today (Eastern), k months on, clamped to the month's last day (Jan 31 → Feb
 * 28), at 17:00 UTC — midday Eastern, so the date reads the same in any US
 * timezone. The first payment is due the day the plan is made and is sent to
 * Stripe as "0 days from now", the form its guide uses for a deposit.
 */
function laterDueDates(n, now = new Date()) {
  const { y, m, d } = etParts(now);
  const out = [];
  for (let k = 1; k < n; k += 1) {
    const monthIndex = m - 1 + k;
    const yy = y + Math.floor(monthIndex / 12);
    const mm = monthIndex % 12;
    const lastDay = new Date(Date.UTC(yy, mm + 1, 0)).getUTCDate();
    out.push(Math.floor(Date.UTC(yy, mm, Math.min(d, lastDay), 17) / 1000));
  }
  return out;
}

/** Days from now until a unix-seconds instant, rounded up, at least 1. */
function daysUntil(unixSeconds, now = new Date()) {
  return Math.max(1, Math.ceil((unixSeconds * 1000 - now.getTime()) / 86_400_000));
}

/**
 * When the first payment falls due: 15 minutes after the plan is made, so it
 * is "today" and still in the future when Stripe receives it.
 */
function firstDueDate(now = new Date()) {
  return Math.floor(now.getTime() / 1000) + 15 * 60;
}

/**
 * The `schedule` for POST /v1/payment_plans: fixed amounts, every due date
 * ABSOLUTE. ⚠️ Stripe refuses a schedule that mixes absolute and relative due
 * dates ("The payment plan schedule cannot mix absolute and relative due
 * dates" — the second live test, 2026-11-30), so the first payment is not sent
 * as "0 days from now" the way its deposit example does.
 */
function scheduleParams(amounts, laterDates, firstDue) {
  return {
    type: "amounts_due",
    amounts_due: {
      amounts: amounts.map((amount, i) => ({
        type: "fixed_amount",
        fixed_amount: { amount, currency: "usd" },
        description: `Payment ${i + 1} of ${amounts.length}`,
        due_date: { type: "absolute", absolute: i === 0 ? firstDue : laterDates[i - 1] },
      })),
    },
  };
}

/**
 * Encode nested params the way Stripe's form API reads them:
 * `a[b][0][c]=1`. Undefined and null are left out; booleans become strings.
 */
function formEncode(obj, prefix = "", out = new URLSearchParams()) {
  for (const [k, v] of Object.entries(obj || {})) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (Array.isArray(v)) {
      v.forEach((item, i) => {
        if (item !== null && typeof item === "object") formEncode(item, `${key}[${i}]`, out);
        else if (item !== undefined && item !== null) out.append(`${key}[${i}]`, String(item));
      });
    } else if (typeof v === "object") {
      formEncode(v, key, out);
    } else {
      out.append(key, String(v));
    }
  }
  return out;
}

/**
 * A PaymentPlan's installments → what the board shows. Uses only the fields
 * Stripe's guide documents on each installment: due_date, amount_due,
 * amount_paid, amount_forgiven, status ("open" / "past_due" / "paid").
 */
function summarizePlan(plan) {
  const list = Array.isArray(plan?.installments) ? plan.installments : [];
  const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  let totalCents = 0;
  let paidCents = 0;
  let paidCount = 0;
  let pastDue = 0;
  let next = null;
  const sorted = [...list].sort((a, b) => n(a.due_date) - n(b.due_date));
  for (const inst of sorted) {
    const due = n(inst.amount_due);
    const paid = n(inst.amount_paid);
    const left = Math.max(0, due - paid - n(inst.amount_forgiven));
    totalCents += due;
    paidCents += paid;
    if (inst.status === "paid" || left === 0) paidCount += 1;
    if (inst.status === "past_due" && left > 0) pastDue += 1;
    if (!next && left > 0) next = { amountCents: left, dueDate: n(inst.due_date) || null };
  }
  return {
    count: sorted.length,
    paidCount,
    totalCents,
    paidCents,
    pastDue,
    next,
    complete: sorted.length > 0 && !next,
  };
}

const money = (cents) => `$${(cents / 100).toFixed(2)}`;

function etDayLabel(unixSeconds) {
  if (!unixSeconds) return "";
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", month: "short", day: "numeric", year: "numeric",
  }).format(new Date(unixSeconds * 1000));
}

/** The one line written to the row's Plan Status column. */
function statusLine(summary, url) {
  const head = summary.complete
    ? `Payment plan PAID IN FULL: ${money(summary.paidCents)} in ${summary.count} payments`
    : `Payment plan: ${summary.paidCount} of ${summary.count} paid (${money(summary.paidCents)} of ${money(summary.totalCents)})`;
  const parts = [head];
  if (summary.next) {
    const when = etDayLabel(summary.next.dueDate);
    parts.push(`next ${money(summary.next.amountCents)}${when ? ` due ${when}` : ""}`);
  }
  if (summary.pastDue) parts.push(`${summary.pastDue} PAST DUE`);
  if (url && !summary.complete) parts.push(url);
  return parts.join(" · ");
}

/** The text a patient gets when the plan is made. Mirrors buildPaymentMessage. */
function planMessage(patientName, url, amounts) {
  const firstName = String(patientName || "").split(/[\s,]+/)[0] || "there";
  const each = amounts.every((a) => a === amounts[0])
    ? `${amounts.length} payments of ${money(amounts[0])}`
    : `${amounts.length} monthly payments`;
  return [
    `Hi ${firstName}, this is Medically Modern. As discussed, your remaining balance is set up as ${each}, the first due today and the rest monthly. You can view and pay each payment below.`,
    ``,
    `${url}`,
    ``,
    `Feel free to text us with any questions!`,
  ].join("\n");
}

/** The reminder sent when Stripe says an installment is due. */
function planDueMessage(patientName, url, amountCents) {
  const firstName = String(patientName || "").split(/[\s,]+/)[0] || "there";
  return [
    `Hi ${firstName}, this is Medically Modern. A friendly reminder that your payment plan payment of ${money(amountCents)} is due today. You can pay it below.`,
    ``,
    `${url}`,
    ``,
    `Feel free to text us with any questions!`,
  ].join("\n");
}

module.exports = {
  cleanEmail,
  paymentsFromText,
  balanceCents,
  planRefusal,
  splitCents,
  firstDueDate,
  laterDueDates,
  daysUntil,
  scheduleParams,
  formEncode,
  summarizePlan,
  statusLine,
  planMessage,
  planDueMessage,
  money,
};
