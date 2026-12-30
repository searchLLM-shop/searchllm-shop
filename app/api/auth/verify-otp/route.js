// app/api/auth/verify-otp/route.js
//
// Step 2 of the custom phone sign-in flow (2026-09-22) — see
// lib/phoneAuth.js's header comment. On success, returns a short-lived
// Clerk sign-in token; the client exchanges it for a real session via
// Clerk's "ticket" strategy (components/PhoneAuthModal.jsx) — Clerk
// issues the session exactly as before, it just never learns the real
// phone number.

import { verifyOtpAndSignIn } from "@/lib/phoneAuth";
import { recordDpdpConsent, setSmsMarketingConsent, setWhatsappConsent, markSmsAsked, hashIp } from "@/lib/db";
import { CONSENT_VERSION } from "@/lib/consent";
import { logOtpStep } from "@/lib/otpEvents";
import { phoneHasCurrentConsent } from "@/lib/consentLookup";

export async function POST(req) {
  let body;
  try { body = await req.json(); } catch { return Response.json({ error: "Bad request" }, { status: 400 }); }
  const phone = String(body?.phone || "").trim();
  const code = String(body?.code || "").trim();
  if (!phone || !code) return Response.json({ error: "Enter the code sent to your phone." }, { status: 400 });
  // Checked before the code is used, so a missing tick never burns a code.
  if (body?.consent !== true && !(await phoneHasCurrentConsent(phone))) {
    return Response.json({ error: "Please tick the consent box to continue.", needConsent: true }, { status: 400 });
  }

  const result = await verifyOtpAndSignIn(phone, code);
  await logOtpStep(result.ok ? "otp_verified" : "otp_wrong");
  if (!result.ok) return Response.json({ error: result.reason }, { status: 400 });
  // The consent record is the evidence that this person agreed, so unlike the
  // SMS choice below, a failure to save it stops the sign-in.
  try {
    const ipHash = hashIp(req.headers.get("x-vercel-forwarded-for") || req.headers.get("x-forwarded-for")?.split(",")[0]?.trim());
    await recordDpdpConsent(result.clerkUserId, { version: CONSENT_VERSION, source: "signup_notice", ipHash });
  } catch (err) {
    console.error("Recording DPDP consent failed:", err.message);
    return Response.json({ error: "We could not save your consent just now. Please try again." }, { status: 503 });
  }
  // Offers and reminders are a separate, optional box (never part of the required
  // consent). Recorded only now the code has proved the number is theirs; an
  // unticked box never withdraws an earlier yes.
  try {
    // The box names both SMS and WhatsApp; each is stored separately so either
    // can be switched off on its own.
    if (body?.smsOptIn === true) {
      await setSmsMarketingConsent(result.clerkUserId, true);
      await setWhatsappConsent(result.clerkUserId, true);
    }
    else if (result.isNew) await markSmsAsked(result.clerkUserId);
  } catch (err) {
    console.error("Recording SMS choice failed:", err.message); // never block sign-in
  }
  return Response.json({ ok: true, signInToken: result.signInToken, isNew: result.isNew === true });
}
