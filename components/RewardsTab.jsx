"use client";

// The Rewards tab. Three states: signed out (sign-in prompt), signed in but
// not a member (explainer + explicit consent + join), member (balances,
// redemption, history). Points come from search and click activity ONLY
// (2026-08-25: purchase points removed entirely — only Awin's conversion
// feed was ever actually verified, vCommission's and Amazon's were not, so
// paying points on an unverifiable purchase claim was the problem) —
// points are credited immediately, there is no pending/confirm cycle.
//
// Flat platform-fee model (2026-08-25): there is no Plus plan. Points
// accumulate free from 0, but earning pauses at every 250-point boundary
// (0-250, 250-500, ...) until that block's ₹399 platform fee is paid — a
// one-way ratchet, never re-locks. Paying a block both unlocks it for
// redemption and lets earning resume into the next block. Redemption needs
// no plan check: it's just a balance check against whatever's available.

import { useState, useEffect, useCallback } from "react";
import { useUser } from "@clerk/nextjs";
import PhoneSignInButton from "@/components/PhoneSignInButton";
import { LOYALTY } from "@/lib/constants";
import { INDIA_STATES } from "@/lib/indiaStates";
import { addressProblems, splitAddress } from "@/lib/address";

const n = (v) => Number(v || 0).toLocaleString();


function VoucherShowcase({ caption }) {
  const byCategory = {};
  for (const v of LOYALTY.VOUCHER_CATALOG) {
    (byCategory[v.category] = byCategory[v.category] || []).push(v.brand);
  }
  return (
    <div style={{ marginTop: 22 }}>
      <div style={{ fontSize: 13, fontWeight: 500, marginBottom: 2 }}>The voucher wall</div>
      <div style={{ fontSize: 11, color: "var(--color-text-tertiary)", marginBottom: 10 }}>{caption}</div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 10 }}>
        {Object.entries(byCategory).map(([category, brands]) => (
          <div key={category} style={{ border: "0.5px solid var(--color-border-tertiary)", borderRadius: 10, padding: "12px 14px", background: "var(--color-background-secondary)" }}>
            <div style={{ fontSize: 10, textTransform: "uppercase", letterSpacing: "0.05em", color: "#854F0B", marginBottom: 6 }}>{category}</div>
            <div style={{ fontSize: 13, fontWeight: 500, lineHeight: 1.6 }}>{brands.join(" · ")}</div>
          </div>
        ))}
      </div>
      <div style={{ fontSize: 11, color: "var(--color-text-tertiary)", marginTop: 10 }}>
        Voucher values: {LOYALTY.DENOMINATIONS.map((d) => `₹${d.toLocaleString()}`).join(", ")}.
      </div>
    </div>
  );
}

// The member's receipts / tax invoices for platform-fee payments. Renders
// nothing until there is at least one, so it never adds clutter for members
// who haven't paid. Each opens a printable page (/invoice/[id]).
function PaymentDocuments() {
  const [docs, setDocs] = useState([]);
  useEffect(() => {
    fetch("/api/payments")
      .then((r) => (r.ok ? r.json() : { documents: [] }))
      .then((d) => setDocs(d.documents || []))
      .catch(() => {});
  }, []);
  if (!docs.length) return null;
  return (
    <div style={{ marginBottom: 20 }}>
      <div style={{ fontSize: 13, fontWeight: 500, marginBottom: 8 }}>Payments &amp; invoices</div>
      <div style={{ border: "0.5px solid var(--color-border-tertiary)", borderRadius: 10, overflow: "hidden" }}>
        {docs.map((d, i) => (
          <div key={d.id} style={{ display: "flex", gap: 10, alignItems: "center", padding: "8px 12px", fontSize: 12, borderTop: i === 0 ? "none" : "0.5px solid var(--color-border-tertiary)" }}>
            <span style={{ flex: 1, minWidth: 0 }}>
              {d.docType === "tax_invoice" ? "Tax invoice" : "Receipt"} · {d.docNumber}
            </span>
            <span style={{ fontWeight: 600 }}>₹{(d.amountPaise / 100).toLocaleString("en-IN")}</span>
            <span style={{ fontSize: 11, color: "var(--color-text-tertiary)" }}>{new Date(d.paidAt).toLocaleDateString()}</span>
            <a href={`/invoice/${d.id}`} target="_blank" rel="noopener noreferrer" style={{ fontSize: 11, color: "#0F6E56", textDecoration: "underline", whiteSpace: "nowrap" }}>
              View
            </a>
            <a href={`/api/payments/${d.id}/pdf`} download style={{ fontSize: 11, color: "#0F6E56", textDecoration: "underline", whiteSpace: "nowrap" }}>
              Download PDF
            </a>
          </div>
        ))}
      </div>
    </div>
  );
}

