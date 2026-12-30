"use client";

// Asks a signed-in member whether we may send offers and reminders by SMS and
// WhatsApp. The server decides when (lib/db.js promptChannels): once, then at
// most twice more, 30 days apart, after a "no"; never after they switch it off.

import { useEffect, useState } from "react";
import { useUser } from "@clerk/nextjs";

export default function SmsOptInPrompt() {
  const { isSignedIn } = useUser();
  const [show, setShow] = useState(null); // null, or the channels to ask about
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);

  useEffect(() => {
    if (!isSignedIn) { setShow(null); return; }
    let cancelled = false;
    fetch("/api/marketing-consent")
      .then((r) => (r.ok ? r.json() : null))
      .then((c) => {
        if (cancelled || !c) return;
        if (c.askNow?.length) setShow(c.askNow);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [isSignedIn]);

  async function answer(consent) {
    setBusy(true);
    setMessage(null);
    try {
      const resp = await fetch("/api/marketing-consent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ channel: "prompt", consent }),
      });
      if (!resp.ok) throw new Error();
      setShow(null);
    } catch {
      setMessage("That didn't save. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  if (!show) return null;
  return (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center", justifyContent: "space-between", background: "var(--color-background-secondary)", border: "0.5px solid var(--color-border-tertiary)", borderRadius: 12, padding: "12px 16px", marginBottom: 14 }}>
      <div style={{ fontSize: 13, color: "var(--color-text-secondary)", lineHeight: 1.6, flex: "1 1 260px" }}>
        Want to hear about more deals? May we send you deal alerts, offers and reminders by {show.map((c) => (c === "sms" ? "SMS" : "WhatsApp")).join(" and ")}, on your registered number?
        {" "}It&apos;s optional, and you can turn it off any time in the Privacy section.
        {message && <div style={{ color: "#A03530", fontSize: 12 }}>{message}</div>}
      </div>
      <div style={{ display: "flex", gap: 8 }}>
        <button
          disabled={busy}
          onClick={() => answer(true)}
          style={{ background: "#0F6E56", border: "none", borderRadius: 6, padding: "7px 16px", cursor: "pointer", fontSize: 12, color: "#fff", fontWeight: 500, whiteSpace: "nowrap" }}
        >
          Yes, send them
        </button>
        <button
          disabled={busy}
          onClick={() => answer(false)}
          style={{ background: "none", border: "0.5px solid var(--color-border-secondary)", borderRadius: 6, padding: "7px 12px", cursor: "pointer", fontSize: 12, color: "var(--color-text-secondary)", whiteSpace: "nowrap" }}
        >
          No thanks
        </button>
      </div>
    </div>
  );
}
