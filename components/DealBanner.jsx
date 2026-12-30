"use client";

// The "Steal a Deal" notices: the offer on the home page and on the register
// window, a hint under a partner link, and "your voucher is ready" once a claim
// is approved. The offer shows only when it is open to this viewer (live for
// everyone, or testing for admins).

import { useEffect, useState } from "react";
import { useUser } from "@clerk/nextjs";
import { DEAL } from "@/lib/dealConfig";

const NONE = { open: false, amazon: false, ready: 0 };
let infoPromise = null;
let infoFor = null;
function useDealInfo() {
  const { isLoaded, user } = useUser();
  const [info, setInfo] = useState(NONE);
  useEffect(() => {
    if (!isLoaded) return;
    const who = user?.id || "guest";
    if (!infoPromise || infoFor !== who) {
      infoFor = who;
      infoPromise = fetch("/api/deal?brief=1").then((r) => (r.ok ? r.json() : NONE)).catch(() => NONE);
    }
    let stale = false;
    infoPromise.then((v) => { if (!stale) setInfo({ ...NONE, ...v }); });
    return () => { stale = true; };
  }, [isLoaded, user?.id]);
  return info;
}

const minOrder = `₹${DEAL.MIN_ORDER_INR.toLocaleString("en-IN")}`;
const lowest = `₹${Math.min(...DEAL.VOUCHER_OPTIONS)}`;

// Whether the register window should carry the offer. ?preview=deal lets an
// admin see it while testing, when signed-out visitors otherwise do not.
export function useDealOffer() {
  const { open } = useDealInfo();
  const [preview, setPreview] = useState(false);
  useEffect(() => { setPreview(new URLSearchParams(window.location.search).get("preview") === "deal"); }, []);
  return open || preview;
}

export function DealOffer() {
  return (
    <div style={{ background: "#FFF7E6", border: "1px solid #F0C36D", borderRadius: 10, padding: "10px 12px", marginBottom: 10 }}>
      <div style={{ fontSize: 13, fontWeight: 700, color: "#854F0B" }}>{DEAL.NAME}</div>
      <div style={{ fontSize: 12, color: "#5B4A24", lineHeight: 1.55, marginTop: 2 }}>
        Shop for {minOrder} or more through our links, upload your order and delivery proof, and get a gift voucher worth {lowest} or more. No points needed, no platform fee. <a href="/deal" target="_blank" style={{ color: "#854F0B" }}>Conditions apply</a>.
      </div>
    </div>
  );
}

export default function DealBanner({ onRedeem }) {
  const { open, ready } = useDealInfo();
  return (
    <>
      {ready > 0 && (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center", justifyContent: "space-between", background: "#EEF7F3", border: "1px solid #9FD3BF", borderRadius: 12, padding: "12px 16px", marginBottom: 14 }}>
          <div style={{ flex: "1 1 240px" }}>
            <div style={{ fontSize: 14, fontWeight: 700, color: "#0F6E56" }}>🎁 Your ₹{ready} gift voucher is ready</div>
            <div style={{ fontSize: 12, color: "#35584B", lineHeight: 1.6 }}>Approved under {DEAL.NAME}. No platform fee. Choose a brand and redeem it.</div>
          </div>
          {onRedeem && <button onClick={onRedeem} style={{ background: "#0F6E56", color: "#fff", border: "none", borderRadius: 8, padding: "9px 16px", fontSize: 13, fontWeight: 600, cursor: "pointer" }}>Redeem now</button>}
        </div>
      )}
      {open && (
        <a href="/deal" style={{ display: "block", textDecoration: "none", background: "#FFF7E6", border: "1px solid #F0C36D", borderRadius: 12, padding: "12px 16px", marginBottom: 14 }}>
          <div style={{ fontSize: 14, fontWeight: 600, color: "#854F0B" }}>{DEAL.NAME}: shop for {minOrder} or more, get a gift voucher</div>
          <div style={{ fontSize: 12, color: "#6B5B3A", lineHeight: 1.6, marginTop: 2 }}>No points needed, no platform fee. Order through our link, then upload your order and delivery screenshots. See how it works →</div>
        </a>
      )}
    </>
  );
}

export function DealHint({ amazonLink = false }) {
  const { open, amazon } = useDealInfo();
  if (!open || (amazonLink && !amazon)) return null;
  return (
    <div style={{ fontSize: 11, color: "#854F0B", marginTop: 6 }}>
      🎁 {DEAL.NAME}: order {minOrder} or more through this link while signed in, and you can <a href="/deal" style={{ color: "#854F0B" }}>claim a gift voucher</a>.
    </div>
  );
}
