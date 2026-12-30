// app/api/deal/route.js — the member side of "Steal a Deal" (lib/deal.js).
//   GET ?brief=1 -> { open, amazon, ready }        (notices; works signed out)
//   GET          -> { open, signedIn, clicks, claims }
//   POST         -> create a claim {clickId, orderId, amount, orderDate, agree}
import { auth, currentUser } from "@clerk/nextjs/server";
import { getDealMode, dealOpenFor, getEligibleClicks, getClaimsForUser, createClaim, getDealAmazon, getReadyDealVoucher } from "@/lib/deal";
import { hasRegisteredNumber, joinLoyalty } from "@/lib/db";
import { isAdminUser } from "@/lib/isAdmin";

async function context() {
  const { userId } = await auth();
  const mode = await getDealMode();
  // the user lookup is only needed while the campaign is in testing
  const admin = mode === "test" && userId ? isAdminUser(await currentUser()) : false;
  return { userId, open: dealOpenFor(mode, admin), admin };
}

export async function GET(req) {
  try {
    const { userId, open } = await context();
    const amazon = await getDealAmazon();
    if (new URL(req.url).searchParams.get("brief")) {
      return Response.json({ open, amazon, ready: userId ? await getReadyDealVoucher(userId) : 0 });
    }
    if (!userId) return Response.json({ open, amazon, signedIn: false, clicks: [], claims: [] });
    const [clicks, claims] = await Promise.all([open ? getEligibleClicks(userId) : [], getClaimsForUser(userId)]);
    return Response.json({ open, amazon, signedIn: true, clicks, claims });
  } catch (err) {
    console.error("Deal lookup failed:", err.message);
    return Response.json({ error: "Could not load the offer just now." }, { status: 500 });
  }
}

export async function POST(req) {
  try {
    const { userId, open, admin } = await context();
    if (!userId) return Response.json({ error: "Sign in first." }, { status: 401 });
    if (!open) return Response.json({ error: "This offer is not open." }, { status: 403 });
    const body = await req.json().catch(() => ({}));
    if (body.agree !== true) return Response.json({ error: "Please tick the box to share your screenshots." }, { status: 400 });
    if (!admin && !(await hasRegisteredNumber(userId))) return Response.json({ error: "Register your mobile number first." }, { status: 403 });
    const result = await createClaim(userId, body);
    // The voucher is issued through Rewards; the claim form says claiming joins it.
    if (result.ok) await joinLoyalty(userId).catch((e) => console.error("Join on claim failed:", e.message));
    return result.ok ? Response.json(result) : Response.json({ error: result.reason }, { status: 400 });
  } catch (err) {
    console.error("Deal claim failed:", err.message);
    return Response.json({ error: "Could not save your claim. Please try again." }, { status: 500 });
  }
}
