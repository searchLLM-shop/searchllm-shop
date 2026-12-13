// lib/billing.js
//
// Validation of the billing details collected before a platform-fee payment.
// These go on the GST invoice; voucher recipient details are separate and are
// asked again at redemption.

import { stateName } from "./indiaStates.js";

// The invoice PDF uses a standard font that only draws basic Latin text, so
// typographic punctuation is normalised and other scripts are refused.
const clean = (v, max) =>
  String(v ?? "")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);

const latin = (v) => /^[\x20-\x7E]+$/.test(v);

export function validateBilling(input) {
  const details = {
    firstName: clean(input?.firstName, 60),
    lastName: clean(input?.lastName, 60),
    email: clean(input?.email, 120),
    address: clean(input?.address, 200),
    pincode: clean(input?.pincode, 6),
    stateCode: clean(input?.stateCode, 2),
  };
  const fail = (error) => ({ ok: false, error });
  if (!details.firstName || !details.lastName) return fail("Enter your first and last name.");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(details.email)) return fail("Enter a valid email address.");
  if (details.address.length < 5) return fail("Enter your full address.");
  if (![details.firstName, details.lastName, details.email, details.address].every(latin)) {
    return fail("Please type your details in English letters, so they print correctly on the invoice.");
  }
  if (!/^[1-9]\d{5}$/.test(details.pincode)) return fail("Enter a valid 6-digit PIN code.");
  if (!stateName(details.stateCode)) return fail("Select your state.");
  return { ok: true, details };
}
