// app/api/consent/route.js
//
// The signed-in member's DPDP consent for searching (2026-12-18).
//   GET  -> { consented } for the current consent version.
//   POST {consent: true} -> records it. Used by members who registered before
//   the consent was collected, or after the policy changes; new sign-ups record
//   theirs inside /api/auth/verify-otp.
import { auth } from "@clerk/nextjs/server";
import { currentUser } from "@clerk/nextjs/server";
import { hasDpdpConsent, hasRegisteredNumber, recordDpdpConsent, hashIp } from "@/lib/db";
import { isAdminUser } from "@/lib/isAdmin";
import { CONSENT_VERSION } from "@/lib/consent";

export async function GET() {
  const { userId } = await auth();
  if (!userId) return Response.json({ consented: false, signedIn: false });
  try {
    const [hasNumber, hasConsent] = await Promise.all([hasRegisteredNumber(userId), hasDpdpConsent(userId, CONSENT_VERSION)]);
    // Admins are exempt on the server (lib/searchAccess.js), so the page must not ask them.
    const consented = (hasNumber && hasConsent) || isAdminUser(await currentUser());
    return Response.json({ consented, hasNumber, signedIn: true });
  } catch (err) {
    console.error("Consent lookup failed:", err.message);
    return Response.json({ error: "Could not check your consent." }, { status: 503 });
  }
}

export async function POST(req) {
  const { userId } = await auth();
  if (!userId) return Response.json({ error: "Not signed in" }, { status: 401 });
  let body;
  try { body = await req.json(); } catch { return Response.json({ error: "Bad request" }, { status: 400 }); }
  if (body?.consent !== true) return Response.json({ error: "Please tick the box to give your consent." }, { status: 400 });
  try {
    const ipHash = hashIp(req.headers.get("x-vercel-forwarded-for") || req.headers.get("x-forwarded-for")?.split(",")[0]?.trim());
    await recordDpdpConsent(userId, { version: CONSENT_VERSION, source: "existing_member", ipHash });
    return Response.json({ ok: true });
  } catch (err) {
    console.error("Recording consent failed:", err.message);
    return Response.json({ error: "Could not save your consent. Please try again." }, { status: 503 });
  }
}
