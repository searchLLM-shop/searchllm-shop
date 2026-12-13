// lib/billing.js
//
// Validation of the billing details collected before a platform-fee payment.
// These go on the GST invoice; voucher recipient details are separate and are
// asked again at redemption.

import { addressProblems } from "./address.js";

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
    city: clean(input?.city, 60),
    pincode: clean(input?.pincode, 6),
    stateCode: clean(input?.stateCode, 2),
  };
  const fail = (error) => ({ ok: false, error });
  if (!details.firstName || !details.lastName) return fail("Enter your first and last name.");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(details.email)) return fail("Enter a valid email address.");
  const problems = addressProblems(details);
  if (problems.length) return fail(`Please enter your ${problems.join(", ")}.`);
  if (![details.firstName, details.lastName, details.email, details.address, details.city].every(latin)) {
    return fail("Please type your details in English letters, so they print correctly on the invoice.");
  }
  return { ok: true, details };
}
