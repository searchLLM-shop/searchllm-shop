"use client";

// The "Steal a Deal" notices: a banner on the home page and a one-line hint
// under a partner link. Both show nothing unless the offer is open to this
// viewer (live for everyone, or testing for admins).

import { useEffect, useState } from "react";
import { useUser } from "@clerk/nextjs";
import { DEAL } from "@/lib/dealConfig";

let openPromise = null;
let openFor = null;
function useDealOpen() {
  const { isLoaded, user } = useUser();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!isLoaded) return;
    const who = user?.id || "guest";
    if (!openPromise || openFor !== who) {
      openFor = who;
      openPromise = fetch("/api/deal?brief=1").then((r) => r.json()).then((j) => j?.open === true).catch(() => false);
    }
    let stale = false;
    openPromise.then((v) => { if (!stale) setOpen(v); });
    return () => { stale = true; };
  }, [isLoaded, user?.id]);
  return open;
}

const minOrder = `₹${DEAL.MIN_ORDER_INR.toLocaleString("en-IN")}`;

export default function DealBanner() {
  if (!useDealOpen()) return null;
  return (
    <a href="/deal" style={{ display: "block", textDecoration: "none", background: "#FFF7E6", border: "1px solid #F0C36D", borderRadius: 12, padding: "12px 16px", marginBottom: 14 }}>
      <div style={{ fontSize: 14, fontWeight: 600, color: "#854F0B" }}>{DEAL.NAME}: shop for {minOrder} or more, get a gift voucher</div>
      <div style={{ fontSize: 12, color: "#6B5B3A", lineHeight: 1.6, marginTop: 2 }}>No platform fee. Order through our partner link, then upload your order and delivery screenshots. See how it works →</div>
    </a>
  );
}

export function DealHint() {
  if (!useDealOpen()) return null;
  return (
    <div style={{ fontSize: 11, color: "#854F0B", marginTop: 6 }}>
      🎁 {DEAL.NAME}: order {minOrder} or more through this link while signed in, and you can <a href="/deal" style={{ color: "#854F0B" }}>claim a gift voucher</a>.
    </div>
  );
}
