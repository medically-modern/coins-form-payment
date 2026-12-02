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
