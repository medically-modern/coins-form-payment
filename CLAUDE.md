# CLAUDE.md — coins-form-payment

The **patient coinsurance payment form** for **Medically Modern**, a diabetes-supplies / DME
provider. After a secondary claim adjudicates, the patient still owes a balance; this sends them a
link, shows the line items behind it, and **takes the payment through Stripe**.

**Monday is the database.** Redis holds tokens, sessions and the SMS queue only.

Everything here was read from this repo's own source. Re-verify against the code before trusting a
detail; nothing below is from memory.

---

## 1. ⚠️ This app takes real money

`POST /api/create-checkout-session` creates a Stripe Checkout session and `POST /webhook/stripe`
records the result on the patient's Monday item (`PATIENT_PAID_AMOUNT`, `PATIENT_PAID_DATE`,
`STRIPE_CHARGE_ID`). `GET /api/receipt` then renders a receipt PDF carrying the company's **NPI
and Tax ID** (`COMPANY` in `backend/src/config.js`).

**There are now TWO money paths, on two boards** — the coinsurance one above, and **cash pay**
(`backend/src/cashPay/`, §8), which mints a Stripe **Payment Link** for a patient with no
insurance and records the payment on the **New Order Board**. They share this service and the
Stripe account and nothing else; the Stripe webhook branches on `metadata.service`.

Treat every change to the amount shown, the amount charged, or the receipt as higher-stakes than
the code size suggests, and see §4 on what does and does not gate a change here.

---

## 2. Two halves, two hosts

| | Frontend | Backend |
|---|---|---|
| lives in | `src/` (+ `index.html`) | `backend/` |
| stack | Vite 5 + React 18 + TypeScript + Tailwind | Node + Express |
| served from | **GitHub Pages** at `invoice.medicallymodern.com` (`CNAME`) | **Railway**, `coins-form-payment-production.up.railway.app` |
| deployed by | `.github/workflows/deploy.yml` — builds and publishes `dist/` on every push to `main` | Railway |

`dist/` is **gitignored** — the workflow builds it fresh on every push, so what patients get is
always built from `src/`. A `dist/` in your working tree is your own local build and is not
tracked; don't hand-edit it expecting a change to ship.

The frontend reads `VITE_API_URL`, defaulting to the Railway URL above (`src/App.tsx`).

---

## 3. The boards

**TWO, and no file may reach both.** The coinsurance flow reads and writes **Secondary Claims
`18413019028`** through `backend/src/config.js` + `backend/src/monday.js`; the cash pay flow reads
and writes **New Order `18405457690`** through `backend/src/cashPay/config.js` +
`backend/src/cashPay/monday.js` (§8). The split is deliberate: `monday.js` hardcodes
`SECONDARY_BOARD_ID` into every write, which is right for what it does, and parameterising it
would put the order board one typo away from every coinsurance write.

⚠️ **A cross-board write is the live hazard here, not a theoretical one.** `smsQueue.enqueueSMS`
and `processQueue` write the Secondary board's SMS Status and Pay Link Sent Date using whatever
`itemId` they are handed — fed an order-board id they write the wrong board, and if an item with
that id happens to exist there they stamp a stranger's record. `cashPay/index.js` records this at
the point somebody would reach for it.

### Secondary Claims `18413019028`

Group **`group_mm3ba7x1`** ("Send Invoice"). Parent
columns are the patient, the claim and the payment; **subitems are the ERA line items**
(`SUBITEM_COLUMNS` — HCPC, modifiers, coinsurance, deductible, PR, copay). All IDs are in
`backend/src/config.js`, which is the contract.

✅ **`backend/.env.example`'s board comment was wrong and is fixed** (2026-09-22). It used to say
the Monday token was for "Subscription Board 18407459988" — a different repo's board entirely. It
now names both boards this service actually touches.

Two Monday webhooks drive it: `POST /webhook/monday` (mint a pay link) and
`POST /webhook/monday/send-text` (text it). Token TTL is **30 days**, JWT session 24h.

---

## 4. ⚠️ There is NO linter and NO typecheck script, and the tests cover ONE slice

`npm test` (`node --test`, no dependency added) runs **`backend/test/*.test.js`**, which today is
**the cash pay rules**, the Friday forward's wiring (§6) — the amounts, the refusals, the Stripe payload — plus one guard
(`noEstimator.test.js`, §5) that fails if an OOP estimator is ever ported back into `src/`. The
cash pay tests exist because that slice decides whether a patient is charged and for how much (§8).

