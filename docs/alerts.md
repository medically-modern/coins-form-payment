# Alerts runbook: coins-form-payment

Every ntfy alert this repo sends ends with a `Runbook:` link to one heading below (§5.134 step 2 in
command-center-test). Each entry has the same parts, so a person on alert duty can follow it, or paste its
**Claude Code** line into a Claude Code session that has the `ntfy` skill.

Service: **coins-form-payment** (Railway service `coins-form-payment` in project handsome-simplicity, code
`backend/`; the patient pay page is the static frontend on GitHub Pages). Health: `GET /health` (Redis state,
`redisDownSince`, whether alerts are configured, `friday`, `friday_shadow`). Alerts are built by
`backend/src/ntfy.js` → `backend/src/alerts.js` → `backend/src/alertFormat.js` (a port of the reference in
command-center-test). Alerts carry times, counts and error text, never a patient's name, phone or amount.

**Never, without Josh:** rerun a paid job that failed, write to Monday or production data, charge or refund a
patient in Stripe, or change a Railway variable.

---

## redis-unreachable
- **What it means:** the Redis watchdog (`backend/src/redisWatch.js`) failed 3 pings in a row (about two minutes); it repeats every hour while Redis stays down.
- **Impact:** every pay link, patient session, rate limit and the SMS queue live in Redis: no pay link can be minted, `/webhook/monday` answers 500 and Monday does not resend those webhooks, patients can't open their links, texts can't be queued.
- **Is it us?** Usually Railway's Redis service (on 2026-10-19 it stopped after Railway re-attached its volume). The alert carries Redis's own error text.
- **Do:** `GET /health` (redis, redisDownSince). Restart the Redis service in Railway project handsome-simplicity, then check `/health` reads `connected`. Afterwards, every row moved into Send Invoice during the outage has no pay link: move it out and back in on Monday (a person does this, not Claude).
- **Escalate when:** a restart doesn't bring it back, or it is down more than 15 minutes.
- **Claude Code:** "Read the last redis-unreachable alerts from coins-form-payment (ntfy skill), check its /health and the Redis service's Railway logs and status, and tell me why Redis stopped answering."

## redis-recovered
- **What it means:** Redis answered again after a `redis-unreachable` alert went out. Information only.
- **Impact:** pay links and patient links work again. Rows moved into Send Invoice while Redis was down still have no pay link.
- **Is it us?** Nothing to diagnose; it closes the outage.
- **Do:** list the Secondary Claims rows that entered Send Invoice during the outage (times are in the alert) and have a person move each out and back in.
- **Escalate when:** never on its own; if `redis-unreachable` keeps flapping, treat it as an outage.
- **Claude Code:** "Read the last redis-unreachable and redis-recovered alerts from coins-form-payment and list (read-only) the Secondary Claims Board rows that entered Send Invoice during that window with no pay link."

## friday-forward-full
- **What it means:** the Friday forward's in-memory queue (changes Monday accepted from this service, waiting to be handed to Friday) is full, so a new one was dropped. Usually Friday is down or slow.
- **Impact:** Friday's copy of the board misses the dropped changes. Monday has every one of them; patients and staff see nothing different.
- **Is it us?** Rarely. Check whether the friday service answers first.
- **Do:** `GET /health` → `friday` (queued, dropped, last error). If Friday is down, see the friday repo's alerts runbook. Friday's own sync from Monday picks up what is missing once it is back.
- **Escalate when:** it repeats for more than an hour, or Friday is up and the queue still fills.
- **Claude Code:** "Read the last friday-forward-full alerts from coins-form-payment (ntfy skill), check its GET /health friday status and whether friday-mm.up.railway.app answers, and tell me why the queue is full."