export default function RewardsTab() {
  const { isSignedIn } = useUser();
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [consentChecked, setConsentChecked] = useState(false);
  const [voucherType, setVoucherType] = useState("");
  const [busy, setBusy] = useState(false);
  const [payingFee, setPayingFee] = useState(false);
  const [notice, setNotice] = useState(null);
  // RBI KYC confirmation step. Mobile is locked (read from our own
  // encrypted user_identities copy — the account's own verified sign-in
  // identifier, never client-typed). First/last name, email and the
  // postal address are all typed here and reconfirmed on every
  // redemption — 2026-09-29: first/last name moved off Clerk's own
  // profile UI onto this form, same treatment as email/address already
  // had (see app/api/rewards/route.js's redeem handler for why: it was
  // also the app's one remaining Clerk-branded UI surface). Prefilled
  // from storedKyc below for convenience on a repeat redemption, but
  // never trusted blindly — the server independently validates whatever
  // is actually submitted.
  const [pendingDenom, setPendingDenom] = useState(null);
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [address, setAddress] = useState("");
  const [stateCode, setStateCode] = useState("");
  const [city, setCity] = useState("");
  const [pincode, setPincode] = useState("");
  const [email, setEmail] = useState("");
  // Unchecked by default, always — this is a separate, specific opt-in
  // for promotional email, never implied by redeeming itself. See
  // schema.sql's marketing_consent comment.
  const [marketingEmailConsent, setMarketingEmailConsent] = useState(false);
  // Real phone, decrypted server-side from user_identities (2026-09-22) —
  // NOT from Clerk any more, which no longer holds it at all (see
  // schema.sql's user_identities comment). Piggy-backed on /api/usage,
  // already fetched elsewhere on every page load.
  const [accountPhone, setAccountPhone] = useState("");

  const accountKycComplete = Boolean(firstName.trim() && lastName.trim() && accountPhone);
  const emailValid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
  // Everything still needed before a voucher can be requested; the server
  // checks the same things.
  const missing = [
    !firstName.trim() && "first name",
    !lastName.trim() && "last name",
    !emailValid && "valid email",
    ...addressProblems({ address, city, pincode, stateCode }),
  ].filter(Boolean);

  const load = useCallback(async () => {
    if (!isSignedIn) { setLoading(false); return; }
    setLoading(true);
    setError(null);
    try {
      const resp = await fetch("/api/rewards");
      const json = await resp.json();
      if (!resp.ok) throw new Error(json.error || "Failed to load");
      setData(json);
      if (!voucherType && json.config?.VOUCHER_CATALOG?.length) setVoucherType(json.config.VOUCHER_CATALOG[0].brand);
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
    try {
      const usageResp = await fetch("/api/usage");
      const usageJson = await usageResp.json();
      if (usageJson.phone) setAccountPhone(usageJson.phone);
    } catch (e) {
      console.error("Phone lookup failed:", e.message);
    }
  }, [isSignedIn]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { load(); }, [load]);

  async function act(body, successMsg) {
    setBusy(true);
    setNotice(null);
    try {
      const resp = await fetch("/api/rewards", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const json = await resp.json();
      if (!resp.ok) throw new Error(json.error || "Failed");
      setNotice(successMsg);
      await load();
    } catch (e) {
      setNotice(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function payPlatformFee() {
    setPayingFee(true);
    setNotice(null);
    try {
      const resp = await fetch("/api/checkout", { method: "POST" });
      const json = await resp.json();
      if (json.url) {
        window.location.href = json.url;
        return;
      }
      throw new Error(json.detail || json.error || "Checkout did not return a payment link");
    } catch (e) {
      setNotice(e.message || "Couldn't start the payment. Please try again.");
      setPayingFee(false);
    }
  }

  if (!isSignedIn) {
    return (
      <div style={{ textAlign: "center", padding: "40px 16px" }}>
        <h2 style={{ fontSize: 18, fontWeight: 500, marginBottom: 8 }}>Earn points just by researching</h2>
        <p style={{ fontSize: 13, color: "var(--color-text-secondary)", maxWidth: 460, margin: "0 auto 16px", lineHeight: 1.7 }}>
          Members earn points on every pick and every recommended-product link they click — redeemable for Amazon Pay, Nykaa, BigBasket, MakeMyTrip and BookMyShow vouchers. Sign in to join, free.
        </p>
        <p style={{ fontSize: 12, color: "var(--color-text-tertiary)", maxWidth: 460, margin: "0 auto 16px", lineHeight: 1.7 }}>
          Separately, worth knowing: brands don&apos;t pay to be featured or clicked, and we only earn anything ourselves when you actually buy — that revenue never influences which product we recommend.
        </p>
        <PhoneSignInButton>
          <button style={{ background: "#0F6E56", color: "#fff", border: "none", borderRadius: 8, padding: "9px 20px", fontSize: 13, fontWeight: 500, cursor: "pointer" }}>
            Sign in to get started
          </button>
        </PhoneSignInButton>
        <div style={{ maxWidth: 560, margin: "0 auto", textAlign: "left" }}>
          <VoucherShowcase caption={`What points turn into — earn free from your first pick, every ${LOYALTY.POINTS_BLOCK_SIZE} points is a ₹${LOYALTY.PLATFORM_FEE_INR} platform fee away from a complimentary voucher.`} />
        </div>
      </div>
    );
  }

  if (loading) return <div style={{ padding: 24, textAlign: "center", color: "var(--color-text-tertiary)", fontSize: 13 }}>Loading…</div>;
  if (error) return <div style={{ padding: 12, background: "#FDF3F2", border: "0.5px solid #E8C9C6", borderRadius: 8, color: "#A03530", fontSize: 12 }}>{error}</div>;
  if (!data) return null;

  const cfg = data.config || {};
  const blockSize = cfg.POINTS_BLOCK_SIZE || LOYALTY.POINTS_BLOCK_SIZE;
  const feeInr = cfg.PLATFORM_FEE_INR || LOYALTY.PLATFORM_FEE_INR;

  if (!data.isMember) {
    return (
      <div style={{ maxWidth: 560 }}>
        <h2 style={{ fontSize: 18, fontWeight: 500, marginBottom: 8 }}>Join the rewards programme</h2>
        <p style={{ fontSize: 13, color: "var(--color-text-secondary)", lineHeight: 1.8, marginBottom: 8 }}>
          Earn points two ways, the same rate for everyone: <strong>every pick you research</strong> ({cfg.POINTS?.SEARCH} points each) and <strong>every recommended product link you click</strong> ({cfg.POINTS?.CLICK} points, once per product per day). Purchases earn no points — nothing about what you buy is linked to your rewards balance. 1 point = ₹1 of voucher value. Points build up free from zero, but pause at every {blockSize}-point mark ({blockSize}, {blockSize * 2}, …) until you pay a ₹{feeInr} platform fee for that block — paying unlocks that block&apos;s voucher and lets earning carry on into the next one.
        </p>
        <p style={{ fontSize: 12, color: "var(--color-text-tertiary)", lineHeight: 1.7, marginBottom: 8 }}>
          Separately, worth knowing: brands don&apos;t pay to be featured or clicked, and we only earn anything ourselves when you actually buy — that&apos;s also why the pick you&apos;re shown is never influenced by which one pays us more.
        </p>
        <p style={{ fontSize: 12, color: "var(--color-text-tertiary)", lineHeight: 1.7, marginBottom: 14 }}>
          Redeeming a voucher uses the first name, last name and mobile on your account, plus an email and postal address you confirm each time — a gift-voucher rule set by the RBI in India, not something we chose.
        </p>
        <label style={{ display: "flex", gap: 8, alignItems: "flex-start", fontSize: 12, color: "var(--color-text-secondary)", lineHeight: 1.6, marginBottom: 14, cursor: "pointer" }}>
          <input type="checkbox" checked={consentChecked} onChange={(e) => setConsentChecked(e.target.checked)} style={{ marginTop: 2 }} />
          <span>
            I understand points come from my own picks and clicks only, as described in the <a href="/privacy" target="_blank" style={{ color: "#0F6E56" }}>Privacy Policy</a>. My purchases are never linked to this programme or my points balance.
          </span>
        </label>
        <button
          disabled={!consentChecked || busy}
          onClick={() => act({ action: "join" }, "Welcome to the programme — points accrue from your next pick onward.")}
          style={{ background: "#0F6E56", color: "#fff", border: "none", borderRadius: 8, padding: "9px 20px", fontSize: 13, fontWeight: 500, cursor: consentChecked ? "pointer" : "default", opacity: consentChecked ? 1 : 0.5 }}
        >
          Join — it&apos;s free
        </button>
        {notice && <div style={{ fontSize: 12, color: "var(--color-text-secondary)", marginTop: 10 }}>{notice}</div>}
        <VoucherShowcase caption={`What points turn into — every ${blockSize}-point block is one ₹${feeInr} platform fee away from a complimentary voucher.`} />
      </div>
    );
  }

  const available = data.available;
  // Only points in blocks whose platform fee is paid can become a voucher.
  const redeemable = data.redeemable ?? 0;
  const lockedByFee = available >= (cfg.DENOMINATIONS?.[0] || blockSize) && redeemable < available;

  return (
    <div>
      <h2 style={{ fontSize: 18, fontWeight: 500, marginBottom: 12 }}>Your rewards</h2>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))", gap: 10, marginBottom: 8 }}>
        <div style={{ background: "var(--color-background-secondary)", border: "0.5px solid var(--color-border-tertiary)", borderRadius: 10, padding: "14px 16px" }}>
          <div style={{ fontSize: 11, color: "var(--color-text-tertiary)", marginBottom: 6 }}>Available to redeem</div>
          <div style={{ fontSize: 24, fontWeight: 600, color: "#0F6E56", lineHeight: 1.1 }}>{n(redeemable)}</div>
          <div style={{ fontSize: 11, color: "var(--color-text-tertiary)", marginTop: 4 }}>
            = ₹{n(redeemable * (cfg.POINT_VALUE_INR || 1))}{lockedByFee ? ` · ${n(available - redeemable)} more unlock with the platform fee` : ""}
          </div>
        </div>
        <div style={{ background: "var(--color-background-secondary)", border: "0.5px solid var(--color-border-tertiary)", borderRadius: 10, padding: "14px 16px" }}>
          <div style={{ fontSize: 11, color: "var(--color-text-tertiary)", marginBottom: 6 }}>Lifetime confirmed</div>
          <div style={{ fontSize: 24, fontWeight: 600, lineHeight: 1.1 }}>{n(Math.floor(data.confirmed))}</div>
        </div>
      </div>
      <div style={{ fontSize: 11, color: "var(--color-text-tertiary)", marginBottom: 18 }}>
        {data.searchPointsToday || 0} points earned today — every pick earns {cfg.POINTS?.SEARCH}, every product-link click earns {cfg.POINTS?.CLICK}. <a href="/points" style={{ color: "#0F6E56" }}>How points work</a>
      </div>

      <div style={{ border: data.atCeiling ? "1px solid #EADFC8" : "0.5px solid var(--color-border-tertiary)", background: data.atCeiling ? "#FDF8EF" : "none", borderRadius: 10, padding: "14px 16px", marginBottom: 20 }}>
        <div style={{ fontSize: 13, fontWeight: 500, marginBottom: 8, color: data.atCeiling ? "#854F0B" : "var(--color-text-primary)" }}>
          {data.atCeiling ? `You've reached ${n(data.ceiling)} points` : `Progress toward your next ${n(blockSize)}-point block`}
        </div>
        <div style={{ height: 8, borderRadius: 4, background: "var(--color-background-tertiary)", overflow: "hidden", marginBottom: 8 }}>
          <div style={{ height: "100%", width: `${Math.min(100, ((data.totalPoints - (data.ceiling - blockSize)) / blockSize) * 100)}%`, background: "#0F6E56", borderRadius: 4 }} />
        </div>
        <div style={{ fontSize: 12, color: "var(--color-text-secondary)", lineHeight: 1.7 }}>
          {data.atCeiling
            ? <>You&apos;ve earned {n(data.totalPoints)} points — that&apos;s the cap for this block, and <strong>no more points are added until the fee is paid</strong>. You can keep researching as usual. <strong>Pay the ₹{feeInr} platform fee (inclusive of GST) and avail your complimentary voucher</strong> for it, then earning carries on toward {n(data.ceiling + blockSize)}.</>
            : <>{n(data.totalPoints)} of {n(data.ceiling)} points — once you reach {n(data.ceiling)}, pay the ₹{feeInr} platform fee to avail your complimentary voucher for that block, and earning resumes.</>}
          {data.atCeiling && <div style={{ marginTop: 8 }}>
            <button
              onClick={payPlatformFee}
              disabled={payingFee}
              style={{ background: "#0F6E56", color: "#fff", border: "none", borderRadius: 6, padding: "7px 14px", fontSize: 12, fontWeight: 500, cursor: payingFee ? "default" : "pointer", opacity: payingFee ? 0.6 : 1 }}
            >
              {payingFee ? "Redirecting…" : `Pay ₹${feeInr} (incl GST) & avail your gift voucher`}
            </button>
            <div style={{ fontSize: 11, color: "var(--color-text-tertiary)", marginTop: 6 }}>
              You&apos;ll confirm your name, address and state first, for your GST invoice.
            </div>
          </div>}
          {redeemable < (cfg.DENOMINATIONS?.[0] || blockSize) && <VoucherShowcase caption="What your points can become:" />}
        </div>
      </div>

      <div style={{ border: "0.5px solid var(--color-border-tertiary)", borderRadius: 10, padding: "14px 16px", marginBottom: 20 }}>
        <div style={{ fontSize: 13, fontWeight: 500, marginBottom: 8 }}>Redeem points</div>
        {pendingDenom == null ? (
          <>
            {redeemable >= (cfg.DENOMINATIONS?.[0] || blockSize) && (
              <div style={{ fontSize: 12, color: "var(--color-text-secondary)", marginBottom: 8 }}>
                You can redeem a voucher now: pick a brand, then press <strong>Redeem</strong>.
              </div>
            )}
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
              <select value={voucherType} onChange={(e) => setVoucherType(e.target.value)} style={{ border: "0.5px solid var(--color-border-secondary)", borderRadius: 6, padding: "6px 8px", fontSize: 12, background: "none", color: "var(--color-text-primary)" }}>
                {(cfg.VOUCHER_CATALOG || []).map((v) => <option key={v.brand} value={v.brand}>{v.brand} · {v.category}</option>)}
              </select>
              {(cfg.DENOMINATIONS || []).map((d) => (
                <button
                  key={d}
                  disabled={busy || d > redeemable}
                  onClick={() => { setFirstName(data.storedKyc?.firstName || ""); setLastName(data.storedKyc?.lastName || ""); const saved = splitAddress(data.storedKyc?.address); setAddress(saved.address); setCity(saved.city); setPincode(saved.pincode); setStateCode(data.storedKyc?.stateCode || ""); setEmail(data.storedKyc?.email || ""); setPendingDenom(d); setNotice(null); }}
                  style={{ background: d <= redeemable ? "#854F0B" : "none", color: d <= redeemable ? "#fff" : "var(--color-text-tertiary)", border: "0.5px solid var(--color-border-secondary)", borderRadius: 6, padding: "7px 14px", fontSize: 12, fontWeight: 500, cursor: d <= redeemable ? "pointer" : "default", opacity: busy ? 0.5 : 1 }}
                >
                  {d <= redeemable ? `Redeem ₹${n(d)}` : `₹${n(d)}`}
                </button>
              ))}
            </div>
            <div style={{ fontSize: 11, color: "var(--color-text-tertiary)", marginTop: 8 }}>
              Vouchers come in fixed denominations; the points equivalent is deducted from your available balance. A voucher unlocks once the ₹{feeInr} platform fee has been paid for each {blockSize}-point block it uses.
            </div>
          </>
        ) : (
          <div>
            <div style={{ fontSize: 12, color: "var(--color-text-secondary)", lineHeight: 1.7, marginBottom: 10 }}>
              Who is this ₹{n(pendingDenom)} {voucherType} voucher for? Enter your own details, or those of the person you&apos;re gifting it to — name, email and address are required every time by the RBI&apos;s rules for gift vouchers in India. The mobile stays your account&apos;s. The code appears on this page once issued, so if it&apos;s a gift, pass it on to them. These details don&apos;t change your tax invoice.
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 8, marginBottom: 10 }}>
              {/* Mobile stays a locked, filled box — it's the account's own
                  verified sign-in identifier (read from our own encrypted
                  user_identities copy), never something to silently let
                  drift from what was actually verified. Name, email and
                  address are all plain inputs, reconfirmed every time. */}
              <div>
                <div style={{ fontSize: 10, color: "var(--color-text-tertiary)", marginBottom: 3 }}>Mobile</div>
                <div style={{ border: "0.5px solid var(--color-border-tertiary)", borderRadius: 6, padding: "7px 9px", fontSize: 12, background: "var(--color-background-tertiary)", color: accountPhone ? "var(--color-text-primary)" : "#A03530" }}>
                  {accountPhone || "Not set"}
                </div>
              </div>
              <div>
                <div style={{ fontSize: 10, color: "var(--color-text-tertiary)", marginBottom: 3 }}>First name</div>
                <input
                  placeholder="First name"
                  value={firstName}
                  onChange={(e) => setFirstName(e.target.value)}
                  style={{ width: "100%", boxSizing: "border-box", border: "0.5px solid var(--color-border-secondary)", borderRadius: 6, padding: "7px 9px", fontSize: 12, background: "none", color: "var(--color-text-primary)" }}
                />
              </div>
              <div>
                <div style={{ fontSize: 10, color: "var(--color-text-tertiary)", marginBottom: 3 }}>Last name</div>
                <input
                  placeholder="Last name"
                  value={lastName}
                  onChange={(e) => setLastName(e.target.value)}
                  style={{ width: "100%", boxSizing: "border-box", border: "0.5px solid var(--color-border-secondary)", borderRadius: 6, padding: "7px 9px", fontSize: 12, background: "none", color: "var(--color-text-primary)" }}
                />
              </div>
              <div>
                <div style={{ fontSize: 10, color: "var(--color-text-tertiary)", marginBottom: 3 }}>Email</div>
                <input
                  placeholder="you@example.com"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  style={{ width: "100%", boxSizing: "border-box", border: "0.5px solid var(--color-border-secondary)", borderRadius: 6, padding: "7px 9px", fontSize: 12, background: "none", color: "var(--color-text-primary)" }}
                />
              </div>
              <div style={{ gridColumn: "1 / -1" }}>
                <div style={{ fontSize: 10, color: "var(--color-text-tertiary)", marginBottom: 3 }}>Address for delivery</div>
                <input
                  placeholder="Flat or house, building, street, area"
                  value={address}
                  onChange={(e) => setAddress(e.target.value)}
                  style={{ width: "100%", boxSizing: "border-box", border: "0.5px solid var(--color-border-secondary)", borderRadius: 6, padding: "7px 9px", fontSize: 12, background: "none", color: "var(--color-text-primary)" }}
                />
              </div>
              <div>
                <div style={{ fontSize: 10, color: "var(--color-text-tertiary)", marginBottom: 3 }}>City</div>
                <input aria-label="City" placeholder="City" value={city} onChange={(e) => setCity(e.target.value)} style={{ width: "100%", boxSizing: "border-box", border: "0.5px solid var(--color-border-secondary)", borderRadius: 6, padding: "7px 9px", fontSize: 12, background: "none", color: "var(--color-text-primary)" }} />
              </div>
              <div>
                <div style={{ fontSize: 10, color: "var(--color-text-tertiary)", marginBottom: 3 }}>PIN code</div>
                <input aria-label="PIN code" placeholder="6 digits" inputMode="numeric" maxLength={6} value={pincode} onChange={(e) => setPincode(e.target.value.replace(/\D/g, ""))} style={{ width: "100%", boxSizing: "border-box", border: "0.5px solid var(--color-border-secondary)", borderRadius: 6, padding: "7px 9px", fontSize: 12, background: "none", color: "var(--color-text-primary)" }} />
              </div>
              <div style={{ gridColumn: "1 / -1" }}>
                <div style={{ fontSize: 10, color: "var(--color-text-tertiary)", marginBottom: 3 }}>State or union territory</div>
                <select
                  aria-label="State or union territory"
                  value={stateCode}
                  onChange={(e) => setStateCode(e.target.value)}
                  style={{ width: "100%", boxSizing: "border-box", border: "0.5px solid var(--color-border-secondary)", borderRadius: 6, padding: "7px 9px", fontSize: 12, background: "none", color: "var(--color-text-primary)" }}
                >
                  <option value="">Select the state</option>
                  {INDIA_STATES.map((s) => <option key={s.code} value={s.code}>{s.name}</option>)}
                </select>
              </div>
            </div>
            {!accountPhone && (
              <div style={{ fontSize: 12, color: "#854F0B", background: "#FDF8EF", border: "0.5px solid #EADFC8", borderRadius: 8, padding: "8px 10px", marginBottom: 10, lineHeight: 1.6 }}>
                Your account is missing a verified mobile number — please sign in again before redeeming.
              </div>
            )}
            {/* Separate, unchecked-by-default opt-in — this is the ONLY
                place email marketing consent can be switched on, since
                it's the only place an email exists at all. Entirely
                optional: leaving it unchecked doesn't affect the
                redemption itself in any way. */}
            <label style={{ display: "flex", alignItems: "flex-start", gap: 7, fontSize: 11, color: "var(--color-text-tertiary)", marginBottom: 12, cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={marketingEmailConsent}
                onChange={(e) => setMarketingEmailConsent(e.target.checked)}
                style={{ marginTop: 2 }}
              />
              <span>Also send me promotional offers and platform updates by email. Optional — turn this off any time in the Privacy tab.</span>
            </label>
            {missing.length > 0 && (
              <div style={{ fontSize: 11, color: "#854F0B", marginBottom: 8, lineHeight: 1.6 }}>
                Still needed: {missing.join(", ")}.
              </div>
            )}
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
              <button
                disabled={busy || !accountKycComplete || missing.length > 0}
                onClick={async () => {
                  await act(
                    { action: "redeem", voucherType, points: pendingDenom, firstName, lastName, email, address, city, pincode, stateCode, kycConfirmed: true, marketingEmailConsent },
                    "Redemption requested. Once issued (usually within 2 working days), your voucher code will be in the Rewards section of your profile, under Redemptions. It is not sent by SMS or email."
                  );
                  setPendingDenom(null);
                }}
                style={{ background: "#0F6E56", color: "#fff", border: "none", borderRadius: 6, padding: "7px 16px", fontSize: 12, fontWeight: 500, cursor: missing.length ? "default" : "pointer", opacity: busy || missing.length ? 0.5 : 1 }}
              >
                Confirm & redeem
              </button>
              <button
                disabled={busy}
                onClick={() => setPendingDenom(null)}
                style={{ background: "none", color: "var(--color-text-secondary)", border: "0.5px solid var(--color-border-secondary)", borderRadius: 6, padding: "7px 16px", fontSize: 12, cursor: "pointer" }}
              >
                Cancel
              </button>
            </div>
          </div>
        )}
        {notice && <div style={{ fontSize: 12, color: "var(--color-text-secondary)", marginTop: 8 }}>{notice}</div>}
      </div>

      {data.redemptions.length > 0 && (
        <div style={{ marginBottom: 20 }}>
          <div style={{ fontSize: 13, fontWeight: 500, marginBottom: 4 }}>Redemptions</div>
          <div style={{ fontSize: 11, color: "var(--color-text-tertiary)", marginBottom: 8, lineHeight: 1.6 }}>
            Your voucher code appears here, in the Rewards section of your profile, once it is issued. It is not sent by SMS or email.
          </div>
          <div style={{ border: "0.5px solid var(--color-border-tertiary)", borderRadius: 10, overflow: "hidden" }}>
            {data.redemptions.map((r) => (
              <div key={r.id} style={{ display: "flex", gap: 10, alignItems: "center", padding: "8px 12px", fontSize: 12, borderTop: "0.5px solid var(--color-border-tertiary)" }}>
                <span style={{ flex: 1 }}>{n(r.points)} pts → {r.voucher_type}</span>
                {r.status === "fulfilled" ? (
                  <code style={{ fontSize: 12, background: "var(--color-background-tertiary)", padding: "2px 8px", borderRadius: 5, color: "#0F6E56", fontWeight: 600 }}>{r.voucher_code}</code>
                ) : (
                  <span style={{ fontSize: 11, color: r.status === "rejected" ? "#A03530" : "#854F0B" }}>{r.status}</span>
                )}
                <span style={{ fontSize: 11, color: "var(--color-text-tertiary)" }}>{new Date(r.created_at).toLocaleDateString()}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      <PaymentDocuments />

      <div>
        <div style={{ fontSize: 13, fontWeight: 500, marginBottom: 8 }}>Points history</div>
        {data.ledger.length === 0 ? (
          <div style={{ fontSize: 12, color: "var(--color-text-tertiary)" }}>
            No points yet — run a search or click a recommended product link to start earning.
          </div>
        ) : (
          <div style={{ border: "0.5px solid var(--color-border-tertiary)", borderRadius: 10, overflow: "hidden" }}>
            {data.ledger.map((e, i) => (
              <div key={i} style={{ display: "flex", gap: 10, alignItems: "center", padding: "8px 12px", fontSize: 12, borderTop: i === 0 ? "none" : "0.5px solid var(--color-border-tertiary)" }}>
                <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {e.source === "search" ? (e.note?.startsWith("guest day claim") ? "Guest day points (claimed on signup)" : "Search pick") : e.source === "adjustment" ? "Adjustment" : e.source === "click" ? `Link click${e.product ? ` · ${e.product.slice(0, 40)}` : ""}` : (e.product || "Purchase")}{e.source === "purchase" && e.brand ? ` · ${e.brand}` : ""}
                </span>
                <span style={{ fontWeight: 600, color: e.status === "confirmed" ? "#0F6E56" : e.status === "reversed" ? "#A03530" : "var(--color-text-secondary)" }}>
                  {e.status === "reversed" ? "—" : `+${n(Math.floor(e.points))}`}
                </span>
                <span style={{ fontSize: 11, color: "var(--color-text-tertiary)", width: 66, textAlign: "right" }}>{e.status}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
