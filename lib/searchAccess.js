// lib/searchAccess.js
//
// Searching needs an account with a registered, verified mobile number and a
// recorded DPDP consent (2026-12-18; number check added 2026-12-19). The page
// asks for both before it sends a search, but this is the real check: a request
// that skips the page is turned away here. Returns a Response to send back when
// access is refused, or null when the search may go ahead. Admins are exempt
// from the consent record so the console can never lock its own operators out.
import { auth, currentUser } from "@clerk/nextjs/server";
import { hasDpdpConsent, hasRegisteredNumber } from "@/lib/db";
import { isAdminUser } from "@/lib/isAdmin";
import { CONSENT_VERSION } from "@/lib/consent";

export async function searchAccessError() {
  const { userId } = await auth();
  if (!userId) {
    return Response.json({ error: "Create a free account to search.", requireSignIn: true }, { status: 401 });
  }
  try {
    const [hasNumber, hasConsent] = await Promise.all([hasRegisteredNumber(userId), hasDpdpConsent(userId, CONSENT_VERSION)]);
    if (hasNumber && hasConsent) return null;
    if (isAdminUser(await currentUser())) return null;
    if (!hasNumber) {
      return Response.json(
        { error: "Please register your mobile number to search.", requireSignIn: true, requireNumber: true },
        { status: 401 }
      );
    }
  } catch (err) {
    console.error("Consent check failed:", err.message);
    return Response.json({ error: "We couldn't check your account just now. Please try again." }, { status: 503 });
  }
  return Response.json({ error: "Please accept the privacy consent to search.", requireConsent: true }, { status: 403 });
}