## friday-forward-dead
- **What it means:** one change Monday accepted from this service could not be handed to Friday after every retry; the forward gave up on it.
- **Impact:** that one change is missing from Friday's copy until Friday's hourly board check and its Monday load repair it. Monday is fine.
- **Is it us?** Usually Friday (a 5xx, or Friday refusing the write). The error is in the alert.
- **Do:** read the error in the alert and `GET /health` → `friday`. Nothing to fix on Monday. If many arrive at once, Friday is down: see the friday repo's runbook.
- **Escalate when:** several in an hour, or the same error keeps coming with Friday healthy (a write Friday can't take is a Friday bug).
- **Claude Code:** "Read the last friday-forward-dead alerts from coins-form-payment (ntfy skill) and its Railway logs, and say whether Friday is down or refusing one kind of write."

## friday-forward-auth
- **What it means:** Friday refused this service's key (401/403).
- **Impact:** no change from this service reaches Friday until the key is fixed; the forward waits and retries. Monday is fine.
- **Is it us?** Yes: the key on this Railway service is wrong or was revoked.
- **Do:** `FRIDAY_API_KEY` on coins-form-payment needs a valid Friday key with write scope. That is Josh's to change; never borrow another service's key.
- **Escalate when:** always; tell Josh.
- **Claude Code:** "Check whether coins-form-payment's FRIDAY_API_KEY is accepted by Friday (variable names only, never print values) and tell me what Josh needs to change."

## friday-forward-problem
- **What it means:** the Friday forward raised an alert this service's format helper does not recognise (a new alert in the shared `fridayForward.js`).
- **Impact:** read the alert's text; Monday is never affected by the forward.
- **Is it us?** Read the title; then add a kind for it in `alerts.js` (`FRIDAY_FORWARD_KINDS`) and a heading here.
- **Do:** `GET /health` → `friday`.
- **Escalate when:** it repeats.
- **Claude Code:** "Read the last friday-forward-problem alert from coins-form-payment, find the raise() call in fridayForward.js that sent it, and add a kind for it in alerts.js with a docs/alerts.md entry."

---

The kinds below were added on 2026-12-07 (§5.134 step 4, "fill the silences"): each failure used to reach only
the Railway log. They are built in `backend/src/alertWatch.js` and its callers, deduped (once per item or once an
hour), and carry Monday item ids and Stripe ids only.

## payment-not-recorded
- **What it means:** a coinsurance payment (`checkout.session.completed`) was charged by Stripe but writing it to the Secondary Claims row (or marking the token / charge in Redis) failed. We answer 500, so Stripe retries for up to three days. Warn on the first failure, error once if it is still failing after 3 tries or an hour; `payment-recorded-after-retry` closes it.
- **Impact:** the patient paid but the row does not say so (Patient Paid Amount / Date, Stripe Charge ID, status Review): they may be chased for a balance they paid.
- **Is it us?** The error says: a Monday error = Monday or `MONDAY_TOKEN`; a Redis error = see `redis-unreachable`.
- **Do:** fix the cause; Stripe's next retry records it. If Stripe has given up, resend the event from the Stripe dashboard (Josh), never write the payment by hand without him.
- **Escalate when:** at the error-level alert, or any time Stripe has stopped retrying.
- **Claude Code:** "Read the last payment-not-recorded alerts for coins-form-payment (ntfy skill), find the error in its Railway logs, and tell me whether Stripe's retries have recorded the payment on the item (read-only)."

## cash-payment-not-recorded
- **What it means:** the same as `payment-not-recorded`, for a cash pay payment on the New Order Board (`cashPay.handleStripeSession`). Stripe retries; warn first, error if it keeps failing.
- **Impact:** the patient paid but Order Status is not Paid Cash, so the ordering gate holds an order already paid for.
- **Is it us?** The error says (Monday read or write, or our token).
- **Do:** fix the cause; Stripe's next retry records it. If Stripe has given up, resend the event from the Stripe dashboard (Josh).
- **Escalate when:** at the error-level alert: an order is held.
- **Claude Code:** "Read the last cash-payment-not-recorded alerts for coins-form-payment, find the error in its Railway logs and check (read-only) the order's payment columns on the New Order Board."

## payment-recorded-after-retry
- **What it means:** a payment (coinsurance, cash pay or a payment plan event) that had alerted as not recorded was recorded on a later Stripe retry. Info.
- **Impact:** none now.
- **Is it us?** n/a.
- **Do:** nothing.
- **Escalate when:** never on its own.
- **Claude Code:** "How long was that coins-form-payment payment unrecorded, and what failed meanwhile?"

## plan-payment-not-recorded
- **What it means:** a Stripe payment plan event (`payment_plan.installment_paid`, `.updated`, `.installment_due`) failed to be recorded; we answer 500 and Stripe retries. Warn first, error if it keeps failing.
- **Impact:** an installment the patient paid is not on the Secondary Claims row (Patient Paid Amount, Plan Status), or a due-date reminder text was not sent.
- **Is it us?** The error says (Monday, Redis, or the SMS queue).
- **Do:** fix the cause; Stripe's retry records it. If Stripe has given up, resend the event from its dashboard (Josh).
- **Escalate when:** at the error-level alert.
- **Claude Code:** "Read the last plan-payment-not-recorded alerts for coins-form-payment, find the error in Railway's logs and tell me which installment is missing from the row (read-only)."

## stripe-signature-failed
- **What it means:** a request to `/webhook/stripe` or `/webhook/stripe/payment-plan` failed Stripe signature verification and was refused 400. Once an hour.
- **Impact:** if the signing secret was rotated in Stripe, every real payment webhook is refused and nothing is recorded on Monday; if a stranger sent it, nothing.
- **Is it us?** Check Stripe's dashboard: real deliveries failing = the secret no longer matches (`STRIPE_WEBHOOK_SECRET` / `STRIPE_PLAN_WEBHOOK_SECRET`). No failing deliveries there = someone else's request.
- **Do:** tell Josh if Stripe shows failing deliveries; only he changes Railway variables. Stripe retries, so once fixed the payments record.
- **Escalate when:** Stripe's dashboard shows failed deliveries.
- **Claude Code:** "coins-form-payment refused a Stripe webhook signature: check its Railway logs for how many and when, and whether payments since then reached Monday (read-only)."

## pay-link-not-made
- **What it means:** `/webhook/monday` (a row moved into Send Invoice) threw while minting or writing the pay link. It answers 200, so Monday never resends it. Once per item an hour.
- **Impact:** that row has no pay link, so no text can go out for it.
- **Is it us?** The error says: Redis (see `redis-unreachable`), Monday, or a bug.
- **Do:** fix the cause, then have a person move the row out of Send Invoice and back in (safe: an existing token is reused).
- **Escalate when:** several rows in an hour.
- **Claude Code:** "Read the last pay-link-not-made alerts for coins-form-payment, find the error in Railway's logs and tell me which rows need re-firing."

## payment-text-not-sent
- **What it means:** a patient text did not go out: `/webhook/monday/send-text` threw before queueing it (answered 200, never resent), RingCentral refused it in the SMS queue (SMS Status set to Failed), or an unreadable job was dropped from the queue. Once per item an hour.
- **Impact:** the patient did not get their pay link, follow-up or payment plan text. Nothing retries it.
- **Is it us?** RingCentral 401/403 = its sign-in (`RC_*`); a Redis error = see `redis-unreachable`; otherwise the error says.
- **Do:** fix the cause, then re-trigger the text from the row (Secondary Status back to Sent to Patient / Follow Up).
- **Escalate when:** several in an hour (RingCentral down or signed out).
- **Claude Code:** "Read the last payment-text-not-sent alerts for coins-form-payment, find the error in Railway's logs and tell me whether it is RingCentral, Redis or a bug."

## checkout-failed
- **What it means:** `/api/create-checkout-session` failed: a patient pressed Pay and got an error. Once an hour.
- **Impact:** patients cannot pay; nothing is charged. They may not come back.
- **Is it us?** The error says: Stripe, Monday (reading the balance) or Redis.
- **Do:** fix the cause; check Stripe's status page.
- **Escalate when:** it repeats the next hour.
- **Claude Code:** "Read the last checkout-failed alert for coins-form-payment and find the error in its Railway logs."

## patient-message-not-saved
- **What it means:** `/api/send-message` could not write a patient's question to the row's Patient Message column. Once an hour.
- **Impact:** the patient was told to try again; if they don't, nobody sees the question.
- **Is it us?** Usually Monday or `MONDAY_TOKEN`; the error says.
- **Do:** fix the cause; the patient's text is in no log (by design), so it cannot be recovered.
- **Escalate when:** it repeats.
- **Claude Code:** "Read the last patient-message-not-saved alert for coins-form-payment and find the Monday error in its Railway logs."

## monday-write-failed
- **What it means:** a status write nothing retries failed: the Secondary Claims row's SMS Status (once an hour), the order's Link failed / Text failed label (cash pay), or a row's Plan Status.
- **Impact:** the board does not show what happened; a rep may wait on a link or text that failed.
- **Is it us?** Monday or `MONDAY_TOKEN`; the error says.
- **Do:** fix the cause and tell the rep for the item in the alert.
- **Escalate when:** it repeats (every write is failing).
- **Claude Code:** "Read the last monday-write-failed alerts for coins-form-payment and find the Monday errors in its Railway logs."

## cash-pay-link-not-made
- **What it means:** `/webhook/monday/cash-pay` failed to mint a Stripe Payment Link for a system reason (Stripe or Monday threw; refusals about the order are not alerted). The order shows Link failed.
- **Impact:** no patient can pay that order until the rep presses Generate again.
- **Is it us?** The error says (Stripe, Monday).
- **Do:** fix the cause; the rep presses Generate again.
- **Escalate when:** it repeats for the same order or several orders.
- **Claude Code:** "Read the last cash-pay-link-not-made alert for coins-form-payment and find the error in its Railway logs."

## cash-pay-text-not-sent
- **What it means:** `/webhook/monday/cash-pay-text` failed to text the link (RingCentral threw, or the Sent stamp / clear failed after the text). The order shows Text failed.
- **Impact:** the patient may not have the link; the rep can press Send again.
- **Is it us?** RingCentral 401/403 = `RC_*`; otherwise the error says.
- **Do:** fix the cause; the rep presses Send again.
- **Escalate when:** it repeats.
- **Claude Code:** "Read the last cash-pay-text-not-sent alert for coins-form-payment and find the error in its Railway logs."

## thank-you-text-not-sent
- **What it means:** the thank-you text after a payment (coinsurance paid in full, a plan's last payment, or a cash pay order) failed before it was queued or sent: a Monday read, Redis or RingCentral error. Once an hour.
- **Impact:** that patient was not thanked. The payment itself is recorded; nothing about the money is affected. Nothing resends it (once per row, by design).
- **Is it us?** RingCentral 401/403 = `RC_*`; a Redis error = see `redis-unreachable`; otherwise the error says.
- **Do:** fix the cause. If the patient should still be thanked, text them by hand.
- **Escalate when:** it repeats (RingCentral or Redis down).
- **Claude Code:** "Read the last thank-you-text-not-sent alert for coins-form-payment and find the error in its Railway logs."

## payment-plan-not-created
- **What it means:** making a Stripe payment plan for a row failed (Stripe or Monday threw). Warn when nothing was made; error when the plan was recorded but not finished (an invoice id is in the alert). Plan Status on the row says the same.
- **Impact:** the patient has no plan; for the error, a plan invoice sits in Stripe unfinished.
- **Is it us?** The error says.
- **Do:** warn: fix and have the rep set Send Invoice away and back to Payment plan. Error: finish or void the invoice in Stripe (Josh) — never make a second plan.
- **Escalate when:** the error level.
- **Claude Code:** "Read the last payment-plan-not-created alert for coins-form-payment, find the error in its Railway logs and tell me (read-only) the state of the invoice in it."

## process-crashed
- **What it means:** an uncaught exception or unhandled promise rejection (for example a Redis call outside a try in an Express 4 route); the process exits 1 as Node always did and Railway restarts it.
- **Impact:** in-flight work dropped: a webhook being handled (Stripe retries its own; Monday does not), the SMS send loop.
- **Is it us?** Yes: a bug, or Redis down (see `redis-unreachable`).
- **Do:** read the stack in Railway's logs; check `GET /health` after the restart.
- **Escalate when:** it repeats (a crash loop).
- **Claude Code:** "Read the last process-crashed alert for coins-form-payment, find the stack in Railway's logs and propose a fix."

## started-without-settings
- **What it means:** at startup a required variable was unset (names in the alert): `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `MONDAY_TOKEN`, `JWT_SECRET`, `REDIS_URL`, `RC_CLIENT_ID`, `RC_CLIENT_SECRET`, `RC_JWT`.
- **Impact:** payments, pay links, patient sessions or texts fail until it is set.
- **Is it us?** Yes: a Railway variable is missing.
- **Do:** tell Josh; only he changes Railway variables.
- **Escalate when:** always.
- **Claude Code:** "Check (names only, never values) which required variables coins-form-payment is missing."