Everywhere else:

- **`npm run build` is still the entire gate.** It will catch a type error or a syntax error and
  nothing else. A logic mistake in the coinsurance path, the receipt, the SMS queue or the auth
  layer ships.
- There is no equivalent of the 4,400-test suite that protects `command-center-test`. Verify
  behaviour by hand, and be correspondingly conservative — especially around §1.
- ⚠️ Adding a test is cheap now: drop a `backend/test/<thing>.test.js` in, no new dependency. The
  reason the cash pay slice has them and the rest does not is that it was written after this
  paragraph, not that the rest is safer.

---

## 5. There is NO OOP estimator in this repo any more — the Stedi backend owns every out-of-pocket number

**Removed 2026-10-07** in the OOP overhaul: `src/lib/oopEstimator.ts` (a hand-synced copy of the
rate table, zero-OOP payer set, Medicaid labels and deductible/coinsurance math),
`src/components/OopEstimateCard.tsx` (the card that was its only caller — never mounted, never in
the bundle) and `src/lib/types.ts` (the `Patient` interface only that card used). Deleting them
changed the built JS by **zero bytes**; they were dead code from the day they were ported.

**Where the numbers live now.** The Stedi backend (`medicallymodern1/stedi-monday-integration`,
Python, Railway) resolves benefits from the 271, applies every payer override / tier rule /
carve-out, holds the rate table, and writes the result to Monday. Frontends are **readers** of
those columns and contain no rate table, no zero-OOP set, no Medicaid label set and no
deductible/coinsurance arithmetic. The columns are on **Profile Send Off** `18406352652` (and
**Subscription Board - Updated** `18407459988`, same ids except where noted): the estimates
`text_bnf_first_wmon` (first order incl. monitor), `text_mm4tvsk6` (first order, no monitor) and
`text_mm4ttaa6` (recurring; `text_mm404p7d` on the Subscription board), with `text_bnf_oop_note`,
`text_bnf_oop_lines`, the resolved inputs (`text_bnf_coins_cgm` / `_dme`, `text_bnf_copay_cgm` /
`_dme`, `text_bnf_ded_used`, `text_bnf_oop_used`), `color_bnf_confidence` (High/Medium/Low),
`dropdown_bnf_flags`, `text_bnf_reasons` and `text_bnf_version` (blank = not resolved yet). A
surface that needs a number the backend did not pre-compute calls
`POST {STEDI_BACKEND_URL}/oop/estimate`.

**This repo reads none of them.** It shows **adjudicated ERA line items** off the Secondary Claims
board's subitems (§3) — what the secondary payer actually said the patient owes — and takes that
payment. It never shows an estimate and has no reason to. If somebody asks for "the OOP estimate"
on this page, the answer is that this page is downstream of adjudication, where an estimate no
longer means anything.

**The payer-policy check no longer involves this repo.** `command-center`'s `payerPolicy.json`
is now a **generated snapshot of the backend's export** (`exports/payer_policy.json`), not a
hand-maintained canonical, and this repo is no longer one of its registered consumers. A payer
added or changed in the backend reaches patients through the Monday columns above; nothing in
this tree needs to be touched, and nothing in this tree is checked against it.

⚠️ **Do not re-port an estimator here.** `backend/test/noEstimator.test.js` fails the moment a
rate table, a zero-OOP set, a Medicaid label set or an `estimateOop` reappears under `src/`. The
second copy of a money rule is the hand-synced hazard this whole overhaul exists to remove (§8
makes the same argument for cash pay pricing).

---

## 6. Conventions & gotchas

- **Push to `main`.** No feature branches or PRs unless asked.
- **PHI is everywhere**, plus payment data. Don't put either in logs, commits or artifacts.
- ⚠️ **Monday returns HTTP 200 with an `errors[]` body on a rejected write.** Nothing throws. Read
  `errors[]` or a failed write reports success.
- ⚠️ **Status columns are written by INDEX**, and Monday assigns those indexes itself (lowest free
  slot at label-creation time, not display order). A write to an index the column does not have is
  accepted at **200 and dropped**, silently. Read them off the live board; never infer one.
- ⚠️ **The Stripe webhook must stay above `express.json()`** in `backend/src/index.js` — it needs
  the raw body (`express.raw`) to verify the signature. It is mounted first on purpose; moving it
  below the JSON parser breaks signature verification.
