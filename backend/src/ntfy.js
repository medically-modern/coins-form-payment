// ─── Push alerts (ntfy) ───
//
// NTFY_URL is the server, NTFY_TOPIC the topic: set them on Railway as
// references to the Command Center gateway's, as Friday does, so alerts land
// in the feed Josh already reads. The topic is a bearer secret, so it lives in
// the environment only (this repo is PUBLIC). Unset, `notify` does nothing and
// says so once at boot, so a local run neither crashes nor pretends it alerted.
//
// Never put a patient's name, phone or amount in an alert.

const { sendAlert } = require("./alerts");

const ntfyConfigured = () => Boolean(process.env.NTFY_URL && process.env.NTFY_TOPIC);

// Every push carries exactly one severity tag so the Command Center alerts page
// can sort it: lvl-error (a person must act), lvl-warn (needs a look),
// lvl-info (recovered / informational). Pass `level` where the priority would
// say something else; otherwise it follows the priority (5 error, 4 warn).
const LEVELS = new Set(["error", "warn", "info"]);
function levelFor(priority, level) {
  if (LEVELS.has(level)) return level;
  const p = String(priority).toLowerCase();
  if (p === "5" || p === "max" || p === "urgent") return "error";
  if (p === "4" || p === "high") return "warn";
  return "info";
}
const tagsWithLevel = (tags, priority, level) =>
  [tags, `lvl-${levelFor(priority, level)}`].filter(Boolean).join(",");

/**
 * One push, in the one alert format (§5.134 step 2, src/alerts.js → src/alertFormat.js): "<svc>: <what failed>",
 * lvl- / svc- / kind- tags, priority from the level, Impact / Check / body / Ids lines and the runbook link
 * (docs/alerts.md#<kind>). `title` is the "what failed", `body` the detail as before. Throws on a failed push,
 * as it always has (callers catch and log it); returns false when NTFY_URL / NTFY_TOPIC are unset.
 */
async function notify({ title, body = "", priority = "default", tags = "warning", level, kind, impact, check, ids, click }) {
  if (!ntfyConfigured()) return false;
  return sendAlert({
    kind, level: levelFor(priority, level), what: title, impact, check,
    detail: String(body).slice(0, 2000), ids, click, tags: String(tags || "").split(","),
  });
}

module.exports = { notify, ntfyConfigured, levelFor, tagsWithLevel };
