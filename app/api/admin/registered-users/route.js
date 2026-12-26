// app/api/admin/registered-users/route.js
//
// Every registered account: mobile, sign-up date, last activity, searches,
// points and SMS-offers choice. Admin only.
//   GET                -> JSON for the admin tab
//   GET ?format=xlsx   -> the same rows as a spreadsheet
// The spreadsheet holds full mobile numbers, so it is a plaintext file once
// downloaded: handle and store it accordingly.

import { auth, currentUser } from "@clerk/nextjs/server";
import * as XLSX from "xlsx";
import { getRegisteredUsers } from "@/lib/db";
import { isAdminUser } from "@/lib/isAdmin";

export const maxDuration = 60;
export const dynamic = "force-dynamic";

const iso = (v) => (v ? new Date(v).toISOString() : "");

export async function GET(req) {
  const { userId } = await auth();
  if (!userId) return Response.json({ error: "Not signed in" }, { status: 401 });
  if (!isAdminUser(await currentUser())) return Response.json({ error: "Forbidden" }, { status: 403 });

  let users;
  try {
    users = await getRegisteredUsers();
  } catch (err) {
    console.error("Registered users failed:", err);
    return Response.json({ error: "Could not load users", detail: String(err?.message || err) }, { status: 500 });
  }

  if (new URL(req.url).searchParams.get("format") !== "xlsx") return Response.json({ users });

  const rows = users.length
    ? users.map((u) => ({
        mobile: u.mobile || "",
        signed_up: iso(u.signedUp),
        last_active: iso(u.lastActive),
        searches: u.searches,
        confirmed_points: u.points,
        sms_offers: u.smsOffers,
        whatsapp_offers: u.whatsappOffers,
        user_id: u.userId,
      }))
    : [{ note: "No registered users yet" }];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), "Registered users");
  const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
  return new Response(buf, {
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="searchllm-registered-users.xlsx"`,
      "Cache-Control": "no-store",
    },
  });
}
