// app/api/admin/sms-followups/route.js
//
// The day-2 / day-7 SMS follow-ups (lib/smsFollowups.js).
//   GET  with "Authorization: Bearer <CRON_SECRET>" (Vercel Cron, 11:00 IST
//        daily, see vercel.json) -> sends what is due.
//   GET  as an admin -> counts only, sends nothing.
//   POST as an admin -> {action:"test", stage} texts the admin's OWN number;
//        {action:"run"} sends what is due now.

import { auth, currentUser } from "@clerk/nextjs/server";
import { isAdminUser } from "@/lib/isAdmin";
import { getFollowupCandidates, getFollowupStats, getDecryptedPhoneForUser } from "@/lib/db";
import { FOLLOWUP_STAGES, runFollowups, sendTemplate, inSendingHours } from "@/lib/smsFollowups";
import { purgeOldProofs } from "@/lib/deal";

export const maxDuration = 60;
export const dynamic = "force-dynamic";

function isCronAuthorized(req) {
  return process.env.CRON_SECRET && req.headers.get("authorization") === `Bearer ${process.env.CRON_SECRET}`;
}

async function adminId() {
  const { userId } = await auth();
  if (!userId) return { error: Response.json({ error: "Not signed in" }, { status: 401 }) };
  if (!isAdminUser(await currentUser())) return { error: Response.json({ error: "Forbidden" }, { status: 403 }) };
  return { userId };
}

export async function GET(req) {
  if (isCronAuthorized(req)) {
    // the daily run also clears expired offer screenshots
    await purgeOldProofs().catch((e) => console.error("Screenshot purge failed:", e.message));
    return Response.json(await runFollowups());
  }

  const who = await adminId();
  if (who.error) return who.error;

  const stats = await getFollowupStats();
  const stages = [];
  for (const s of FOLLOWUP_STAGES) {
    const row = stats.find((r) => r.stage === s.key);
    stages.push({
      key: s.key,
      label: s.label,
      due: (await getFollowupCandidates(s.key, s.minDays, s.maxDays)).length,
      sent: row?.sent || 0,
      failed: row?.failed || 0,
      cameBack: row?.came_back || 0,
      lastError: row?.last_error || null,
    });
  }
  return Response.json({
    stages,
    automatic: Boolean(process.env.CRON_SECRET),
    msg91: Boolean(process.env.MSG91_AUTH_KEY),
    inSendingHours: inSendingHours(),
  });
}

export async function POST(req) {
  const who = await adminId();
  if (who.error) return who.error;
  const body = await req.json().catch(() => ({}));

  if (body.action === "test") {
    const stage = FOLLOWUP_STAGES.find((s) => s.key === body.stage);
    if (!stage) return Response.json({ error: "Unknown message" }, { status: 400 });
    const phone = await getDecryptedPhoneForUser(who.userId);
    if (!phone) return Response.json({ error: "Your account has no mobile number. Sign in with your mobile to test." }, { status: 400 });
    const out = await sendTemplate(stage.templateId, phone);
    if (out.status !== "sent") return Response.json({ error: out.detail }, { status: 502 });
    return Response.json({ ok: true });
  }

  if (body.action === "run") return Response.json(await runFollowups());

  return Response.json({ error: "Unknown action" }, { status: 400 });
}
