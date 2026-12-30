"use client";

// Drop-in replacement for Clerk's <SignInButton mode="modal"> (2026-09-22,
// RBI data-localization fix — see lib/phoneAuth.js's header comment for
// the full story). Same API shape — wrap a single <button> child exactly
// as SignInButton was used everywhere in this app — so every call site
// only needed its import swapped, not its JSX restructured.
//
// Clerk still issues the actual session (useSignIn's "ticket" strategy,
// verified against Clerk's current docs 2026-09-22) — this only changes
// how the phone number itself is collected and verified: entirely
// through our own /api/auth/send-otp and /api/auth/verify-otp, on our
// own India-hosted infrastructure, so the real number is never sent to
// Clerk at all.

import { useState, cloneElement, useEffect } from "react";
import { useSignIn } from "@clerk/nextjs";
import ConsentCheckbox from "./ConsentCheckbox";
import { logStep, trackMetaRegistration } from "@/lib/track";
import { DealOffer, useDealOffer } from "./DealBanner";

const inputStyle = {
  width: "100%", padding: "10px 12px", fontSize: 14, borderRadius: 8,
  border: "1px solid #D1D5DB", outline: "none", boxSizing: "border-box",
};
const primaryButtonStyle = {
  width: "100%", background: "#0F6E56", color: "#fff", border: "none",
  borderRadius: 8, padding: "10px 20px", fontSize: 14, fontWeight: 500,
  cursor: "pointer", marginTop: 12,
};

// Keeps a visitor's place if the page reloads while they are reading their SMS
// (common in the Facebook/Instagram in-app browser, which can reload when they
// switch apps and back). Held in this tab's session storage only, for a few
// minutes (a code lasts 5), and cleared the moment they finish or cancel.
const PROGRESS_KEY = "sllm_otp_progress";
const PROGRESS_MAX_AGE_MS = 8 * 60 * 1000;
function readProgress() {
  try {
    const p = JSON.parse(sessionStorage.getItem(PROGRESS_KEY) || "null");
    if (p?.phone && Date.now() - (p.t || 0) < PROGRESS_MAX_AGE_MS) return p;
  } catch { /* storage unavailable */ }
  return null;
}
function saveProgress(p) {
  try { sessionStorage.setItem(PROGRESS_KEY, JSON.stringify({ ...p, t: Date.now() })); } catch { /* storage unavailable */ }
}
function clearProgress() {
  try { sessionStorage.removeItem(PROGRESS_KEY); } catch { /* storage unavailable */ }
}
export function otpInProgress() {
  return readProgress() !== null;
}

export default function PhoneSignInButton({ children }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      {cloneElement(children, { onClick: () => setOpen(true) })}
      {open && <PhoneAuthModal onClose={() => setOpen(false)} />}
    </>
  );
}

