// lib/address.js
//
// One definition of a "full address", used by the billing form (platform fee)
// and the voucher redemption form, in the browser and again on the server.

import { stateName } from "./indiaStates.js";

const text = (v) => String(v ?? "").replace(/\s+/g, " ").trim();

// What is still missing or wrong, as words for the member. Empty = complete.
export function addressProblems({ address, city, pincode, stateCode }) {
  const problems = [];
  if (text(address).length < 10) problems.push("full address (flat or house, building, street or area)");
  if (text(city).length < 2) problems.push("city");
  if (!/^[1-9]\d{5}$/.test(text(pincode))) problems.push("6-digit PIN code");
  if (!stateName(text(stateCode))) problems.push("state");
  return problems;
}

// Voucher records keep the address as one line, so the admin queue and the
// export read naturally; this pair builds it and takes it apart again.
export function composeAddress({ address, city, pincode }) {
  return `${text(address)}, ${text(city)} - ${text(pincode)}`;
}

export function splitAddress(full) {
  const match = /^(.*), ([^,]+) - ([1-9]\d{5})$/.exec(String(full || ""));
  return match
    ? { address: match[1], city: match[2], pincode: match[3] }
    : { address: String(full || ""), city: "", pincode: "" };
}
