// lib/searchAccess.js
//
// Searching needs an account and a recorded DPDP consent (2026-12-18). The page
// asks for both before it sends a search, but this is the real check: a request
// that skips the page is turned away here. Returns a Response to send back when
// access is refused, or null when the search may go ahead. Admins are exempt
// from the consent record so the console can never lock its own operators out.
import { auth, currentUser } from "@clerk/nextjs/server";
import { hasDpdpConsent } from "@/lib/db";
import { isAdminUser } from "@/lib/isAdmin";
import { CONSENT_VERSION } from "@/lib/consent";

export async function searchAccessError() {
  const { userId } = await auth();
  if (!userId) {
    return Response.json({ error: "Create a free account to search.", requireSignIn: true }, { status: 401 });
  }
  try {
    if (await hasDpdpConsent(userId, CONSENT_VERSION)) return null;
    if (isAdminUser(await currentUser())) return null;
  } catch (err) {
    console.error("Consent check failed:", err.message);
    return Response.json({ error: "We couldn't check your account just now. Please try again." }, { status: 503 });
  }
  return Response.json({ error: "Please accept the privacy consent to search.", requireConsent: true }, { status: 403 });
}
