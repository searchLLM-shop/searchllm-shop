"use client";

import { useState } from "react";
import { INDIA_STATES } from "@/lib/indiaStates";

const input = { width: "100%", boxSizing: "border-box", border: "1px solid #ccc", borderRadius: 6, padding: "9px 10px", fontSize: 14, background: "#fff", color: "#1a1a1a" };
const label = { display: "block", fontSize: 12, color: "#555", marginBottom: 4 };

export default function BillingForm({ initial, mobile, fee }) {
  const [form, setForm] = useState({
    firstName: initial?.firstName || "",
    lastName: initial?.lastName || "",
    email: initial?.email || "",
    address: initial?.address || "",
    city: initial?.city || "",
    pincode: initial?.pincode || "",
    stateCode: initial?.stateCode || "",
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }));

  async function submit(e) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const resp = await fetch("/api/checkout", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ billing: form }) });
      const json = await resp.json();
      if (json.url) {
        window.location.href = json.url;
        return;
      }
      throw new Error(json.detail || json.error || "Could not start the payment");
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  }

  const field = (key, title, props = {}) => (
    <div style={{ marginBottom: 12 }}>
      <label style={label} htmlFor={key}>{title}</label>
      <input id={key} required value={form[key]} onChange={set(key)} style={input} {...props} />
    </div>
  );

  return (
    <form onSubmit={submit} style={{ marginTop: 18 }}>
      {field("firstName", "First name", { autoComplete: "given-name", maxLength: 60 })}
      {field("lastName", "Last name", { autoComplete: "family-name", maxLength: 60 })}
      <div style={{ marginBottom: 12 }}>
        <span style={label}>Mobile (from your account)</span>
        <div style={{ ...input, background: "#f3f3f3" }}>{mobile || "Not available"}</div>
      </div>
      {field("email", "Email", { type: "email", autoComplete: "email", maxLength: 120 })}
      {field("address", "Address", { autoComplete: "street-address", minLength: 10, maxLength: 200, placeholder: "Flat or house, building, street, area" })}
      {field("city", "City", { autoComplete: "address-level2", minLength: 2, maxLength: 60 })}
      {field("pincode", "PIN code", { inputMode: "numeric", autoComplete: "postal-code", maxLength: 6, pattern: "[1-9][0-9]{5}" })}
      <div style={{ marginBottom: 16 }}>
        <label style={label} htmlFor="stateCode">State or union territory</label>
        <select id="stateCode" required value={form.stateCode} onChange={set("stateCode")} style={input}>
          <option value="">Select your state</option>
          {INDIA_STATES.map((s) => <option key={s.code} value={s.code}>{s.name}</option>)}
        </select>
      </div>
      {error && <div style={{ fontSize: 13, color: "#A03530", marginBottom: 12 }}>{error}</div>}
      <button type="submit" disabled={busy} style={{ background: "#0F6E56", color: "#fff", border: "none", borderRadius: 8, padding: "10px 20px", fontSize: 14, fontWeight: 500, cursor: busy ? "default" : "pointer", opacity: busy ? 0.6 : 1 }}>
        {busy ? "Redirecting…" : `Continue to pay ₹${fee} (incl GST)`}
      </button>
      <p style={{ fontSize: 11, color: "#777", marginTop: 12 }}>
        Stored encrypted and used for your invoice. See the <a href="/privacy" target="_blank" style={{ color: "#0F6E56" }}>Privacy Policy</a>.
      </p>
    </form>
  );
}
