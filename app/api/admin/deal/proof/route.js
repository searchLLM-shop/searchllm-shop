// app/api/admin/deal/proof/route.js — shows one screenshot to an admin only.
// GET ?claim=<id>&kind=order|delivered
import { auth, currentUser } from "@clerk/nextjs/server";
import { getProofImage } from "@/lib/deal";
import { isAdminUser } from "@/lib/isAdmin";

export async function GET(req) {
  const { userId } = await auth();
  if (!userId) return new Response("Not signed in", { status: 401 });
  if (!isAdminUser(await currentUser())) return new Response("Forbidden", { status: 403 });
  const url = new URL(req.url);
  const claimId = Number(url.searchParams.get("claim"));
  if (!Number.isInteger(claimId)) return new Response("Bad request", { status: 400 });
  const image = await getProofImage(claimId, url.searchParams.get("kind"));
  if (!image) return new Response("No screenshot (it may have been deleted)", { status: 404 });
  return new Response(image.bytes, {
    headers: {
      "Content-Type": image.mime,
      "Content-Disposition": "inline",
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
    },
  });
}