- **The Friday forward** (`backend/src/fridayForward.js`, the same CommonJS module every writer of the boards Friday copies carries; Friday is Medically Modern's own board app, `medically-modern/friday`, which copies the New Order Board from 2026-11-06): every mutation Monday ACCEPTED through cash pay's `query()` (`backend/src/cashPay/monday.js`: no `errors`, data in the answer) is handed to Friday afterwards at `POST {FRIDAY_URL}/v1/monday/write`, from an in-memory queue drained in order on a timer. It never throws and never delays Monday's answer, so the money path is untouched; a restart loses what was queued (Friday's hourly check and sync from Monday are the net). **OFF unless `FRIDAY_FORWARD=1` with `FRIDAY_URL`, `FRIDAY_API_KEY` and `FRIDAY_BOARD_IDS`** (Railway variables, never in this tree). **From 2026-11-11 Friday copies the Secondary Claims Board too** (Josh: "yes friday forwards that are safe are a go"): the coinsurance client's `mondayQuery()` (`backend/src/monday.js`: the pay link, the payment) and the SMS queue's status write (`smsQueue.js` `writeSmsStatus`) hand Friday their accepted writes the same way, and `FRIDAY_BOARD_IDS` is `18405457690,18413019028`. One instance for the whole service (`backend/src/friday.js`), so the writes leave in the order Monday took them. `/health` shows it under `friday`. ⚠️ Keep `query()`, `mondayQuery()` and `writeSmsStatus` the only Monday write paths: `backend/test/fridayForwardWiring.test.js` runs the real clients with fetch stubbed and fails on another.
- **The Friday read shadow** (`backend/src/fridayShadow.js`, the same CommonJS file every service that reads Monday carries; its one instance sits beside the forward's in `backend/src/friday.js`): after a READ through either Monday client (`mondayQuery()` in `backend/src/monday.js`, `query()` in `backend/src/cashPay/monday.js`) has Monday's answer with data, the read and that answer are handed to Friday's `POST /v2/shadow`, which runs it on Friday and keeps how the two compare (counts and paths, never a value). Only the final try of a retry, never a mutation or a refusal; it starts on a later turn of the event loop, is never awaited, never throws and never retries, so neither money path can notice it. **OFF unless `FRIDAY_SHADOW=1`**; it reuses `FRIDAY_URL` / `FRIDAY_API_KEY` (or `FRIDAY_SHADOW_URL` / `FRIDAY_SHADOW_KEY`). `/health` shows it under `friday_shadow`; `backend/test/fridayShadowWiring.test.js` pins both clients to it.
- **This repo is PUBLIC.** No secrets, no keys, no tokens in the tree.

---

## 7. Where to look first

| Task | Start here |
|---|---|
| The amount charged is wrong | `src/App.tsx` (display) → `backend/src/index.js` `/api/create-checkout-session` → the board's subitem ERA columns |
| A payment didn't record on Monday | `POST /webhook/stripe` in `backend/src/index.js`, and §6 on the raw-body ordering |
| A patient can't open their link | `backend/src/auth.js`; token TTL is 30 days, JWT 24h |
| The receipt is wrong | `GET /api/receipt`, and `COMPANY` in `backend/src/config.js` |
| A payer is $0 on one screen and charged on another | §5 — this page shows the ERA, not an estimate. The number here is what the secondary payer adjudicated; the estimate lives in the Stedi backend's Monday columns |
| "The OOP card / estimate is wrong" | §5 — there is no estimate on this page and no estimator in this repo (removed 2026-10-07). Look in the Stedi backend |
| A link/text didn't go out | the two `POST /webhook/monday*` routes, then `backend/src/smsQueue.js`; then `/health`'s `redis` (§9) |
| Redis is down / "can't reach Redis" alert | §9 — restart the Redis service, then move every row that entered Send Invoice meanwhile out and back in |
| A cash pay link wasn't minted / the button said no | §8 — `backend/src/cashPay/rules.js` `mintRefusal` (the order's state) and `lineRefusal` (the amount). A **503** means `CASH_PAY_SERVICE_TOKEN` is unset, which disables the route on purpose |
| A cash payment didn't record on Monday | §8 — the `metadata.service === "cash-pay"` branch in `/webhook/stripe`, then `cashPay/monday.js` `recordCashPayment`. It returns 500 so Stripe retries; check the logs for `[cash-pay]` |
| "Why is the cash pay link a Payment Link and not a Checkout Session?" | §8 — a Checkout Session expires in at most 24 hours and the link is texted and chased for a fortnight. Do not align the two flows |
| A card payment errors at Stripe on the cash pay link | §8 — check nothing has added `payment_intent_data.statement_descriptor`; Stripe rejects it for card charges. Pinned by a test |
| Something wrote the wrong board | §3 — `smsQueue` is bound to Secondary Claims and takes any itemId. Cash pay has its own client for exactly this reason |

