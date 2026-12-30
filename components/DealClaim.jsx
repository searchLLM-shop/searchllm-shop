"use client";

// The member's "Steal a Deal" page: how it works, the claim form, the two
// screenshot uploads and the status of each claim.

import { useCallback, useEffect, useState } from "react";
import { useUser } from "@clerk/nextjs";
import PhoneSignInButton from "@/components/PhoneSignInButton";
import { DEAL } from "@/lib/dealConfig";

const minOrder = `₹${DEAL.MIN_ORDER_INR.toLocaleString("en-IN")}`;
const card = { border: "1px solid #E5E7EB", borderRadius: 12, padding: 16, marginBottom: 14, background: "#fff" };
const input = { width: "100%", boxSizing: "border-box", border: "1px solid #D1D5DB", borderRadius: 8, padding: "9px 10px", fontSize: 14, marginTop: 4 };
const button = { background: "#0F6E56", color: "#fff", border: "none", borderRadius: 8, padding: "10px 18px", fontSize: 14, fontWeight: 600, cursor: "pointer" };
const STATUS = {
  draft: "Waiting for your screenshots",
  submitted: "Being checked",
  approved: "Approved",
  rejected: "Not approved",
};

// Shrinks a screenshot before upload, so it sends quickly on mobile data.
async function toSmallJpeg(file) {
  const bitmap = await createImageBitmap(file);
  let side = 1600;
  let quality = 0.82;
  for (let i = 0; i < 4; i++) {
    const scale = Math.min(1, side / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const data = canvas.toDataURL("image/jpeg", quality).split(",")[1];
    if (data.length * 0.75 <= DEAL.MAX_PROOF_BYTES) return data;
    side = Math.round(side * 0.75);
    quality -= 0.1;
  }
  throw new Error("That image is too large. Please take a screenshot and upload that.");
}

export default function DealClaim() {
  const { isLoaded, isSignedIn } = useUser();
  const [state, setState] = useState(null);
  const [form, setForm] = useState({ clickId: "", orderId: "", amount: "", orderDate: "", agree: false });
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);

  const load = useCallback(async () => {
    try {
      const resp = await fetch("/api/deal");
      const json = await resp.json();
      if (!resp.ok) throw new Error(json.error);
      setState(json);
    } catch (err) {
      setError(err.message || "Could not load the offer just now.");
    }
  }, []);
  useEffect(() => { if (isLoaded) load(); }, [isLoaded, isSignedIn, load]);

  async function submit(e) {
    e.preventDefault();
    setError(null);
    setBusy("form");
    try {
      const resp = await fetch("/api/deal", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(form) });
      const json = await resp.json();
      if (!resp.ok) throw new Error(json.error);
      setForm({ clickId: "", orderId: "", amount: "", orderDate: "", agree: false });
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(null);
    }
  }

  async function upload(claimId, kind, file) {
    if (!file) return;
    setError(null);
    setBusy(`${claimId}:${kind}`);
    try {
      const data = await toSmallJpeg(file);
      const resp = await fetch("/api/deal/proof", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ claimId, kind, data }) });
      const json = await resp.json();
      if (!resp.ok) throw new Error(json.error);
      await load();
    } catch (err) {
      setError(err.message || "Could not upload that image.");
    } finally {
      setBusy(null);
    }
  }

  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.type === "checkbox" ? e.target.checked : e.target.value }));

  return (
    <main style={{ maxWidth: 560, margin: "0 auto", padding: "24px 16px 48px", fontFamily: "system-ui, sans-serif", color: "#111827" }}>
      <a href="/" style={{ fontSize: 13, color: "#0F6E56", textDecoration: "none" }}>← SearchLLM.shop</a>
      <h1 style={{ fontSize: 24, margin: "12px 0 4px" }}>{DEAL.NAME}</h1>
      <p style={{ fontSize: 15, margin: "0 0 16px", lineHeight: 1.6 }}>Shop for {minOrder} or more through our partner link and get a gift voucher. No points needed and no platform fee.</p>

      <div style={card}>
        <ol style={{ margin: 0, paddingLeft: 18, fontSize: 13, lineHeight: 1.9 }}>
          <li>Register or sign in with your mobile number.</li>
          <li>While signed in, search for what you want and tap the product&apos;s <strong>View on …</strong> button (our partner link){state?.amazon ? ", or our Amazon link" : ""}. {state?.amazon ? "Other" : "Amazon links and the other"} &ldquo;where to find it&rdquo; links do not count.</li>
          <li>Place an order of {minOrder} or more in that visit.</li>
          <li>Come back here, pick that product, and upload a screenshot of the order or payment.</li>
          <li>After delivery, upload a screenshot showing it delivered.</li>
          <li>We check it, usually after the return period. Once approved, redeem your voucher under <strong>⭐ Rewards</strong> on the home page.</li>
        </ol>
        <p style={{ fontSize: 12, color: "#6B7280", margin: "10px 0 0" }}>
          For orders from {DEAL.START_DATE}. Cancelled or returned orders do not qualify. One voucher per order. <a href="/terms" style={{ color: "#0F6E56" }}>Full terms</a>.
        </p>
      </div>

      {error && <div role="alert" style={{ color: "#B91C1C", fontSize: 13, marginBottom: 12 }}>{error}</div>}

      {!state ? (
        <p style={{ fontSize: 13 }}>Loading…</p>
      ) : !state.signedIn ? (
        state.open ? (
          <PhoneSignInButton><button style={button}>Register or sign in to claim</button></PhoneSignInButton>
        ) : (
          <p style={{ fontSize: 14 }}>This offer is not open yet. Please check back soon.</p>
        )
      ) : (
        <>
          {!state.open && <p style={{ fontSize: 14 }}>This offer is not open to new claims just now.</p>}
          {state.open && (state.clicks.length === 0 ? (
            <div style={card}>
              <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 4 }}>No partner link opened yet</div>
              <div style={{ fontSize: 13, color: "#4B5563", lineHeight: 1.6 }}>Search for a product, tap its <strong>View on …</strong> button and order from there. It will then appear here to claim.</div>
              <a href="/" style={{ ...button, display: "inline-block", textDecoration: "none", marginTop: 10 }}>Start a search</a>
            </div>
          ) : (
            <form onSubmit={submit} style={card}>
              <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 10 }}>Claim a voucher for an order</div>
              <label style={{ fontSize: 12, display: "block", marginBottom: 10 }}>Product you opened through our link
                <select required value={form.clickId} onChange={set("clickId")} style={input}>
                  <option value="">Choose…</option>
                  {state.clicks.map((c) => (
                    <option key={c.clickId} value={c.clickId}>{`${c.product} (opened ${new Date(c.clickedAt).toLocaleDateString("en-IN")})`}</option>
                  ))}
                </select>
              </label>
              <label style={{ fontSize: 12, display: "block", marginBottom: 10 }}>Order ID from the store
                <input required value={form.orderId} onChange={set("orderId")} style={input} maxLength={60} />
              </label>
              <label style={{ fontSize: 12, display: "block", marginBottom: 10 }}>Order amount (₹)
                <input required type="number" inputMode="decimal" min={DEAL.MIN_ORDER_INR} step="0.01" value={form.amount} onChange={set("amount")} style={input} />
              </label>
              <label style={{ fontSize: 12, display: "block", marginBottom: 10 }}>Order date
                <input required type="date" min={DEAL.START_DATE} value={form.orderDate} onChange={set("orderDate")} style={input} />
              </label>
              <label style={{ display: "flex", gap: 8, fontSize: 12, lineHeight: 1.5, marginBottom: 12, cursor: "pointer" }}>
                <input type="checkbox" checked={form.agree} onChange={set("agree")} style={{ marginTop: 2 }} />
                <span>I agree to share screenshots of this order so SearchLLM.shop can check my claim, and to join its rewards programme, which is how the voucher is issued. I will hide card numbers and OTPs. They are deleted {DEAL.PROOF_RETENTION_DAYS} days after the decision.</span>
              </label>
              <button type="submit" disabled={busy === "form" || !form.agree} style={{ ...button, opacity: busy === "form" || !form.agree ? 0.5 : 1 }}>
                {busy === "form" ? "Saving…" : "Next: add screenshots"}
              </button>
            </form>
          ))}

          {state.claims.length > 0 && <h2 style={{ fontSize: 16, margin: "20px 0 10px" }}>Your claims</h2>}
          {state.claims.map((c) => (
            <div key={c.id} style={card}>
              <div style={{ fontSize: 14, fontWeight: 600 }}>{c.product || "Product"}</div>
              <div style={{ fontSize: 12, color: "#6B7280", margin: "2px 0 8px" }}>Order {c.orderId} · ₹{c.orderAmount.toLocaleString("en-IN")} · {c.orderDate}</div>
              <div style={{ fontSize: 13, fontWeight: 600, color: c.status === "approved" ? "#0F6E56" : c.status === "rejected" ? "#B91C1C" : "#854F0B" }}>{STATUS[c.status] || c.status}</div>
              {c.status === "approved" && <div style={{ fontSize: 13, marginTop: 4 }}>₹{c.voucherInr} voucher is ready. Go to the <a href="/" style={{ color: "#0F6E56" }}>home page</a>, open <strong>⭐ Rewards</strong> and press Redeem. No platform fee.</div>}
              {c.status === "rejected" && c.adminNote && <div style={{ fontSize: 13, marginTop: 4 }}>Reason: {c.adminNote}</div>}
              {c.status === "draft" && state.open && (
                <div style={{ marginTop: 10 }}>
                  {[["order", "1. Order or payment screenshot", c.hasOrder], ["delivered", "2. Delivered screenshot", c.hasDelivered]].map(([kind, label, done]) => (
                    <label key={kind} style={{ display: "block", fontSize: 13, marginBottom: 10 }}>
                      {label} {done && <span style={{ color: "#0F6E56" }}>✓ uploaded</span>}
                      <input type="file" accept="image/jpeg,image/png,image/webp" disabled={Boolean(busy)} style={{ display: "block", marginTop: 4, fontSize: 12 }}
                        onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; upload(c.id, kind, f); }} />
                      {busy === `${c.id}:${kind}` && <span style={{ fontSize: 12, color: "#6B7280" }}>Uploading…</span>}
                    </label>
                  ))}
                  <div style={{ fontSize: 12, color: "#6B7280" }}>The claim is sent for checking once both are uploaded.</div>
                </div>
              )}
            </div>
          ))}
        </>
      )}
    </main>
  );
}
