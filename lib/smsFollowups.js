// lib/smsFollowups.js
//
// The two SMS follow-ups to new members who have not come back: day 2 and
// day 7. Only members who opted in to promotional SMS are ever texted.
//
// Each message is a fixed, DLT-approved template (header 629082) added in
// MSG91; we send MSG91 its template id and the number, nothing else. Changing
// the wording means registering a new template on DLT first.
//
// Env vars: MSG91_AUTH_KEY (already used for OTP). The template ids are not
// secrets; MSG91_FOLLOWUP_DAY2_ID / _DAY7_ID override them if they change.

import { getFollowupCandidates, claimFollowup, finishFollowup } from "@/lib/db";

export const FOLLOWUP_STAGES = [
  // The day ranges leave room for one missed daily run.
  { key: "day2", label: "Day 2", minDays: 2, maxDays: 3, templateId: process.env.MSG91_FOLLOWUP_DAY2_ID || "6b1f93f68ebe139188010704" },
  { key: "day7", label: "Day 7", minDays: 7, maxDays: 9, templateId: process.env.MSG91_FOLLOWUP_DAY7_ID || "6b1f937b2c58f4f6600adc62" },
];

// Promotional SMS may only go out between 10am and 9pm in India.
export function inSendingHours(now = new Date()) {
  const istHour = new Date(now.getTime() + 5.5 * 3600 * 1000).getUTCHours();
  return istHour >= 10 && istHour < 21;
}

// Sends one template to one number. "failed" means MSG91 refused it, so it is
// safe to try again; "unknown" means we cannot tell whether it went.
export async function sendTemplate(templateId, phone) {
  const digits = String(phone || "").replace(/\D/g, "").slice(-10);
  if (digits.length !== 10) return { status: "failed", detail: "No valid mobile number" };
  if (!process.env.MSG91_AUTH_KEY) return { status: "failed", detail: "MSG91_AUTH_KEY is not set" };
  try {
    const resp = await fetch("https://control.msg91.com/api/v5/flow", {
      method: "POST",
      headers: { authkey: process.env.MSG91_AUTH_KEY, "content-type": "application/json", accept: "application/json" },
      // route "1" is MSG91's promotional route. Without it these went out as
      // Transactional and failed, the promotional header being 629082.
      // short_url off: the link must reach the phone exactly as DLT approved it.
      body: JSON.stringify({ template_id: templateId, route: "1", short_url: "0", recipients: [{ mobiles: `91${digits}` }] }),
      signal: AbortSignal.timeout(10000),
    });
    const data = await resp.json().catch(() => null);
    if (data?.type === "success") return { status: "sent", detail: String(data.message || "") };
    return { status: "failed", detail: String(data?.message || `MSG91 HTTP ${resp.status}`).slice(0, 200) };
  } catch (err) {
    return { status: "unknown", detail: String(err?.message || err).slice(0, 200) };
  }
}

export async function runFollowups({ now = new Date() } = {}) {
  if (!inSendingHours(now)) return { skipped: "Outside 10am–9pm IST. Nothing was sent." };
  if (!process.env.MSG91_AUTH_KEY) return { skipped: "MSG91_AUTH_KEY is not set. Nothing was sent." };
  const results = {};
  for (const stage of FOLLOWUP_STAGES) {
    const counts = { sent: 0, failed: 0 };
    for (const member of await getFollowupCandidates(stage.key, stage.minDays, stage.maxDays)) {
      if (!(await claimFollowup(member.userId, stage.key))) continue;
      const out = await sendTemplate(stage.templateId, member.phone);
      await finishFollowup(member.userId, stage.key, out.status, out.detail);
      counts[out.status === "sent" ? "sent" : "failed"] += 1;
    }
    results[stage.key] = counts;
  }
  return { results };
}
