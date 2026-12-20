"use client";

// Asks a signed-in member ONCE whether we may send offers and reminders by
// SMS. Members who signed up after the sign-in screen gained its own checkbox
// have already been asked and never see this.

import { useEffect, useState } from "react";
import { useUser } from "@clerk/nextjs";

export default function SmsOptInPrompt() {
  const { isSignedIn } = useUser();
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);

  useEffect(() => {
    if (!isSignedIn) { setShow(false); return; }
    let cancelled = false;
    fetch("/api/marketing-consent")
      .then((r) => (r.ok ? r.json() : null))
      .then((c) => { if (!cancelled && c && c.smsAsked === false) setShow(true); })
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
        body: JSON.stringify({ channel: "sms", consent }),
      });
      if (!resp.ok) throw new Error();
      setShow(false);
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
        Account texts, such as your points and gift vouchers, are already covered. May we also send you reminders to come back and occasional offers by SMS? It&apos;s optional, and you can turn it off any time in the Privacy section.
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
