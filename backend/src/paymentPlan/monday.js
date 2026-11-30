// ─── Payment plans: the claim row ───
//
// The same board and the same write helpers as the pay-in-full flow
// (../monday.js), plus one read of a single column for Plan Payments, which
// `getItemById` does not fetch.

const base = require("../monday");
const { SECONDARY_BOARD_ID, COLUMNS } = require("../config");

async function readColumnText(itemId, columnId) {
  if (!columnId) return "";
  const safeId = base.validateNumericId(itemId, "item ID");
  const data = await base.mondayQuery(
    `query ($i: [ID!], $c: [String!]) { items(ids: $i, limit: 1) { column_values(ids: $c) { id text } } }`,
    { i: [safeId], c: [columnId] },
  );
  return String(data?.items?.[0]?.column_values?.[0]?.text ?? "").trim();
}

module.exports = {
  SECONDARY_BOARD_ID,
  COLUMNS,
  getPatientPaymentData: base.getPatientPaymentData,
  readColumnText,
  writeText: (itemId, col, text) => base.writeText(base.validateNumericId(itemId, "item ID"), col, text),
  writeNumber: (itemId, col, n) => base.writeNumber(base.validateNumericId(itemId, "item ID"), col, n),
  writeDate: (itemId, col, d) => base.writeDate(base.validateNumericId(itemId, "item ID"), col, d),
  writeStatusLabel: (itemId, col, l) => base.writeStatusLabel(base.validateNumericId(itemId, "item ID"), col, l),
};
