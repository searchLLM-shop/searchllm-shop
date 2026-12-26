// app/api/auth/consent-needed/route.js
//
// Asked by the sign-in form once a full mobile number is typed: does this
// number still need the consent tick? A registered member who already gave the
// current consent does not, on any phone or browser — the answer comes from our
// records, not from anything the browser has to remember (2026-12-26).
//
// This tells a caller whether a number is registered. send-otp already reveals
// that (it sends a code without a tick only to such numbers), so it is limited
// by the same per-network rate gate, and answers "needed" when in doubt.
import { hashIp, recordAndCheckIp } from "@/lib/db";
import { phoneHasCurrentConsent } from "@/lib/consentLookup";

export async function POST(req) {
  let body;
  try { body = await req.json(); } catch { return Response.json({ needed: true }, { status: 400 }); }
  const digits = String(body?.phone || "").replace(/\D/g, "").slice(-10);
  if (!/^[6-9]\d{9}$/.test(digits)) return Response.json({ needed: true });
  try {
    const ipHash = hashIp(req.headers.get("x-vercel-forwarded-for") || req.headers.get("x-forwarded-for")?.split(",")[0]?.trim());
    const { clickGated } = await recordAndCheckIp(ipHash, "click");
    if (clickGated) return Response.json({ needed: true }, { status: 429 });
  } catch (err) {
    console.error("consent-needed IP gate failed:", err.message);
    return Response.json({ needed: true });
  }
  return Response.json({ needed: !(await phoneHasCurrentConsent(digits)) });
}
