// ─── Payment plans: Stripe calls ───
//
// ⚠️ Plain HTTPS, not the `stripe` npm client. This repo pins stripe-node ^14,
// which predates the Payment Plan API, and Stripe's guide sends every call in
// this flow (customer, invoice, invoice item, payment plan, finalize) with the
// preview API version header. One small client here keeps that header on all
// of them and leaves the pay-in-full and cash pay flows on the SDK untouched.

const { STRIPE_API, STRIPE_PREVIEW_VERSION } = require("./config");
const { formEncode } = require("./rules");

function createStripeApi({ key = process.env.STRIPE_SECRET_KEY, fetchImpl = fetch } = {}) {
  async function call(method, path, params) {
    if (!key) throw new Error("STRIPE_SECRET_KEY is not set");
    const body = params ? formEncode(params).toString() : undefined;
    const url = method === "GET" && body ? `${STRIPE_API}${path}?${body}` : `${STRIPE_API}${path}`;
    const res = await fetchImpl(url, {
      method,
      headers: {
        Authorization: `Basic ${Buffer.from(`${key}:`).toString("base64")}`,
        "Stripe-Version": STRIPE_PREVIEW_VERSION,
        ...(body && method !== "GET" ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
      },
      body: method === "GET" ? undefined : body,
    });
    let data = null;
    try { data = await res.json(); } catch { /* non-JSON answer */ }
    if (!res.ok) {
      const msg = data?.error?.message || `HTTP ${res.status}`;
      const err = new Error(`Stripe ${method} ${path}: ${msg}`);
      err.status = res.status;
      throw err;
    }
    return data;
  }
  return {
    post: (path, params) => call("POST", path, params),
    get: (path, params) => call("GET", path, params),
    del: (path) => call("DELETE", path),
  };
}

module.exports = { createStripeApi };