---

## 8. Cash pay — a patient with no insurance, paying for one order

`backend/src/cashPay/` — **config.js** (the New Order Board's ids), **rules.js** (pure, tested),
**monday.js** (that board's reads and writes), **index.js** (the route and the webhook branch).
Mounted from `backend/src/index.js` in two places and touching nothing else.

The Command Center prices the order from Cardinal's costs, presses Generate, and this mints the
link. When the patient pays, Stripe's webhook records it and flips **Order Status → Paid Cash**,
which is what lets that order be placed with Cardinal at all.

⚠️ **A link may also be minted AFTER the order went to Cardinal** (decided 2026-10-09: *"we need
to be able to generate the link post ordering"*). `mintRefusal` used to refuse an order carrying a
CAH Order Number; that stranded a real order booked with Cardinal nine minutes before its link was
pressed. Only the payment columns refuse now. When such a link is paid, `rules.marksPaidCash` says
no and **Order Status is left alone**: the charge id and paid date are written, but the status
already carries the order's real progress (Process Claim, Shipped…) and overwriting it would fire
the board's Order Status automations. An order paid by phone or cheque carries no payment columns,
so a link can be minted for it too, and the rep is the check there. The whole path — intake, pricing,
the ordering gate, the card — is `command-center-test`'s CLAUDE.md §5.48.

### ⚠️⚠️ A Stripe PAYMENT LINK, not a Checkout Session

Verified against Stripe's API reference, 2026-09-22. A Checkout Session's `expires_at` *"can be
anywhere from 30 minutes to 24 hours after Checkout Session creation. By default, this value is 24
hours from creation"* — and cannot be set longer. A session URL texted to a patient is dead by the
next morning, and the reminder loop would spend a fortnight chasing a link nobody can pay.

A **Payment Link has no expiry at all**. It takes inline `line_items[].price_data`, it is retired
with `active: false` + `inactive_message` rather than deleted, and — the part the webhook depends
on — **Stripe copies a Payment Link's `metadata` onto every Checkout Session it creates**, so
`checkout.session.completed` arrives carrying `itemId` and `service`.

⚠️ **The coinsurance flow's Checkout Session is CORRECT and must not be "aligned" with this.**
There the patient is already on the page when it is minted, so 24 hours is ample.

### ⚠️⚠️ No `statement_descriptor` on the payment link

Stripe, on `payment_intent_data.statement_descriptor`: it is for a *non-card* charge, and
*"setting this value for a card charge returns an error"* — for cards the field is
`statement_descriptor_suffix`, concatenated onto the account's prefix inside a 22-character total.
Nearly every patient pays by card, so copying the coinsurance session's `statement_descriptor`
into a Payment Link would error on the one thing that matters. The account default applies. Pinned
by a test.

### The route

`POST /api/cash-pay/create-link` — `{ itemId, lines[], totalCents, regenerate? }`.

- ⚠️ **Service auth, not `requireAuth`.** That is the PATIENT's JWT, minted from a pay link; the
  caller here is the Command Center, which has no patient session and must not be given one.
  `CASH_PAY_SERVICE_TOKEN` is a shared bearer in the Railway environment, and **unset disables the
  route (503) rather than leaving it open** — an endpoint that mints Stripe links must never be
  reachable because somebody forgot to configure it.
- ⚠️ **Mounted after `express.json()` AND after `app.use(globalLimiter)`**, with a tighter limiter
  of its own. `register()` throws without one rather than mounting unthrottled.
- ⚠️ **THE CALLER SUPPLIES THE PRICE, deliberately.** The Command Center owns the pricing rule
  (Cardinal's cost x1.25, rounded per line, plus a $10 floor under $10 of markup) and this service
  does not re-implement it: a second copy of a money rule in a second repo is the hand-synced
  hazard, and its drift would be a patient charged an amount no screen ever showed. What this
  service owes instead is the ORDER's own state (`mintRefusal` — cash pay and unpaid; an order
  already with Cardinal is allowed since 2026-10-09) and a sanity boundary on the number
  (`lineRefusal`).
- ⚠️ **The lines must ADD UP to the stated total.** Stripe charges the sum of what it is handed, so
  a total computed a second way can differ by a cent from the lines printed above it. A
  disagreement is a refusal, never a silent preference for one.
- ⚠️ **Idempotent by default.** An order that already has a link returns it; `regenerate: true` is
  the explicit way to replace one. Two live links for one order means the patient holds two, and
  paying the older one charges last week's price.
- ⚠️ **Single use** (`restrictions.completed_sessions.limit = 1`) — without it a patient who taps
  the text twice pays twice, and the second charge is refunded by hand.

### The webhook branch

In `backend/src/index.js`'s existing `/webhook/stripe`, first thing inside
`checkout.session.completed`: `metadata.service === "cash-pay"` → `cashPay.handleStripeSession`,
then **return**. The two branches must never both run on one session — one writes the New Order
Board, the other Secondary Claims, each with an item id that means nothing on the other.

⚠️ A failure returns **500 so Stripe retries**. A payment taken and not recorded is the worst state
this service has: the ordering gate then holds an order the patient has already paid for.

⚠️ **`recordCashPayment` writes the STATUS LAST** — Order Status → Paid Cash is what opens that
gate, so writing it before the charge id would open it against an order whose payment columns are
still empty. ⚠️ And **only when the order has no CAH Order Number** (`rules.marksPaidCash`):
`handleStripeSession` reads the order first, and a failed read throws, so Stripe retries rather than
the status being guessed.

### The text is the BOARD's job

The handoff says to reuse the monday texting automation, and the order board is where it belongs
(the Command Center's Send press is dark waiting on exactly that column and automation). There is
deliberately no text route here, and `cashPay/index.js` records the cross-board trap at the point
somebody would reach for `enqueueSMS`. `cashPayText()` is exported unused so the wording has one
home and whoever builds the automation has the exact string.

### ⚠️⚠️ The LIVE route is the monday webhook, not `/api/cash-pay/create-link`

`POST /webhook/monday/cash-pay` — the same shape the coinsurance flow has used for a year, and
Josh's explicit choice (2026-09-22: *"do that route, it works perfectly fine dont mess it up"*).
A rep presses **Generate** in the Command Center; the app writes **Cash Pay Amount**
`numeric_mm7devxs` and then flips **Cash Pay Action** `color_mm7e3rxj` to *Generate link*; a board
automation turns that into this request; this mints and writes **Cash Pay Link** `text_mm7dzgzd`
back. **No browser ever holds a token — the board is the trigger.**

⚠️ **Cash Pay Action's label ids are 0 / 3 / 2**, not 0 / 1 / 2 — monday derives a new label's id
from its COLOUR, never from the index asked for. Read back from the live `settings_str` the day the
column was created (2026-09-22) and pinned by a test. A write to an id the column does not have is
accepted at 200 and **dropped silently**, which here would look exactly like the feature failing.

⚠️⚠️ **THE AMOUNT COMES OFF THE ROW, AND THAT IS THE WHOLE COST OF THIS ROUTE.** A monday webhook
carries an item id and a status label — no line items — so the only price this service can see is
the one number the Command Center wrote. **The Stripe page therefore shows ONE line**
(`CASH_PAY_LINE_LABEL`, which names the goods and carries no figure) rather than the three products
the rep quoted. Rebuilding those lines here would mean re-implementing the pricing rule against the
board's product columns: the second copy of a money rule this whole design exists to avoid. The
itemisation lives where it is computed — the Command Center card the rep reads from.
`centsFromAmountText` parses the digits and **never multiplies a float by 100** (the Command
Center's own note records that costing a cent on a real order), and an unreadable amount is
**null, never 0** — zero is a price, "we could not read the price" is not.

⚠️ **`CASH_PAY_WEBHOOK_SECRET`, deliberately NOT `MONDAY_WEBHOOK_SECRET`.** That variable is
**unset** on this service, so the coinsurance webhook's own check is inert — and monday's
"send a webhook" automation sends no `authorization` header, so **setting it would start 401-ing
the live pay-secondary flow.** Sharing the name would make turning auth on here break something
else silently. Unset disables this route (503), as `CASH_PAY_SERVICE_TOKEN` does. Accepted from the
`authorization` header **or** `?key=`, because a board automation may not let you set a header; the
query form is the one that certainly works, the header is preferable where monday offers it.

⚠️ **The challenge handshake is answered BEFORE the secret check.** Monday posts it when the URL is
saved, before anything is configured on their side; checking first makes the webhook unsaveable.

⚠️ **The label guard is what stops a "Send to patient" press minting a second link.** The
automation should fire on a change *to* "Generate link" and nothing else, but automations get
rebuilt, and an endpoint that mints a payment link must not rest on somebody else's radio button.
An unreadable label reads as *not the trigger* and skips.

⚠️ **A live link is returned, never replaced.** Two live links means the patient holds two, and
paying the older one charges last week's price. Replacing one is a deliberate, visible act: clear
the Cash Pay Link cell on the board, then press Generate again. Nothing is re-written to the row on
that path — writing the current amount back would leave the board stating a price the existing link
does not charge.

⚠️ **It answers 200 once it has decided the request is ours, and writes the refusal to the BOARD**
(*Link failed*). Monday retries a non-2xx and eventually stops delivering; a refusal is a fact
about the order, not a broken endpoint — and the rep's only other signal is a link that never
appears. The trigger is **cleared last**, after the link is on the board: clearing re-arms the
button (monday takes a status write onto its own value at 200 and fires nothing, so a column parked
on *Generate link* makes every later press a silent no-op), and clearing early invites a second
press that mints a second link.

`/api/cash-pay/create-link` **stays**: it is correct, tested, and takes the itemised lines this
route cannot. It is not what the board calls.

### Not built

The **15-day reminder loop** and a **branded cash-pay page** on the frontend. The reminder is a
date-arrival automation on the order board (the same shape the Command Center's MR ladder uses);
the patient currently lands on Stripe's own hosted confirmation, which is why `after_completion`
sets a custom message rather than redirecting to a page that does not exist.

---

## 9. ⚠️ Redis down = pay links silently stop. The watchdog is the alarm

From 11:36pm ET on 2026-10-19 (Railway re-attached the Redis volume; Redis then went quiet) every
`/webhook/monday` call returned 500 for most of a day and nobody knew. **Monday does not resend
those webhooks**, so every row moved into Send Invoice meanwhile kept an empty Pay Link Token / URL.

- `backend/src/redisWatch.js` pings Redis once a minute on its own timer (5 s timeout) and pushes an
  ntfy alert after **3 failed pings in a row**, again **every hour** while down, and once when Redis
  answers again. It needs `NTFY_URL` + `NTFY_TOPIC` (env only; the boot log says when they're unset).
  Alerts carry times, counts and Redis's error text, never a patient. `backend/test/redisWatch.test.js`.
- **Every alert goes through the format helper** (`backend/src/ntfy.js` → `alerts.js` → `alertFormat.js`) with a kind that has a `docs/alerts.md` entry (§5.134 step 2 in command-center-test); `backend/test/alertsFormat.test.js` checks both.
- ⚠️ **`/health` is mounted ABOVE `app.use(globalLimiter)`**: the limiter keeps its counts in Redis, so
  behind it `/health` hung with Redis down. It answers 200 either way (`status: "degraded"`,
  `redis: "disconnected"`, `redisDownSince`), so a deploy health check never holds a release back over
  Redis; the alert is the alarm.
- **After an outage:** restart the Redis service, confirm `/health` says `connected`, then move each
  row that entered Send Invoice during the outage out of the group and back in (that re-fires the
  webhook). A re-fire is safe: the route looks for the item's token first (`getTokenForItem`) and
  writes that same link back, never a second one.
- Every other route still sits behind the Redis limiter, so with Redis down they fail too. That is
  not a bug to "fix" by failing the limiter open: the routes themselves need Redis (tokens, sessions,
  the SMS queue), and an unthrottled Stripe-minting route is worse.

---

## 10. Payment plans — a secondary-claims balance paid in installments (2026-11-30)

Josh: a patient who can't pay their balance at once goes on a **Stripe invoice payment plan** (the
"Request in multiple installments" option in Stripe's invoice editor) instead of the pay-in-full
link, and the payments are tracked on the **Secondary Claims** row the same way. Code:
`backend/src/paymentPlan/` (`config.js`, `rules.js` pure and tested, `stripeApi.js`, `monday.js`,
`index.js`), tests `test/paymentPlan.test.js`. **OFF unless `PAYMENT_PLANS=1`.**

**How it runs.** A rep enters **Plan Payments** (2–50) on the row and sets **Send Invoice → "Payment
plan"**. A monday webhook calls `POST /webhook/monday/payment-plan/<secret>`; the service makes a
Stripe customer, a `send_invoice` invoice for the row's whole balance (`totalPatientOwes`, card
only), one invoice item, and a payment plan of equal fixed amounts (remainder cents on the first
payments), **the first due today and the rest monthly** on the same Eastern day (clamped to the
month's end); finalizes the invoice; records the plan in Redis; writes **Plan Status**; and texts the
patient the invoice's Stripe page through `smsQueue` (same `SMS_LIVE` / `[TEST]` guard). Stripe then
calls `POST /webhook/stripe/payment-plan`: `payment_plan.installment_paid` / `.updated` write
**Patient Paid Amount** (the running total), **Patient Paid Date** (Eastern) and Plan Status; the
last installment also writes **Stripe Charge ID** (the invoice id) and **Secondary Status → Review**,
the two writes a pay-in-full payment ends with. `payment_plan.installment_due` texts a reminder with
the amount and the link.

**Read from Stripe's docs (`docs.stripe.com/invoicing/payment-plans`, 2026-11-30), not memory:**
public preview, the Payment Plan API, every call sent with `Stripe-Version: 2026-08-26.preview`;
`send_invoice` only; **Stripe never auto-charges an installment** — the patient pays each on the
invoice's hosted page; Stripe's own reminders are EMAIL only (hence our text on each due date);
each installment carries `due_date`, `amount_due`, `amount_paid`, `amount_forgiven`, `status`
(`open` / `past_due` / `paid`). ⚠️ The API reference page for the PaymentPlan object was not
readable (404 to an unauthenticated fetch), so `summarizePlan` reads only those documented fields.

⚠️ **`stripeApi.js` is plain HTTPS, not the `stripe` npm client** — stripe-node ^14 predates the
Payment Plan API, and the preview header must ride every call in the flow. The pay-in-full and cash
pay flows stay on the SDK, untouched.

⚠️ **Its own Stripe webhook endpoint and secret** (`STRIPE_PLAN_WEBHOOK_SECRET`), created in Stripe
on the preview API version with the `payment_plan.*` events, so the existing endpoint and its version
are never touched. Unset = 503; no unsigned fallback (the old endpoint has one; this one does not).

⚠️ **The old pay-in-full link can't charge on top of a plan.** With a plan on the row,
`/api/create-checkout-session` returns the plan's Stripe page as `checkoutUrl` (the page already
redirects to it), and `/api/me` reports paid only once the charge id is written, because Patient Paid
Amount now holds a running total.

⚠️ **One plan per row, ever**, by the Redis record (and a 2-minute lock against a double delivery).
A refusal is written to Plan Status ("Payment plan not created: …"); to retry, fix it and set Send
Invoice away from and back to "Payment plan" (a status write onto its own value fires nothing). A
failure after the plan was recorded says which Stripe invoice to finish or void.

⚠️ **Every due date is absolute.** Stripe refuses a schedule that mixes absolute and relative due
dates (second live test, 2026-11-30), so the first payment is due 15 minutes after the plan is made
rather than "0 days from now". A plan Stripe refuses deletes its own draft invoice.

⚠️ **No patient email, no plan** (Josh, 2026-11-30). Stripe refuses a `send_invoice` invoice whose
customer has no email (first live test: "The customer needs a valid email when
`collection_method=send_invoice`"), and its installment reminders go to that address. The email is
**Patient Stripe Email** `email_mm425p3n`; with none the plan is refused before anything is made in
Stripe. Never a company inbox in its place: the reminders and receipts belong to the patient.

**Cancelling a plan:** `POST /admin/payment-plan/void` `{ itemId }` with `Authorization: Bearer
<PAYMENT_PLAN_WEBHOOK_SECRET>` voids the row's plan invoice with this service's key (no more
installments, reminders or texts), forgets the plan so a new one can be made, and writes "Payment
plan VOIDED" to Plan Status. Money already paid stays paid; a refund is done in Stripe. A void Stripe
refuses is returned as-is and nothing is forgotten.

⚠️ **A plan made by hand in Stripe's dashboard is ignored** unless its metadata carries
`itemId=<row id>` and `service=pay-secondary-plan`.

**LIVE since 2026-11-30, and what has and has NOT been proved live.** Switched on 2026-11-30
(`PAYMENT_PLANS=1`, columns Plan Payments `numeric_mm9k8v10` and Plan Status `text_mm9k1aq2`, the
"Payment plan" label = index **2** on Send Invoice, monday webhook **675324947**, Stripe endpoint
`we_1UhaiIJtflWA1xkm1qHC8Ss3` on `2026-08-26.preview`). Tested end to end on a `[TEST]` row with
Josh's phone and a real $3.00 plan of 3 × $1.00:
- ✅ Send Invoice → "Payment plan" made the Stripe customer, invoice and plan, finalized it, wrote
  Plan Status, and texted the plan link (SMS Status Delivered).
- ✅ The FIRST installment paid: `payment_plan.installment_paid` arrived within seconds and wrote
  Patient Paid Amount 1, Patient Paid Date and "1 of 3 paid" to Plan Status.
- ⚠️ **NOT yet proved live: the FINAL installment** — Stripe Charge ID ← the invoice id and
  Secondary Status → Review (Josh closed the test there, 2026-11-30). Covered only by
  `test/paymentPlan.test.js` against a fake. Watch the first real plan to finish, or pay a test plan
  through to the end, before relying on it.
- ⚠️ **NOT yet proved live: the due-date reminder text** (`payment_plan.installment_due`). Stripe
  had not sent one by the time testing stopped; its shape is assumed to be the same PaymentPlan
  object as the other two events.
- Left behind by the test: the test row was archived, but its Stripe invoice still holds $2.00 open
  over two installments (Dec 30, Jan 30). Void it in Stripe, or its due-date events will keep writing
  to the archived row and texting Josh's phone. Two empty customers and one draft invoice from the
  first two failed attempts are also in Stripe.

**To switch it on** (structural board changes are off-hours, Josh's rule):
1. Board: add label **"Payment plan"** to Send Invoice `color_mm3x6qe6`; add a numbers column **Plan
   Payments** and a text column **Plan Status**; read their ids back.
2. Railway (this service): `PLAN_PAYMENTS_COLUMN`, `PLAN_STATUS_COLUMN`, `PAYMENT_PLAN_WEBHOOK_SECRET`
   (new random value), `STRIPE_PLAN_WEBHOOK_SECRET` (from step 3), then `PAYMENT_PLANS=1`.
3. Stripe: `POST /admin/payment-plan/stripe-webhook` with `Authorization: Bearer <PAYMENT_PLAN_WEBHOOK_SECRET>`.
   It creates the endpoint `…/webhook/stripe/payment-plan` with this service's own key on API version
   `2026-08-26.preview` (a non-latest version can only be set through the API) for
   `payment_plan.installment_paid`, `.updated`, `.installment_due`, and keeps Stripe's signing secret
   in Redis (`pay-secondary:plan-stripe-whsec`); `STRIPE_PLAN_WEBHOOK_SECRET`, if set, wins. Idempotent.
4. Monday: an API-created webhook on board 18413019028, `change_specific_column_value` on
   `color_mm3x6qe6` = the new label's index, to `/webhook/monday/payment-plan/<PAYMENT_PLAN_WEBHOOK_SECRET>`.
5. Try it on a `[TEST]` row first.

---

## 11. The thank-you text after a payment (2026-12-08)

Josh: every patient who pays gets a thank-you text. Three triggers, one wording
(`buildThankYouMessage` in `backend/src/ringcentral.js`): *"Hi Jane, this is Medically Modern. Thank you!
We received your payment of $42.10. You can download your receipt (for FSA/HSA) below."*, their pay link,
then the usual questions line.

- **Coinsurance paid in full** — `/webhook/stripe`, after the payment is recorded → `backend/src/thankYou.js`.
- **A payment plan's LAST payment** — `recordPlanEvent` when `summary.complete` → the same function via
  `planDeps.thankYou`. Earlier installments send nothing.
- **Cash pay** — the `cash-pay` branch, after `handleStripeSession` → `backend/src/cashPay/thankYou.js`,
  which uses `ringcentral.sendSMS`, never `smsQueue` (§3). No receipt page exists, so no link in that text.

The receipt link is the patient's own pay link (it shows the receipt once paid): the Redis token, else
the row's Pay Link URL (`payLinkUrl`, read with the row and stripped from `/api/me`).

⚠️ **Never throws, never awaited.** The money is recorded before it runs; a failure is an ntfy alert
(`thank-you-text-not-sent`), never a 500 that would make Stripe re-run a payment that landed.
⚠️ **Once per row/order, by an atomic `SET NX`** (`pay-secondary:thankyou:<id>`, `cash-pay:thankyou:<id>`):
Stripe retries and a plan reports complete on more than one event. A failed send is not retried.
⚠️ **Same `SMS_LIVE` / `[TEST]` guard** as every other text. A thank-you through `smsQueue` updates SMS
Status but **not** Pay Link Sent Date. Tests: `backend/test/thankYou.test.js`.