export function PhoneAuthModal({ onClose, onSignedIn, title, subtitle, required = false }) {
  const { signIn, setActive, isLoaded } = useSignIn();
  // Picks up where they left off if the page reloaded after the code was sent.
  const [step, setStep] = useState(() => (readProgress() ? "otp" : "phone")); // "phone" | "otp"
  const [phone, setPhone] = useState(() => readProgress()?.phone || "");
  const [code, setCode] = useState("");
  const [consent, setConsent] = useState(() => readProgress()?.consent === true); // DPDP consent, required and never pre-ticked
  const [notice, setNotice] = useState(null);
  const offer = useDealOffer(); // "Steal a Deal", shown on the register window while it is open
  const [smsOptIn, setSmsOptIn] = useState(() => readProgress()?.smsOptIn === true); // optional, never pre-ticked
  // A number whose consent is already on record is not asked to tick again, on
  // any phone or browser: the server is asked once a full number is typed.
  const [needConsent, setNeedConsent] = useState(false); // the server insisted on the tick
  const [consentOnFile, setConsentOnFile] = useState(null); // the number it is on file for
  const tenDigits = phone.replace(/\D/g, "").slice(-10);
  useEffect(() => {
    if (!/^[6-9]\d{9}$/.test(tenDigits)) return;
    let stale = false;
    fetch("/api/auth/consent-needed", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phone: tenDigits }),
    })
      .then((r) => r.json())
      .then((j) => { if (!stale && j?.needed === false) setConsentOnFile(tenDigits); })
      .catch(() => {}); // unknown: the box stays
    return () => { stale = true; };
  }, [tenDigits]);
  const askConsent = needConsent || consentOnFile !== tenDigits;
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  async function sendOtp(e) {
    e.preventDefault();
    if (askConsent && !consent) { setError("Please tick the consent box to continue."); return; }
    setError(null);
    setBusy(true);
    try {
      const resp = await fetch("/api/auth/send-otp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone, consent }),
      });
      const json = await resp.json();
      if (json.needConsent) setNeedConsent(true);
      if (!resp.ok) throw new Error(json.error || "Could not send the code.");
      saveProgress({ phone, consent, smsOptIn });
      setStep("otp");
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function resendOtp() {
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const resp = await fetch("/api/auth/send-otp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone, consent }),
      });
      const json = await resp.json();
      if (json.needConsent) { setNeedConsent(true); setStep("phone"); }
      if (!resp.ok) throw new Error(json.error || "Could not send the code.");
      saveProgress({ phone, consent, smsOptIn });
      setNotice("We sent you a new code.");
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  function close() {
    clearProgress();
    onClose();
  }

  async function verifyOtp(e) {
    e.preventDefault();
    if (!isLoaded) return;
    setError(null);
    setBusy(true);
    try {
      const resp = await fetch("/api/auth/verify-otp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone, code, consent, smsOptIn }),
      });
      const json = await resp.json();
      if (json.needConsent) { setNeedConsent(true); setStep("phone"); }
      if (!resp.ok) throw new Error(json.error || "Incorrect code.");

      // Exchange the short-lived Clerk sign-in token for a real session —
      // Clerk's documented "ticket" strategy for custom auth flows.
      const attempt = await signIn.create({ strategy: "ticket", ticket: json.signInToken });
      if (attempt.status === "complete") {
        await setActive({ session: attempt.createdSessionId });
        clearProgress();
        logStep("signup_completed");
        if (json.isNew) trackMetaRegistration(); // only brand-new accounts, not returning sign-ins
        onSignedIn?.();
        onClose();
      } else {
        throw new Error("Sign-in could not be completed — please try again.");
      }
    } catch (err) {
      setError(err.message || "Something went wrong — please try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      onClick={required ? undefined : close}
      style={{
        position: "fixed", inset: 0, background: "rgba(0,0,0,0.4)",
        display: "flex", justifyContent: "center", overflowY: "auto", padding: 12, boxSizing: "border-box", zIndex: 1000,
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{ background: "#fff", borderRadius: 12, padding: 24, width: 320, maxWidth: "100%", margin: "auto" }}
      >
        <div style={{ fontSize: 15, fontWeight: 600, marginBottom: 4 }}>
          {step === "phone" ? (title || "Sign in with your phone") : "Enter the code"}
        </div>
        {step === "phone" && offer && <DealOffer />}
        {step === "phone" && !offer && subtitle && (
          <div style={{ fontSize: 12, color: "#0F6E56", lineHeight: 1.5, marginBottom: 6 }}>{subtitle}</div>
        )}
        <div style={{ fontSize: 12, color: "#6B7280", marginBottom: 16 }}>
          {step === "phone"
            ? "We'll text you a one-time code."
            : `Sent to ${phone} — valid for 5 minutes.`}
        </div>

        {step === "phone" ? (
          <form onSubmit={sendOtp}>
            <input
              type="tel"
              inputMode="numeric"
              autoComplete="tel-national"
              placeholder="10-digit mobile number"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              style={inputStyle}
              autoFocus
              required
            />
            {askConsent ? (
              <>
              <ConsentCheckbox checked={consent} onChange={setConsent} />
              <label style={{ display: "flex", alignItems: "flex-start", gap: 8, fontSize: 12, color: "#374151", marginTop: 12, lineHeight: 1.5, cursor: "pointer" }}>
                <input type="checkbox" checked={smsOptIn} onChange={(e) => setSmsOptIn(e.target.checked)} style={{ marginTop: 2, flexShrink: 0 }} />
                <span><strong>{offer ? "Want more deals like this?" : "Don't miss out on deals:"}</strong> tick to get deal alerts, offers and reminders by SMS and WhatsApp. Optional. Without this tick you will not hear about them.</span>
              </label>
              </>
            ) : (
              <div style={{ fontSize: 12, color: "#6B7280", marginTop: 12, lineHeight: 1.5 }}>
                Welcome back. This number already agreed to our <a href="/privacy" target="_blank" style={{ color: "#0F6E56" }}>Privacy Policy</a>.
              </div>
            )}
            <button type="submit" disabled={busy || (askConsent && !consent)} style={{ ...primaryButtonStyle, opacity: busy || (askConsent && !consent) ? 0.5 : 1, cursor: busy || (askConsent && !consent) ? "default" : "pointer" }}>
              {busy ? "Sending…" : "Send code"}
            </button>
          </form>
        ) : (
          <form onSubmit={verifyOtp}>
            <input
              type="text"
              inputMode="numeric"
              pattern="[0-9]*"
              autoComplete="one-time-code"
              name="otp"
              maxLength={8}
              placeholder="Enter the code"
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
              style={{ ...inputStyle, fontSize: 18, letterSpacing: 4, textAlign: "center" }}
              autoFocus
              required
            />
            <button type="submit" disabled={busy} style={{ ...primaryButtonStyle, opacity: busy ? 0.6 : 1 }}>
              {busy ? "Verifying…" : "Verify & sign in"}
            </button>
            <button
              type="button"
              onClick={resendOtp}
              disabled={busy}
              style={{ width: "100%", background: "none", border: "none", color: "#0F6E56", fontSize: 12, marginTop: 10, cursor: "pointer", textDecoration: "underline" }}
            >
              Didn't get it? Send a new code
            </button>
            <button
              type="button"
              onClick={() => { clearProgress(); setStep("phone"); setCode(""); setError(null); setNotice(null); }}
              style={{ width: "100%", background: "none", border: "none", color: "#6B7280", fontSize: 12, marginTop: 6, cursor: "pointer", textDecoration: "underline" }}
            >
              Use a different number
            </button>
          </form>
        )}

        {notice && !error && <div style={{ color: "#0F6E56", fontSize: 12, marginTop: 10 }}>{notice}</div>}
        {error && <div style={{ color: "#B91C1C", fontSize: 12, marginTop: 10 }}>{error}</div>}

        {required ? (
          step === "phone" && (
            <div style={{ fontSize: 12, color: "#6B7280", marginTop: 12, textAlign: "center" }}>Already registered? Enter your number to sign in.</div>
          )
        ) : (
          <button
            type="button"
            onClick={close}
            style={{ width: "100%", background: "none", border: "none", color: "#9CA3AF", fontSize: 12, marginTop: 14, cursor: "pointer" }}
          >
            Cancel
          </button>
        )}
      </div>
    </div>
  );
}
