// app/api/admin/deal/route.js — admin side of "Steal a Deal".
//   GET  -> { mode, amazon, claims }
//   POST {action: "mode", mode} | {action: "approve", claimId, voucherInr}
//        | {action: "reject", claimId, note} | {action: "delete-proofs", claimId}
//        | {action: "amazon", on}
import { auth, currentUser } from "@clerk/nextjs/server";
import { getDealMode, setDealMode, getClaimsForAdmin, approveClaim, rejectClaim, deleteProofs, getDealAmazon, setDealAmazon } from "@/lib/deal";
import { isAdminUser } from "@/lib/isAdmin";

async function adminId() {
  const { userId } = await auth();
  if (!userId) return { error: Response.json({ error: "Not signed in" }, { status: 401 }) };
  if (!isAdminUser(await currentUser())) return { error: Response.json({ error: "Forbidden" }, { status: 403 }) };
  return { userId };
}

export async function GET() {
  const who = await adminId();
  if (who.error) return who.error;
  try {
    return Response.json({ mode: await getDealMode(), amazon: await getDealAmazon(), claims: await getClaimsForAdmin() });
  } catch (err) {
    console.error("Deal admin list failed:", err.message);
    return Response.json({ error: "Could not load claims" }, { status: 500 });
  }
}

export async function POST(req) {
  const who = await adminId();
  if (who.error) return who.error;
  const body = await req.json().catch(() => ({}));
  try {
    if (body.action === "mode") {
      return (await setDealMode(body.mode)) ? Response.json({ ok: true }) : Response.json({ error: "Unknown setting" }, { status: 400 });
    }
    if (body.action === "amazon") {
      await setDealAmazon(body.on === true);
      return Response.json({ ok: true });
    }
    const claimId = Number(body.claimId);
    if (!Number.isInteger(claimId)) return Response.json({ error: "Bad claim" }, { status: 400 });
    if (body.action === "delete-proofs") {
      await deleteProofs(claimId);
      return Response.json({ ok: true });
    }
    const result = body.action === "approve" ? await approveClaim(claimId, Number(body.voucherInr), who.userId)
      : body.action === "reject" ? await rejectClaim(claimId, body.note, who.userId)
      : { ok: false, reason: "Unknown action" };
    return result.ok ? Response.json(result) : Response.json({ error: result.reason }, { status: 400 });
  } catch (err) {
    console.error("Deal admin action failed:", err.message);
    return Response.json({ error: "That did not save. Please try again." }, { status: 500 });
  }
}
