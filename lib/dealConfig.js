// lib/dealConfig.js
//
// The "Steal a Deal" campaign's fixed rules, safe to import on the client.
// Whether it is running is NOT here: admins switch it Off / Testing / Live in
// the admin console (stored in the database, see lib/deal.js).
export const DEAL = {
  NAME: "Steal a Deal",
  MIN_ORDER_INR: 3000,
  // What an admin may award on approval. These are voucher denominations, so
  // the member can redeem exactly that amount.
  VOUCHER_OPTIONS: [250, 500, 1000],
  START_DATE: "2026-12-30", // orders and link clicks before this do not count
  PROOF_RETENTION_DAYS: 90, // screenshots are deleted this long after a decision
  MAX_PROOF_BYTES: 1_500_000,
};
