"use client";

// One-off DPDP consent for members who registered before it was collected, or
// when the policy changes (lib/consent.js). Shown when they try to search.
import { useState } from "react";
import ConsentCheckbox from "./ConsentCheckbox";

export default function ConsentModal({ onAccepted, onClose }) {
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  async function accept(e) {
    e.preventDefault();
    if (!consent) { setError("Please tick the box to continue."); return; }
    setError(null);
    setBusy(true);
    try {
      const resp = await fetch("/api/consent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ consent: true }),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(json.error || "Could not save your consent.");
      onAccepted();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div onClick={onClose} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.4)", display: "flex", justifyContent: "center", overflowY: "auto", padding: 12, boxSizing: "border-box", zIndex: 1000 }}>
      <form onClick={(e) => e.stopPropagation()} onSubmit={accept} style={{ background: "#fff", borderRadius: 12, padding: 24, width: 340, maxWidth: "100%", margin: "auto" }}>
        <div style={{ fontSize: 15, fontWeight: 600, marginBottom: 4 }}>One quick step before you search</div>
        <div style={{ fontSize: 12, color: "#6B7280" }}>We need your consent to use your data, as India's data protection law (DPDP Act, 2023) requires.</div>
        <ConsentCheckbox checked={consent} onChange={setConsent} />
        <button type="submit" disabled={busy || !consent} style={{ width: "100%", background: "#0F6E56", color: "#fff", border: "none", borderRadius: 8, padding: "10px 20px", fontSize: 14, fontWeight: 500, cursor: busy || !consent ? "default" : "pointer", opacity: busy || !consent ? 0.5 : 1, marginTop: 14 }}>
          {busy ? "Saving…" : "Agree and continue"}
        </button>
        {error && <div style={{ color: "#B91C1C", fontSize: 12, marginTop: 10 }}>{error}</div>}
        <button type="button" onClick={onClose} style={{ width: "100%", background: "none", border: "none", color: "#9CA3AF", fontSize: 12, marginTop: 12, cursor: "pointer" }}>Not now</button>
      </form>
    </div>
  );
}
