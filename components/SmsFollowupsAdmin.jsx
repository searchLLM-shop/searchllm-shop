"use client";

// Admin: the day-2 and day-7 SMS follow-ups. Shows what was sent, who came
// back, and who is due; can text a test to the admin's own number.

import { useState, useEffect, useCallback } from "react";

const cell = { padding: "8px 12px", fontSize: 12, borderTop: "0.5px solid var(--color-border-tertiary)" };
const head = { padding: "8px 12px", fontSize: 10, textTransform: "uppercase", letterSpacing: "0.04em", color: "var(--color-text-tertiary)", background: "var(--color-background-tertiary)", textAlign: "left" };
const btn = { padding: "6px 12px", fontSize: 12, borderRadius: 7, border: "0.5px solid var(--color-border-secondary)", background: "var(--color-background-primary)", cursor: "pointer" };

export default function SmsFollowupsAdmin() {
  const [data, setData] = useState(null);
  const [message, setMessage] = useState(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const resp = await fetch("/api/admin/sms-followups");
      const json = await resp.json();
      if (!resp.ok) throw new Error(json.error || "Failed to load");
      setData(json);
    } catch (e) {
      setMessage(e.message);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  async function post(body, done) {
    setBusy(true);
    setMessage(null);
    try {
      const resp = await fetch("/api/admin/sms-followups", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const json = await resp.json();
      if (!resp.ok) throw new Error(json.error || "Failed");
      setMessage(done(json));
      await load();
    } catch (e) {
      setMessage(e.message);
    } finally {
      setBusy(false);
    }
  }

  const due = data?.stages.reduce((n, s) => n + s.due, 0) || 0;

  return (
    <div>
      <p style={{ fontSize: 12, color: "var(--color-text-secondary)", marginTop: 0 }}>
        Texts members who opted in to SMS and have not come back, 2 days and 7 days after signing up. Sent daily at 11am IST.
      </p>
      {data && !data.automatic && <p style={{ fontSize: 12, color: "#B42318" }}>CRON_SECRET is not set in Vercel, so nothing is sent automatically.</p>}
      {data && !data.msg91 && <p style={{ fontSize: 12, color: "#B42318" }}>MSG91_AUTH_KEY is not set, so nothing can be sent.</p>}
      {message && <p style={{ fontSize: 12 }}>{message}</p>}
      {!data ? (
        <p style={{ fontSize: 12 }}>Loading…</p>
      ) : (
        <>
          <table style={{ borderCollapse: "collapse", width: "100%", border: "0.5px solid var(--color-border-tertiary)" }}>
            <thead>
              <tr>{["Message", "Due now", "Sent", "Came back", "Failed", ""].map((h) => <th key={h} style={head}>{h}</th>)}</tr>
            </thead>
            <tbody>
              {data.stages.map((s) => (
                <tr key={s.key}>
                  <td style={cell}>{s.label}</td>
                  <td style={cell}>{s.due}</td>
                  <td style={cell}>{s.sent}</td>
                  <td style={cell}>{s.cameBack}</td>
                  <td style={cell}>{s.failed}{s.lastError ? ` (${s.lastError})` : ""}</td>
                  <td style={cell}>
                    <button style={btn} disabled={busy} onClick={() => post({ action: "test", stage: s.key }, () => "MSG91 accepted the test. Check your phone.")}>
                      Send test to my number
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <button
            style={{ ...btn, marginTop: 12 }}
            disabled={busy || !due || !data.inSendingHours}
            onClick={() => {
              if (window.confirm(`Send ${due} SMS to members now?`)) {
                post({ action: "run" }, (json) => json.skipped || "Done.");
              }
            }}
          >
            Send what is due now
          </button>
          {!data.inSendingHours && <span style={{ fontSize: 11, marginLeft: 10 }}>Available 10am–9pm IST.</span>}
        </>
      )}
    </div>
  );
}
