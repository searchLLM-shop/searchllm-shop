"use client";

// Admin: every registered account with its mobile, sign-up date, last
// activity, searches, points and SMS-offers choice (app/api/admin/registered-users).

import { useState, useEffect, useMemo } from "react";

const istDate = (iso) => (iso ? new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "—");
const cell = { padding: "7px 10px", fontSize: 12, borderTop: "0.5px solid var(--color-border-tertiary)", whiteSpace: "nowrap" };
const head = { padding: "8px 10px", fontSize: 10, textTransform: "uppercase", letterSpacing: "0.04em", color: "var(--color-text-tertiary)", background: "var(--color-background-tertiary)", textAlign: "left", whiteSpace: "nowrap" };

export default function RegisteredUsersAdmin() {
  const [users, setUsers] = useState(null);
  const [error, setError] = useState(null);
  const [q, setQ] = useState("");

  useEffect(() => {
    fetch("/api/admin/registered-users")
      .then(async (resp) => {
        const json = await resp.json().catch(() => ({}));
        if (!resp.ok) throw new Error(json.detail || json.error || `Failed to load (HTTP ${resp.status})`);
        setUsers(json.users);
      })
      .catch((e) => setError(e.message));
  }, []);

  const shown = useMemo(() => {
    if (!users) return [];
    const term = q.replace(/\s+/g, "").toLowerCase();
    return term ? users.filter((u) => `${u.mobile || ""}${u.userId}`.toLowerCase().includes(term)) : users;
  }, [users, q]);

  if (error) return <p style={{ fontSize: 12, color: "#B42318" }}>{error}</p>;
  if (!users) return <p style={{ fontSize: 12 }}>Loading…</p>;

  const opted = users.filter((u) => u.smsOffers === "Yes").length;
  const onWhatsapp = users.filter((u) => u.whatsappOffers === "Yes").length;
  return (
    <div>
      <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap", marginBottom: 12 }}>
        <span style={{ fontSize: 13, fontWeight: 500 }}>{users.length} registered · {opted} opted in to SMS offers · {onWhatsapp} to WhatsApp</span>
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search mobile number"
          style={{ border: "0.5px solid var(--color-border-secondary)", borderRadius: 6, padding: "5px 9px", fontSize: 12 }}
        />
        <a href="/api/admin/registered-users?format=xlsx" style={{ background: "#0F6E56", color: "#fff", borderRadius: 6, padding: "5px 12px", fontSize: 11, fontWeight: 500, textDecoration: "none" }}>
          Download (.xlsx)
        </a>
      </div>
      <div style={{ overflowX: "auto", border: "0.5px solid var(--color-border-tertiary)", borderRadius: 10 }}>
        <table style={{ borderCollapse: "collapse", width: "100%" }}>
          <thead>
            <tr>{["Mobile", "Signed up", "Last active", "Searches", "Points", "SMS offers", "WhatsApp"].map((h) => <th key={h} style={head}>{h}</th>)}</tr>
          </thead>
          <tbody>
            {shown.map((u) => (
              <tr key={u.userId}>
                <td style={cell}>{u.mobile || "— (older account)"}</td>
                <td style={cell}>{istDate(u.signedUp)}</td>
                <td style={cell}>{istDate(u.lastActive)}</td>
                <td style={cell}>{u.searches}</td>
                <td style={cell}>{u.points}</td>
                <td style={cell}>{u.smsOffers}</td>
                <td style={cell}>{u.whatsappOffers}</td>
              </tr>
            ))}
            {!shown.length && <tr><td style={cell} colSpan={7}>No match.</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}
