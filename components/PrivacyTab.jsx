"use client";

// The account drawer's Privacy tab — self-service DPDP data-principal
// rights, plus standing promotional-consent toggles. See Privacy Policy
// section 8/6D and schema.sql's privacy_requests/marketing_consent
// comments. "Access" is instant and fully self-service (a download link
// straight to /api/privacy-request/export, scoped to your own account —
// no admin step, nothing to wait on). "Delete" is a real reviewed
// request, since it's destructive and touches rows across several
// tables — tracked here so you can see its status. Promotional consent
// is separate again from both — a standing on/off preference, never
// bundled into anything mandatory.

import { useState, useEffect, useCallback } from "react";
import { useUser } from "@clerk/nextjs";
import PhoneSignInButton from "@/components/PhoneSignInButton";

const STATUS_LABEL = { pending: "Pending", fulfilled: "Completed", rejected: "Declined" };
const STATUS_COLOR = { pending: "#854F0B", fulfilled: "#0F6E56", rejected: "#A03530" };
const TYPE_LABEL = { access: "Downloaded my data", delete: "Delete my account" };

function Toggle({ checked, onChange, disabled }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      style={{
        width: 36, height: 20, borderRadius: 10, border: "none", padding: 2,
        background: checked ? "#0F6E56" : "var(--color-border-secondary)",
        cursor: disabled ? "default" : "pointer", opacity: disabled ? 0.5 : 1,
        display: "flex", justifyContent: checked ? "flex-end" : "flex-start", flexShrink: 0,
      }}
    >
      <span style={{ width: 16, height: 16, borderRadius: 8, background: "#fff" }} />
    </button>
  );
}

