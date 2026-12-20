// lib/consent.js
//
// The DPDP consent a person gives when they register (2026-12-18: searching
// now requires an account). Shared by the sign-up form, the one-off prompt for
// existing members, and the server checks, so all three always agree.
//
// Bump CONSENT_VERSION whenever the Privacy Policy changes in a way that needs
// fresh consent: every member is then asked once more before their next search,
// and the old record stays as evidence of what they agreed to at the time.
export const CONSENT_VERSION = "2026-12-dpdp-v2";
