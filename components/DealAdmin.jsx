"use client";

// Admin tab for "Steal a Deal": the campaign switch and every claim with its
// screenshots, approve (choose the voucher value) or reject (give a reason).

import { useCallback, useEffect, useState } from "react";
import { DEAL } from "@/lib/dealConfig";

const box = { border: "0.5px solid var(--color-border-tertiary)", borderRadius: 10, padding: 14, marginBottom: 12 };
const btn = { border: "0.5px solid var(--color-border-secondary)", background: "#fff", borderRadius: 6, padding: "6px 12px", fontSize: 12, cursor: "pointer" };
const primary = { ...btn, background: "#0F6E56", color: "#fff", border: "none" };
const when = (d) => (d ? new Date(d).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" }) : "—");

export default function DealAdmin() {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [value, setValue] = useState({});

  const load = useCallback(async () => {
    const resp = await fetch("/api/admin/deal");
    const json = await resp.json();
    if (!resp.ok) { setError(json.error); return; }
    setData(json);
  }, []);
  useEffect(() => { load(); }, [load]);

  async function act(body, confirmText) {
    if (confirmText && !window.confirm(confirmText)) return;
    setBusy(true);
    setError(null);
    try {
      const resp = await fetch("/api/admin/deal", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const json = await resp.json();
      if (!resp.ok) setError(json.error);
      await load();
    } finally {
      setBusy(false);
    }
  }

  if (!data) return <p style={{ fontSize: 12 }}>{error || "Loading…"}</p>;
  const waiting = data.claims.filter((c) => c.status === "submitted").length;

  return (
    <div>
      <div style={box}>
        <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 6 }}>{DEAL.NAME} is: {data.mode === "live" ? "LIVE for everyone" : data.mode === "test" ? "in testing (only admins see it)" : "off"}</div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          {[["off", "Off"], ["test", "Testing"], ["live", "Live"]].map(([m, label]) => (
            <button key={m} disabled={busy || data.mode === m} style={data.mode === m ? primary : btn}
              onClick={() => act({ action: "mode", mode: m }, m === "live" ? "Make the offer visible to every visitor now?" : null)}>{label}</button>
          ))}
        </div>
      </div>

      <div style={box}>
        <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 4 }}>Amazon orders {data.amazon ? "COUNT" : "do not count"}</div>
        <div style={{ fontSize: 12, color: "#B42318", lineHeight: 1.6, marginBottom: 8 }}>
          Amazon&apos;s Associates rules forbid offering any incentive for using its links. Breaking them can lose unpaid fees and close the account. Turn this on only with Amazon&apos;s written permission.
        </div>
        <button disabled={busy} style={btn}
          onClick={() => act({ action: "amazon", on: !data.amazon }, data.amazon ? null : "Count Amazon orders? Amazon forbids incentives on its links and may close your Associates account.")}>
          {data.amazon ? "Stop counting Amazon orders" : "Count Amazon orders"}
        </button>
      </div>

      {error && <p style={{ fontSize: 12, color: "#B42318" }}>{error}</p>}
      <p style={{ fontSize: 13, fontWeight: 500 }}>{waiting} waiting for your decision · {data.claims.length} claims in all</p>
      <p style={{ fontSize: 12, color: "var(--color-text-tertiary)", lineHeight: 1.6 }}>
        Before approving: check the screenshots match the order ID, amount and product; find the sale in the partner network&apos;s report by the click ID; and wait until the return period has passed. An Amazon link carries no click ID in Amazon&apos;s reports, so match those by product and date.
      </p>

      {data.claims.map((c) => (
        <div key={c.id} style={box}>
          <div style={{ fontSize: 13, fontWeight: 600 }}>#{c.id} · {c.mobile || c.userId} · {c.status === "submitted" ? "WAITING" : c.status.toUpperCase()}{c.voucherInr ? ` · ₹${c.voucherInr}` : ""}</div>
          <div style={{ fontSize: 12, lineHeight: 1.8, marginTop: 4 }}>
            {c.product || "—"} {c.brand ? `(${c.brand})` : ""}<br />
            Order {c.orderId} · ₹{c.orderAmount.toLocaleString("en-IN")} · ordered {c.orderDate}<br />
            Link opened {when(c.clickedAt)} on {c.network || "—"} · click ID <code>{c.clickId}</code> · network report: {c.networkStatus || "nothing yet"}<br />
            Sent {when(c.submittedAt)}{c.adminNote ? ` · reason: ${c.adminNote}` : ""}
          </div>
          {c.reusedImage && <div style={{ fontSize: 12, color: "#B42318", fontWeight: 600 }}>⚠ The same screenshot was also uploaded on another claim.</div>}
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 8, alignItems: "center" }}>
            {c.hasOrder && <a href={`/api/admin/deal/proof?claim=${c.id}&kind=order`} target="_blank" rel="noopener noreferrer" style={{ ...btn, textDecoration: "none", color: "inherit" }}>View order screenshot</a>}
            {c.hasDelivered && <a href={`/api/admin/deal/proof?claim=${c.id}&kind=delivered`} target="_blank" rel="noopener noreferrer" style={{ ...btn, textDecoration: "none", color: "inherit" }}>View delivery screenshot</a>}
            {c.status === "submitted" && (
              <>
                <select value={value[c.id] || ""} onChange={(e) => setValue((v) => ({ ...v, [c.id]: e.target.value }))} style={btn}>
                  <option value="">Voucher value…</option>
                  {DEAL.VOUCHER_OPTIONS.map((v) => <option key={v} value={v}>₹{v}</option>)}
                </select>
                <button disabled={busy || !value[c.id]} style={{ ...primary, opacity: value[c.id] ? 1 : 0.5 }}
                  onClick={() => act({ action: "approve", claimId: c.id, voucherInr: Number(value[c.id]) }, `Award a ₹${value[c.id]} voucher for claim #${c.id}? This cannot be undone here.`)}>Approve</button>
              </>
            )}
            {(c.status === "submitted" || c.status === "draft") && (
              <button disabled={busy} style={btn} onClick={() => { const note = window.prompt("Reason for not approving (the member sees this):"); if (note) act({ action: "reject", claimId: c.id, note }); }}>Reject</button>
            )}
            {(c.hasOrder || c.hasDelivered) && (c.status === "approved" || c.status === "rejected") && (
              <button disabled={busy} style={btn} onClick={() => act({ action: "delete-proofs", claimId: c.id }, "Delete this claim's screenshots now?")}>Delete screenshots</button>
            )}
          </div>
        </div>
      ))}
      {!data.claims.length && <p style={{ fontSize: 12 }}>No claims yet.</p>}
    </div>
  );
}
