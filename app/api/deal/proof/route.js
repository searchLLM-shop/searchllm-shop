// app/api/deal/proof/route.js — a member uploads one screenshot for their claim.
// POST {claimId, kind: "order"|"delivered", data: base64}
import { auth, currentUser } from "@clerk/nextjs/server";
import { getDealMode, dealOpenFor, addProof } from "@/lib/deal";
import { isAdminUser } from "@/lib/isAdmin";
import { DEAL } from "@/lib/dealConfig";

export async function POST(req) {
  try {
    const { userId } = await auth();
    if (!userId) return Response.json({ error: "Sign in first." }, { status: 401 });
    const mode = await getDealMode();
    const admin = mode === "test" ? isAdminUser(await currentUser()) : false;
    if (!dealOpenFor(mode, admin)) return Response.json({ error: "This offer is not open." }, { status: 403 });
    if (Number(req.headers.get("content-length") || 0) > DEAL.MAX_PROOF_BYTES * 1.5) {
      return Response.json({ error: "The image is too large." }, { status: 413 });
    }
    const body = await req.json().catch(() => ({}));
    const claimId = Number(body.claimId);
    if (!Number.isInteger(claimId)) return Response.json({ error: "Bad claim." }, { status: 400 });
    const result = await addProof(userId, claimId, body.kind, body.data);
    return result.ok ? Response.json(result) : Response.json({ error: result.reason }, { status: 400 });
  } catch (err) {
    console.error("Proof upload failed:", err.message);
    return Response.json({ error: "Could not upload. Please try again." }, { status: 500 });
  }
}
