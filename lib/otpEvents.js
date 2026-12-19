// lib/otpEvents.js
//
// Records the steps of phone sign-up (code requested, code accepted, code
// wrong) against the visitor's anonymous cookie, so Reports can show where
// visitors drop out. No phone number or code is ever stored here, and a failure
// to record never affects sign-up.
import { recordEvent } from "@/lib/db";
import { getOrCreateGuestId } from "@/lib/guestId";

export async function logOtpStep(eventType) {
  try {
    await recordEvent({ eventType, identity: await getOrCreateGuestId() });
  } catch (err) {
    console.error("OTP step logging failed:", err.message);
  }
}