export default function PrivacyTab() {
  const { isSignedIn } = useUser();
  const [requests, setRequests] = useState([]);
  const [consent, setConsent] = useState(null);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [consentBusy, setConsentBusy] = useState(null); // "sms" | "whatsapp" | "email" | null
  const [error, setError] = useState(null);
  const [consentError, setConsentError] = useState(null);

  const load = useCallback(async () => {
    if (!isSignedIn) { setLoading(false); return; }
    setLoading(true);
    try {
      const [reqResp, consentResp] = await Promise.all([
        fetch("/api/privacy-request"),
        fetch("/api/marketing-consent"),
      ]);
      const reqJson = await reqResp.json();
      const consentJson = await consentResp.json();
      setRequests(reqJson.requests || []);
      setConsent(consentJson);
    } catch {
      // fails soft — the buttons still work even if history/state can't load
    } finally {
      setLoading(false);
    }
  }, [isSignedIn]);

  useEffect(() => { load(); }, [load]);

  // The download itself is a plain link (see below) — this just refreshes
  // "Your requests" a moment after, so the new entry shows up without the
  // user having to reopen the tab.
  function onDownloadClick() {
    setTimeout(load, 1200);
  }

  async function requestDeletion() {
    setSubmitting(true);
    setError(null);
    try {
      const resp = await fetch("/api/privacy-request", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "delete" }),
      });
      const json = await resp.json();
      if (!resp.ok) throw new Error(json.error || "Could not submit the request.");
      await load();
    } catch (e) {
      setError(e.message);
    } finally {
      setSubmitting(false);
    }
  }

  async function toggleConsent(channel, value) {
    setConsentBusy(channel);
    setConsentError(null);
    try {
      const resp = await fetch("/api/marketing-consent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ channel, consent: value }),
      });
      const json = await resp.json();
      if (!resp.ok) throw new Error(json.error || "Could not update that.");
      await load();
    } catch (e) {
      setConsentError(e.message);
    } finally {
      setConsentBusy(null);
    }
  }

  if (!isSignedIn) {
    return (
      <div style={{ textAlign: "center", padding: "40px 16px" }}>
        <h2 style={{ fontSize: 18, fontWeight: 500, marginBottom: 8 }}>Your data, your rights</h2>
        <p style={{ fontSize: 13, color: "var(--color-text-secondary)", maxWidth: 420, margin: "0 auto 16px", lineHeight: 1.7 }}>
          Sign in to download a copy of your data or ask us to delete your account.
        </p>
        <PhoneSignInButton>
          <button style={{ background: "#0F6E56", color: "#fff", border: "none", borderRadius: 8, padding: "9px 20px", fontSize: 13, fontWeight: 500, cursor: "pointer" }}>
            Sign in
          </button>
        </PhoneSignInButton>
      </div>
    );
  }

  const deletePending = requests.some((r) => r.request_type === "delete" && r.status === "pending");

  return (
    <div>
      <h2 style={{ fontSize: 18, fontWeight: 500, marginBottom: 8 }}>Your data, your rights</h2>
      <p style={{ fontSize: 13, color: "var(--color-text-secondary)", lineHeight: 1.7, marginBottom: 16 }}>
        Under India&apos;s Digital Personal Data Protection Act, 2023, you can download a copy of the data we hold
        about you, or ask us to delete your account and its data. See the{" "}
        <a href="/privacy" style={{ color: "#0F6E56" }}>Privacy Policy</a> for details, or email{" "}
        <a href="mailto:deploy@pibitsai.com" style={{ color: "#0F6E56" }}>deploy@pibitsai.com</a> directly at any time.
      </p>

      <div style={{ display: "flex", gap: 10, flexWrap: "wrap", marginBottom: 22 }}>
        <a
          href="/api/privacy-request/export"
          onClick={onDownloadClick}
          style={{ background: "#0F6E56", color: "#fff", border: "none", borderRadius: 8, padding: "9px 16px", fontSize: 13, fontWeight: 500, textDecoration: "none", display: "inline-block" }}
        >
          Download my data
        </a>
        <button
          onClick={requestDeletion}
          disabled={submitting || deletePending}
          style={{ background: "#fff", color: "#A03530", border: "1px solid #A03530", borderRadius: 8, padding: "9px 16px", fontSize: 13, fontWeight: 500, cursor: deletePending ? "default" : "pointer", opacity: deletePending ? 0.5 : 1 }}
        >
          {deletePending ? "Request pending…" : submitting ? "Submitting…" : "Delete my account and data"}
        </button>
      </div>

      {error && <div style={{ color: "#A03530", fontSize: 12, marginBottom: 14 }}>{error}</div>}

      {!loading && consent && (
        <div style={{ marginBottom: 22 }}>
          <div style={{ fontSize: 13, fontWeight: 500, marginBottom: 2 }}>Promotional messages</div>
          <div style={{ fontSize: 11, color: "var(--color-text-tertiary)", marginBottom: 10 }}>
            Entirely optional — off by default, and turning these off never affects your account or any redemption.
          </div>
          <div style={{ border: "0.5px solid var(--color-border-tertiary)", borderRadius: 10, overflow: "hidden" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "10px 12px" }}>
              <div>
                <div style={{ fontSize: 12 }}>SMS to your registered number</div>
                <div style={{ fontSize: 10, color: "var(--color-text-tertiary)" }}>Reminders to come back and occasional offers by text (account texts are separate)</div>
              </div>
              <Toggle checked={consent.smsConsent} disabled={consentBusy === "sms"} onChange={(v) => toggleConsent("sms", v)} />
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "10px 12px", borderTop: "0.5px solid var(--color-border-tertiary)" }}>
              <div>
                <div style={{ fontSize: 12 }}>WhatsApp on your registered number</div>
                <div style={{ fontSize: 10, color: "var(--color-text-tertiary)" }}>Offers, reminders and news of SearchLLM.shop on WhatsApp</div>
              </div>
              <Toggle checked={consent.whatsappConsent} disabled={consentBusy === "whatsapp"} onChange={(v) => toggleConsent("whatsapp", v)} />
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "10px 12px", borderTop: "0.5px solid var(--color-border-tertiary)" }}>
              <div>
                <div style={{ fontSize: 12 }}>Email {consent.marketingEmail ? `(${consent.marketingEmail})` : ""}</div>
                <div style={{ fontSize: 10, color: "var(--color-text-tertiary)" }}>
                  {consent.marketingEmail
                    ? "Occasional offers and updates by email"
                    : "Set an email and opt in at your next voucher redemption"}
                </div>
              </div>
              <Toggle
                checked={consent.emailConsent}
                disabled={consentBusy === "email" || !consent.marketingEmail}
                onChange={(v) => toggleConsent("email", v)}
              />
            </div>
          </div>
          {consentError && <div style={{ color: "#A03530", fontSize: 12, marginTop: 8 }}>{consentError}</div>}
        </div>
      )}

      {!loading && requests.length > 0 && (
        <div>
          <div style={{ fontSize: 12, fontWeight: 500, marginBottom: 8, color: "var(--color-text-tertiary)" }}>Your requests</div>
          <div style={{ border: "0.5px solid var(--color-border-tertiary)", borderRadius: 10, overflow: "hidden" }}>
            {requests.map((r, i) => (
              <div key={r.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "8px 12px", fontSize: 12, borderTop: i === 0 ? "none" : "0.5px solid var(--color-border-tertiary)" }}>
                <span>{TYPE_LABEL[r.request_type] || r.request_type}</span>
                <span style={{ color: STATUS_COLOR[r.status], fontWeight: 500 }}>{STATUS_LABEL[r.status] || r.status}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
