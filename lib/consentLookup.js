// lib/consentLookup.js
//
// True when this mobile number already belongs to a member who gave the
// CURRENT DPDP consent. A returning member signing in again (new phone, cleared
// browser, session expired) is then not asked to tick the same box twice; a new
// number, or a member whose consent is for an older version, still is.
import { hashPhone, getUserIdentityByPhoneHash, hasDpdpConsent } from "@/lib/db";
import { CONSENT_VERSION } from "@/lib/consent";

export async function phoneHasCurrentConsent(phone) {
  try {
    const userId = await getUserIdentityByPhoneHash(hashPhone(phone));
    return userId ? await hasDpdpConsent(userId, CONSENT_VERSION) : false;
  } catch (err) {
    console.error("Consent lookup by phone failed:", err.message);
    return false; // fail closed: ask for the tick
  }
}
