"use client";

import { useState, useEffect, useCallback } from "react";

// Small presentational helpers -------------------------------------------

function Stat({ label, value, sub, accent }) {
  return (
    <div style={{ background: "var(--color-background-secondary)", border: "0.5px solid var(--color-border-tertiary)", borderRadius: 10, padding: "14px 16px" }}>
      <div style={{ fontSize: 11, color: "var(--color-text-tertiary)", marginBottom: 6 }}>{label}</div>
      <div style={{ fontSize: 22, fontWeight: 600, color: accent || "var(--color-text-primary)", lineHeight: 1.1 }}>{value}</div>
      {sub && <div style={{ fontSize: 11, color: "var(--color-text-tertiary)", marginTop: 4 }}>{sub}</div>}
    </div>
  );
}

function Section({ title, note, children }) {
  return (
    <div style={{ marginBottom: 26 }}>
      <div style={{ fontSize: 13, fontWeight: 500, marginBottom: 2 }}>{title}</div>
      {note && <div style={{ fontSize: 11, color: "var(--color-text-tertiary)", marginBottom: 10 }}>{note}</div>}
      {children}
    </div>
  );
}

function Bar({ value, max, color = "#0F6E56" }) {
  const pct = max > 0 ? Math.round((value / max) * 100) : 0;
  return (
    <div style={{ background: "var(--color-background-tertiary)", borderRadius: 3, height: 6, overflow: "hidden", minWidth: 60 }}>
      <div style={{ width: `${pct}%`, background: color, height: "100%" }} />
    </div>
  );
}

const n = (v) => Number(v || 0).toLocaleString();

export default function ReportsPanel() {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [days, setDays] = useState(30);
  // Custom date range. When applied, it overrides the preset; picking a
  // preset clears it. draft* hold the inputs until Apply so typing a date
  // doesn't fire a fetch per keystroke.
  const [customRange, setCustomRange] = useState(null);
  const [draftFrom, setDraftFrom] = useState("");
  const [draftTo, setDraftTo] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const rangeQ = customRange ? `&from=${customRange.from}&to=${customRange.to}` : "";
      const resp = await fetch(`/api/admin/reports?days=${days}${rangeQ}`);
      // Read as text first: if the platform itself cut the request off (a
      // timeout), the body is a plain-text error page, and parsing it as JSON
      // used to surface as "Unexpected token 'A' ... is not valid JSON".
      const raw = await resp.text();
      let json;
      try {
        json = JSON.parse(raw);
      } catch {
        throw new Error(`The server didn't return a report (HTTP ${resp.status}): ${raw.replace(/\s+/g, " ").slice(0, 140)}`);
      }
      if (!resp.ok) throw new Error(json.detail || json.error || "Failed to load");
      setData(json);
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }, [days, customRange]);

  useEffect(() => { load(); }, [load]);

  if (loading && !data) {
    return <div style={{ padding: 30, textAlign: "center", color: "var(--color-text-tertiary)", fontSize: 13 }}>Loading reports…</div>;
  }
  if (error) {
    return <div style={{ padding: 14, background: "#FDF3F2", border: "0.5px solid #E8C9C6", borderRadius: 8, color: "#A03530", fontSize: 12 }}>{error}</div>;
  }
  if (!data) return null;

  const t = data.totals || {};
  const a = data.activity || {};

  const searches = Number(t.total_searches || 0);
  const clicks = Number(t.total_clicks || 0);
  const noMatch = Number(t.no_match_searches || 0);

  // The metric that actually matters commercially: of the searches we ran,
  // how many produced a click on a partner product?
  const clickRate = searches > 0 ? ((clicks / searches) * 100).toFixed(1) : "0.0";
  // And how often did we have nothing relevant to show at all? That's an
  // inventory gap, not a user problem.
  const coverage = searches > 0 ? (100 - (noMatch / searches) * 100).toFixed(0) : "0";

  const maxDaily = Math.max(1, ...data.daily.map((d) => Number(d.searches || 0)));
  const maxClicks = Math.max(1, ...(data.topProducts || []).map((p) => Number(p.clicks || 0)));

  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16, flexWrap: "wrap", gap: 8 }}>
        <h2 style={{ fontSize: 16, fontWeight: 500, margin: 0 }}>Reports</h2>
        <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
          <input type="date" value={draftFrom} onChange={(e) => setDraftFrom(e.target.value)} style={{ border: "0.5px solid var(--color-border-secondary)", borderRadius: 6, padding: "3px 6px", fontSize: 11, color: "var(--color-text-secondary)", background: "none" }} />
          <span style={{ fontSize: 11, color: "var(--color-text-tertiary)" }}>to</span>
          <input type="date" value={draftTo} onChange={(e) => setDraftTo(e.target.value)} style={{ border: "0.5px solid var(--color-border-secondary)", borderRadius: 6, padding: "3px 6px", fontSize: 11, color: "var(--color-text-secondary)", background: "none" }} />
          <button
            disabled={!draftFrom || !draftTo}
            onClick={() => setCustomRange({ from: draftFrom, to: draftTo })}
            style={{ background: customRange ? "#0F6E56" : "none", color: customRange ? "#fff" : "var(--color-text-secondary)", border: "0.5px solid var(--color-border-secondary)", borderRadius: 6, padding: "4px 10px", fontSize: 11, cursor: (!draftFrom || !draftTo) ? "default" : "pointer", opacity: (!draftFrom || !draftTo) ? 0.5 : 1 }}
          >
            Apply
          </button>
          {[7, 30, 90].map((d) => (
            <button
              key={d}
              onClick={() => { setDays(d); setCustomRange(null); setDraftFrom(""); setDraftTo(""); }}
              style={{
                background: !customRange && days === d ? "#0F6E56" : "none",
                color: !customRange && days === d ? "#fff" : "var(--color-text-secondary)",
                border: "0.5px solid var(--color-border-secondary)",
                borderRadius: 6, padding: "4px 10px", fontSize: 11, cursor: "pointer",
              }}
            >
              {d}d
            </button>
          ))}
          <button onClick={load} style={{ background: "none", border: "0.5px solid var(--color-border-secondary)", borderRadius: 6, padding: "4px 10px", fontSize: 11, cursor: "pointer", color: "var(--color-text-secondary)" }}>
            {loading ? "Updating…" : "Refresh"}
          </button>
          {/* A plain link, not a fetch: the browser handles the download and
              the admin session cookie rides along automatically. */}
          <a href={`/api/admin/reports/export?days=${days}${customRange ? `&from=${customRange.from}&to=${customRange.to}` : ""}`} style={{ background: "#0F6E56", color: "#fff", border: "none", borderRadius: 6, padding: "5px 12px", fontSize: 11, fontWeight: 500, textDecoration: "none" }}>
            Export XLSX
          </a>
        </div>
      </div>

      <Section title="Audience">
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))", gap: 10 }}>
          <Stat label="Total visitors" value={n(t.total_visitors)} sub="unique, in this period" />
          <Stat label="Registered users" value={n(t.registered_users)} sub="all time" />
          <Stat label="Active today" value={n(a.dau)} sub="ran at least one search" />
          <Stat label="Active this week" value={n(a.wau)} />
          <Stat label="Active this month" value={n(a.mau)} sub="MAU" />
        </div>
      </Section>

      <Section title="Search funnel" note="New visitors by where they came from: pressed Search, asked for a sign-up code, entered it correctly, finished registering, and got an answer. Searching needs an account from 18 December 2026; the code columns count from 19 December and the app column from 22 December (code asked→accepted shown for visitors inside the Facebook or Instagram app).">
        <div className="sllm-scroll-x" style={{ border: "0.5px solid var(--color-border-tertiary)", borderRadius: 10, overflow: "hidden" }}>
          {[["Source", "Visitors", "In FB/IG app", "Pressed search", "Asked for code", "Code accepted", "Registered", "Got an answer"], ...(data.funnel || []).map((f) => [f.source, n(f.visitors), f.in_app ? `${n(f.in_app)} (code ${n(f.in_app_asked)}→${n(f.in_app_ok)})` : "0", n(f.searched), n(f.asked_code), n(f.code_ok), n(f.registered), n(f.answered)])].map((row, i) => (
            <div key={i} style={{ display: "grid", gridTemplateColumns: "1fr 64px 120px 90px 100px 100px 80px 100px", gap: 8, padding: "8px 12px", fontSize: i === 0 ? 10 : 12, textTransform: i === 0 ? "uppercase" : "none", color: i === 0 ? "var(--color-text-tertiary)" : "inherit", borderTop: i === 0 ? "none" : "0.5px solid var(--color-border-tertiary)" }}>
              {row.map((c, j) => <span key={j} style={{ textAlign: j ? "right" : "left" }}>{c}</span>)}
            </div>
          ))}
        </div>
      </Section>

      <Section title="Engagement and revenue" note="Click rate is the number that matters commercially — searches that led someone to a partner product.">
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))", gap: 10 }}>
          <Stat label="Total searches" value={n(searches)} />
          <Stat label="Affiliate clicks" value={n(clicks)} accent="#854F0B" />
          <Stat label="Click rate" value={`${clickRate}%`} sub="clicks per search" accent="#854F0B" />
          <Stat label="Inventory coverage" value={`${coverage}%`} sub="searches with a relevant offer" />
          <Stat label="Hit daily limit" value={n(t.limit_hits)} sub="times users ran out of picks" />
        </div>
      </Section>

      <Section
        title={customRange ? `Revenue — ${customRange.from} to ${customRange.to}` : `Revenue — last ${days} days`}
        note="Conversions are matched to outbound clicks by sub-ID and settle over 30–90 days: pending means inside the return window; approved means the commission is confirmed payable. Amounts are per network and currency — they are deliberately never summed across currencies."
      >
        {(() => {
          const rv = data.revenue || {};
          const rt = rv.totals || {};
          const convRate = Number(rt.out_clicks) > 0 ? ((Number(rt.conversions) / Number(rt.out_clicks)) * 100).toFixed(1) : "0.0";
          return (
            <>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))", gap: 10, marginBottom: 12 }}>
                <Stat label="Outbound clicks" value={n(rt.out_clicks)} sub="tracked via /out/" accent="#854F0B" />
                <Stat label="Conversions" value={n(rt.conversions)} sub={`${convRate}% of clicks`} accent="#854F0B" />
                <Stat label="Pending" value={n(rt.pending)} sub="inside return window" />
                <Stat label="Approved" value={n(rt.approved)} accent="#0F6E56" />
                <Stat label="Declined" value={n(rt.declined)} sub="returned / cancelled" />
              </div>
              {(!rv.byNetwork || rv.byNetwork.length === 0) ? (
                <div style={{ fontSize: 12, color: "var(--color-text-tertiary)" }}>
                  No tracked clicks in this window yet. Rows appear as soon as shoppers click through /out/ links; commission figures appear once the conversion poll matches network transactions back to them.
                </div>
              ) : (
                <div style={{ overflowX: "auto" }}>
                <div style={{ minWidth: 560, border: "0.5px solid var(--color-border-tertiary)", borderRadius: 10, overflow: "hidden" }}>
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 50px 60px 60px 80px 80px 80px", gap: 8, padding: "8px 12px", background: "var(--color-background-tertiary)", fontSize: 10, textTransform: "uppercase", letterSpacing: "0.04em", color: "var(--color-text-tertiary)" }}>
                    <span>Network</span><span>Cur</span><span style={{ textAlign: "right" }}>Clicks</span><span style={{ textAlign: "right" }}>Conv</span><span style={{ textAlign: "right" }}>Order value</span><span style={{ textAlign: "right" }}>Comm. pending</span><span style={{ textAlign: "right" }}>Comm. approved</span>
                  </div>
                  {rv.byNetwork.map((x, i) => (
                    <div key={i} style={{ display: "grid", gridTemplateColumns: "1fr 50px 60px 60px 80px 80px 80px", gap: 8, padding: "8px 12px", fontSize: 12, borderTop: "0.5px solid var(--color-border-tertiary)" }}>
                      <span>{x.network || "—"}</span>
                      <span style={{ color: "var(--color-text-tertiary)", fontSize: 11 }}>{x.currency}</span>
                      <span style={{ textAlign: "right" }}>{n(x.out_clicks)}</span>
                      <span style={{ textAlign: "right" }}>{n(x.conversions)}</span>
                      <span style={{ textAlign: "right", color: "var(--color-text-secondary)" }}>{n(x.order_value)}</span>
                      <span style={{ textAlign: "right", color: "var(--color-text-secondary)" }}>{n(x.commission_pending)}</span>
                      <span style={{ textAlign: "right", fontWeight: 500, color: Number(x.commission_approved) > 0 ? "#0F6E56" : "var(--color-text-tertiary)" }}>{n(x.commission_approved)}</span>
                    </div>
                  ))}
                </div>
                </div>
              )}
            </>
          );
        })()}
      </Section>

      <Section title={customRange ? `Daily activity — ${customRange.from} to ${customRange.to}` : `Daily activity — last ${days} days`}>
        <div className="sllm-scroll-x" style={{ border: "0.5px solid var(--color-border-tertiary)", borderRadius: 10, overflow: "hidden" }}>
          <div style={{ display: "grid", gridTemplateColumns: "90px 1fr 60px 60px 60px", gap: 8, padding: "8px 12px", background: "var(--color-background-tertiary)", fontSize: 10, textTransform: "uppercase", letterSpacing: "0.04em", color: "var(--color-text-tertiary)" }}>
            <span>Date</span><span>Searches</span><span style={{ textAlign: "right" }}>Search</span><span style={{ textAlign: "right" }}>Users</span><span style={{ textAlign: "right" }}>Clicks</span>
          </div>
          <div style={{ maxHeight: 320, overflowY: "auto" }}>
            {data.daily.map((d) => (
              <div key={d.day} style={{ display: "grid", gridTemplateColumns: "90px 1fr 60px 60px 60px", gap: 8, padding: "7px 12px", fontSize: 12, alignItems: "center", borderTop: "0.5px solid var(--color-border-tertiary)" }}>
                <span style={{ color: "var(--color-text-tertiary)", fontSize: 11 }}>
                  {new Date(d.day).toLocaleDateString(undefined, { day: "2-digit", month: "short" })}
                </span>
                <Bar value={Number(d.searches)} max={maxDaily} />
                <span style={{ textAlign: "right" }}>{n(d.searches)}</span>
                <span style={{ textAlign: "right", color: "var(--color-text-secondary)" }}>{n(d.active_users)}</span>
                <span style={{ textAlign: "right", color: Number(d.clicks) > 0 ? "#854F0B" : "var(--color-text-tertiary)" }}>{n(d.clicks)}</span>
              </div>
            ))}
          </div>
        </div>
      </Section>

      <Section title="Most clicked products" note="What people actually click through to buy.">
        {(!data.topProducts || data.topProducts.length === 0) ? (
          <div style={{ fontSize: 12, color: "var(--color-text-tertiary)", padding: "12px 0" }}>No affiliate clicks recorded yet.</div>
        ) : (
          <div className="sllm-scroll-x" style={{ border: "0.5px solid var(--color-border-tertiary)", borderRadius: 10, overflow: "hidden" }}>
            {data.topProducts.map((p, i) => (
              <div key={p.id} style={{ display: "flex", gap: 10, alignItems: "center", padding: "9px 12px", fontSize: 12, borderTop: i === 0 ? "none" : "0.5px solid var(--color-border-tertiary)" }}>
                <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {p.product}
                  <span style={{ color: "var(--color-text-tertiary)" }}> · {p.brand}</span>
                </span>
                <span style={{ fontSize: 11, color: "var(--color-text-tertiary)", whiteSpace: "nowrap" }}>{p.network}</span>
                <div style={{ width: 70 }}><Bar value={Number(p.clicks)} max={maxClicks} color="#854F0B" /></div>
                <span style={{ width: 34, textAlign: "right", fontWeight: 500 }}>{n(p.clicks)}</span>
              </div>
            ))}
          </div>
        )}
      </Section>

      <Section title="Clicks by network">
        {(!data.byNetwork || data.byNetwork.length === 0) ? (
          <div style={{ fontSize: 12, color: "var(--color-text-tertiary)" }}>No clicks yet.</div>
        ) : (
          <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
            {data.byNetwork.map((x) => (
              <div key={x.network} style={{ background: "var(--color-background-secondary)", border: "0.5px solid var(--color-border-tertiary)", borderRadius: 8, padding: "8px 14px", fontSize: 12 }}>
                <span style={{ color: "var(--color-text-secondary)" }}>{x.network}</span>
                <span style={{ fontWeight: 600, marginLeft: 8 }}>{n(x.clicks)}</span>
              </div>
            ))}
          </div>
        )}
      </Section>

      <Section title="Most active users" note="Identified by account or anonymous session token — no shopping history is stored against either.">
        <div className="sllm-scroll-x" style={{ border: "0.5px solid var(--color-border-tertiary)", borderRadius: 10, overflow: "hidden", maxHeight: 300, overflowY: "auto" }}>
          {data.topUsers.map((u, i) => (
            <div key={u.identity} style={{ display: "grid", gridTemplateColumns: "1fr 70px 70px 90px", gap: 8, padding: "7px 12px", fontSize: 12, borderTop: i === 0 ? "none" : "0.5px solid var(--color-border-tertiary)" }}>
              <span style={{ fontFamily: "monospace", fontSize: 11, color: "var(--color-text-secondary)", overflow: "hidden", textOverflow: "ellipsis" }}>
                {String(u.identity).startsWith("user_") ? "registered" : "guest"} · {String(u.identity).slice(-8)}
              </span>
              <span style={{ textAlign: "right" }}>{n(u.searches)}</span>
              <span style={{ textAlign: "right", color: "var(--color-text-tertiary)" }}>{n(u.active_days)}d</span>
              <span style={{ textAlign: "right", fontSize: 11, color: "var(--color-text-tertiary)" }}>
                {new Date(u.last_seen).toLocaleDateString(undefined, { day: "2-digit", month: "short" })}
              </span>
            </div>
          ))}
        </div>
      </Section>

      <Section title="Where visitors come from" note="First-party attribution — no third-party trackers involved.">
        {(!data.sources || data.sources.length === 0) ? (
          <div style={{ fontSize: 12, color: "var(--color-text-tertiary)" }}>No visits recorded yet.</div>
        ) : (
          <div className="sllm-scroll-x" style={{ border: "0.5px solid var(--color-border-tertiary)", borderRadius: 10, overflow: "hidden" }}>
            {data.sources.map((s, i) => (
              <div key={i} style={{ display: "grid", gridTemplateColumns: "1fr 100px 70px 60px", gap: 8, padding: "8px 12px", fontSize: 12, borderTop: i === 0 ? "none" : "0.5px solid var(--color-border-tertiary)" }}>
                <span>{s.source}</span>
                <span style={{ color: "var(--color-text-tertiary)", fontSize: 11 }}>{s.campaign || s.medium || "—"}</span>
                <span style={{ textAlign: "right" }}>{n(s.visitors)}</span>
                <span style={{ textAlign: "right", color: "var(--color-text-tertiary)" }}>{n(s.visits)}</span>
              </div>
            ))}
          </div>
        )}
      </Section>

      <Section title="Campaign performance" note="Visitors, the searches they ran, and the partner clicks they produced — what an ad campaign actually returned.">
        {(!data.campaigns || data.campaigns.length === 0) ? (
          <div style={{ fontSize: 12, color: "var(--color-text-tertiary)" }}>Nothing to show yet.</div>
        ) : (
          <div className="sllm-scroll-x" style={{ border: "0.5px solid var(--color-border-tertiary)", borderRadius: 10, overflow: "hidden" }}>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 70px 70px 70px", gap: 8, padding: "8px 12px", background: "var(--color-background-tertiary)", fontSize: 10, textTransform: "uppercase", letterSpacing: "0.04em", color: "var(--color-text-tertiary)" }}>
              <span>Source</span><span>Campaign</span><span style={{ textAlign: "right" }}>Visitors</span><span style={{ textAlign: "right" }}>Searches</span><span style={{ textAlign: "right" }}>Clicks</span>
            </div>
            {data.campaigns.map((c, i) => (
              <div key={i} style={{ display: "grid", gridTemplateColumns: "1fr 1fr 70px 70px 70px", gap: 8, padding: "8px 12px", fontSize: 12, borderTop: "0.5px solid var(--color-border-tertiary)" }}>
                <span>{c.source}</span>
                <span style={{ color: "var(--color-text-tertiary)", fontSize: 11 }}>{c.campaign || "—"}</span>
                <span style={{ textAlign: "right" }}>{n(c.visitors)}</span>
                <span style={{ textAlign: "right" }}>{n(c.searches)}</span>
                <span style={{ textAlign: "right", color: Number(c.affiliate_clicks) > 0 ? "#854F0B" : "var(--color-text-tertiary)" }}>{n(c.affiliate_clicks)}</span>
              </div>
            ))}
          </div>
        )}
      </Section>

      {data.publication && (
        <Section title="Answer pages (publication health)" note="only gate-passing drafts are published · publication rate climbing much above 15% means the gate has gone soft">
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 10 }}>
            {[
              ["Published (indexed)", data.publication.published],
              ["Drafts held back", data.publication.drafts],
              ["Withdrawn", data.publication.withdrawn],
              ["Publication rate", `${data.publication.publicationRate}%`],
            ].map(([label, value]) => (
              <div key={label} style={{ background: "var(--color-background-secondary)", border: "0.5px solid var(--color-border-tertiary)", borderRadius: 8, padding: "9px 14px", minWidth: 120 }}>
                <div style={{ fontSize: 10, color: "var(--color-text-tertiary)", marginBottom: 3 }}>{label}</div>
                <div style={{ fontSize: 18, fontWeight: 600 }}>{typeof value === "number" ? n(value) : value}</div>
              </div>
            ))}
          </div>
          {data.publication.failures.length > 0 && (
            <>
              <div style={{ fontSize: 11, color: "var(--color-text-tertiary)", marginBottom: 6 }}>Why drafts are being held back — tells you which threshold to tune:</div>
              <div style={{ border: "0.5px solid var(--color-border-tertiary)", borderRadius: 10, overflow: "hidden" }}>
                {data.publication.failures.map((f, i) => (
                  <div key={f.reason} style={{ display: "flex", justifyContent: "space-between", padding: "6px 12px", fontSize: 12, borderTop: i > 0 ? "0.5px solid var(--color-border-tertiary)" : "none" }}>
                    <span>{f.reason.replace(/_/g, " ")}</span>
                    <span style={{ fontWeight: 600 }}>{n(f.count)}</span>
                  </div>
                ))}
              </div>
            </>
          )}
        </Section>
      )}

      {data.pwa && (
        <Section title="App installs" note={`${n(data.pwa.visitors)} unique visitors in range · app users counts every platform (iOS reports no install event, so the install rate understates adoption)`}>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 10 }}>
            {[
              ["Installs (Android/desktop)", data.pwa.installs, data.pwa.installRate],
              ["App users", data.pwa.appUsers, data.pwa.appUserRate],
              ["App sessions", data.pwa.appSessions, null],
              ["Prompts dismissed", data.pwa.dismissed, null],
            ].map(([label, value, per100]) => (
              <div key={label} style={{ background: "var(--color-background-secondary)", border: "0.5px solid var(--color-border-tertiary)", borderRadius: 8, padding: "9px 14px", minWidth: 130 }}>
                <div style={{ fontSize: 10, color: "var(--color-text-tertiary)", marginBottom: 3 }}>{label}</div>
                <div style={{ fontSize: 18, fontWeight: 600 }}>{n(value)}</div>
                {per100 !== null && per100 !== undefined && (
                  <div style={{ fontSize: 11, color: "#0F6E56", marginTop: 2 }}>{per100} per 100 visitors</div>
                )}
              </div>
            ))}
          </div>
          {data.pwa.daily.some((r) => Number(r.installs) || Number(r.app_users)) && (
            <div className="sllm-scroll-x" style={{ border: "0.5px solid var(--color-border-tertiary)", borderRadius: 10, overflow: "hidden" }}>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 110px 110px", gap: 8, padding: "8px 12px", background: "var(--color-background-tertiary)", fontSize: 10, textTransform: "uppercase", letterSpacing: "0.04em", color: "var(--color-text-tertiary)" }}>
                <span>Day</span><span style={{ textAlign: "right" }}>Installs</span><span style={{ textAlign: "right" }}>App users</span>
              </div>
              {data.pwa.daily.slice(0, 14).map((r, i) => (
                <div key={i} style={{ display: "grid", gridTemplateColumns: "1fr 110px 110px", gap: 8, padding: "6px 12px", fontSize: 12, borderTop: "0.5px solid var(--color-border-tertiary)" }}>
                  <span>{new Date(r.day).toLocaleDateString()}</span>
                  <span style={{ textAlign: "right", fontWeight: 500 }}>{n(r.installs)}</span>
                  <span style={{ textAlign: "right" }}>{n(r.app_users)}</span>
                </div>
              ))}
            </div>
          )}
        </Section>
      )}

      {data.clicksReport && (
        <Section title="Link clicks" note="sponsored = affiliate redirects · alternative = tracked, unmonetized web-search links (brand-demand evidence)">
          <div className="sllm-scroll-x" style={{ border: "0.5px solid var(--color-border-tertiary)", borderRadius: 10, overflow: "hidden", marginBottom: 12 }}>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 110px 110px", gap: 8, padding: "8px 12px", background: "var(--color-background-tertiary)", fontSize: 10, textTransform: "uppercase", letterSpacing: "0.04em", color: "var(--color-text-tertiary)" }}>
              <span>Day</span><span style={{ textAlign: "right" }}>Sponsored</span><span style={{ textAlign: "right" }}>Alternative</span>
            </div>
            {data.clicksReport.byDay.slice(0, 14).map((r, i) => (
              <div key={i} style={{ display: "grid", gridTemplateColumns: "1fr 110px 110px", gap: 8, padding: "6px 12px", fontSize: 12, borderTop: "0.5px solid var(--color-border-tertiary)" }}>
                <span>{new Date(r.day).toLocaleDateString()}</span>
                <span style={{ textAlign: "right", fontWeight: 500 }}>{Number(r.sponsored_clicks).toLocaleString()}</span>
                <span style={{ textAlign: "right" }}>{Number(r.alternative_clicks).toLocaleString()}</span>
              </div>
            ))}
          </div>
          {data.clicksReport.altDemand.length > 0 && (
            <>
              <div style={{ fontSize: 11, color: "var(--color-text-tertiary)", marginBottom: 6 }}>Alternative demand — the brand-conversation sheet ("your product pulled N clicks on our platform"):</div>
              <div className="sllm-scroll-x" style={{ border: "0.5px solid var(--color-border-tertiary)", borderRadius: 10, overflow: "hidden" }}>
                {data.clicksReport.altDemand.slice(0, 10).map((r, i) => (
                  <div key={i} style={{ display: "flex", justifyContent: "space-between", gap: 10, padding: "6px 12px", fontSize: 12, borderTop: i > 0 ? "0.5px solid var(--color-border-tertiary)" : "none" }}>
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{r.brand !== "—" ? `${r.brand} · ` : ""}{r.product}</span>
                    <span style={{ fontWeight: 600, whiteSpace: "nowrap" }}>{Number(r.clicks).toLocaleString()} clicks</span>
                  </div>
                ))}
              </div>
            </>
          )}
        </Section>
      )}

      {data.rewards && (
        <Section title="Rewards programme" note={`${n(data.rewards.members)} members · outstanding liability: ${n(data.rewards.outstandingPoints)} points (₹${n(data.rewards.outstandingPoints)})`}>
          {/* Platform-fee readout (2026-08-25: flat model, no plan tier) —
              blocks paid, the revenue that represents, and how many members
              are currently sitting at an unpaid ceiling right now. */}
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 8 }}>
            <div style={{ background: "var(--color-background-secondary)", border: "0.5px solid var(--color-border-tertiary)", borderRadius: 8, padding: "7px 12px", fontSize: 11 }}>
              <span style={{ color: "var(--color-text-tertiary)" }}>Platform-fee blocks paid</span>
              <span style={{ fontWeight: 600, marginLeft: 8 }}>{n(data.rewards.platformFeeBlocksPaid || 0)}</span>
            </div>
            <div style={{ background: "var(--color-background-secondary)", border: "0.5px solid var(--color-border-tertiary)", borderRadius: 8, padding: "7px 12px", fontSize: 11 }}>
              <span style={{ color: "var(--color-text-tertiary)" }}>Platform-fee revenue</span>
              <span style={{ fontWeight: 600, marginLeft: 8 }}>₹{n(data.rewards.platformFeeRevenue || 0)}</span>
            </div>
            <div style={{ background: "#FDF8EF", border: "0.5px solid #EADFC8", borderRadius: 8, padding: "7px 12px", fontSize: 11 }}>
              <span style={{ color: "#854F0B" }}>Members at their ceiling, unpaid</span>
              <span style={{ fontWeight: 700, marginLeft: 8, color: "#854F0B" }}>{n(data.rewards.membersAtCeiling || 0)}</span>
            </div>
          </div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 10 }}>
            {data.rewards.issuance.map((x, i) => (
              <div key={i} style={{ background: "var(--color-background-secondary)", border: "0.5px solid var(--color-border-tertiary)", borderRadius: 8, padding: "7px 12px", fontSize: 11 }}>
                <span style={{ color: "var(--color-text-tertiary)" }}>{x.source} · {x.status}</span>
                <span style={{ fontWeight: 600, marginLeft: 8 }}>{n(Math.floor(x.points))} pts</span>
              </div>
            ))}
          </div>
          {(data.rewards.dailyIssuance || []).length > 0 && (() => {
            // Collapse the raw (day, source) rows into a per-day total for a
            // compact trend readout — the per-source breakdown above already
            // covers the split, this is purely "is issuance growing".
            const byDay = {};
            for (const r of data.rewards.dailyIssuance) {
              const d = new Date(r.day).toLocaleDateString();
              byDay[d] = (byDay[d] || 0) + Number(r.points);
            }
            const days = Object.entries(byDay).slice(-14);
            const max = Math.max(1, ...days.map(([, v]) => v));
            return (
              <div style={{ margin: "10px 0" }}>
                <div style={{ fontSize: 11, color: "var(--color-text-tertiary)", marginBottom: 6 }}>Points issued per day (last 14 days):</div>
                <div style={{ display: "flex", gap: 4, alignItems: "flex-end", height: 60 }}>
                  {days.map(([d, v]) => (
                    <div key={d} title={`${d}: ${n(Math.floor(v))} pts`} style={{ flex: 1, background: "#0F6E56", borderRadius: "3px 3px 0 0", height: `${Math.max(3, (v / max) * 100)}%`, minWidth: 6 }} />
                  ))}
                </div>
              </div>
            );
          })()}
          {(data.rewards.feedback || []).length > 0 && (
            <div style={{ margin: "10px 0" }}>
              <div style={{ fontSize: 11, color: "var(--color-text-tertiary)", marginBottom: 6 }}>Why engaged users say they don&apos;t buy (checkpoint feedback):</div>
              {data.rewards.feedback.map((f, i) => (
                <div key={i} style={{ fontSize: 12, padding: "5px 0", borderBottom: "0.5px solid var(--color-border-tertiary)", color: "var(--color-text-secondary)" }}>
                  <span style={{ color: "var(--color-text-tertiary)", fontSize: 11 }}>[{f.kind} · block {f.block_number} · {f.user_prefix}…]</span> {f.feedback}
                </div>
              ))}
            </div>
          )}
          {data.rewards.byVoucher.length > 0 && (
            <div className="sllm-scroll-x" style={{ border: "0.5px solid var(--color-border-tertiary)", borderRadius: 10, overflow: "hidden" }}>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 90px 90px 110px", gap: 8, padding: "8px 12px", background: "var(--color-background-tertiary)", fontSize: 10, textTransform: "uppercase", letterSpacing: "0.04em", color: "var(--color-text-tertiary)" }}>
                <span>Voucher</span><span style={{ textAlign: "right" }}>Status</span><span style={{ textAlign: "right" }}>Count</span><span style={{ textAlign: "right" }}>Value (₹)</span>
              </div>
              {data.rewards.byVoucher.map((v, i) => (
                <div key={i} style={{ display: "grid", gridTemplateColumns: "1fr 90px 90px 110px", gap: 8, padding: "7px 12px", fontSize: 12, borderTop: "0.5px solid var(--color-border-tertiary)" }}>
                  <span>{v.voucher_type}</span>
                  <span style={{ textAlign: "right", fontSize: 11, color: "var(--color-text-tertiary)" }}>{v.status}</span>
                  <span style={{ textAlign: "right" }}>{n(v.redemptions)}</span>
                  <span style={{ textAlign: "right", fontWeight: 500 }}>{n(v.points_value)}</span>
                </div>
              ))}
            </div>
          )}
        </Section>
      )}


      <Section title="Quick-commerce handoff & shopping list" note="How often the 'Need it fast?' row was shown, taps to each app, and items added to shopping lists. Plain search links with no affiliate revenue — this is demand evidence for partner conversations.">
        {(() => {
          const rows = data.quickCommerce || [];
          const shown = rows.filter((r) => r.event_type === "qc_shown").reduce((s, r) => s + Number(r.n), 0);
          const clicksBy = rows.filter((r) => r.event_type === "qc_click");
          const clicks = clicksBy.reduce((s, r) => s + Number(r.n), 0);
          const listAdds = rows.filter((r) => r.event_type === "list_add");
          const listAddsN = listAdds.reduce((s, r) => s + Number(r.n), 0);
          const listPeople = listAdds.reduce((s, r) => Math.max(s, Number(r.people)), 0);
          if (!shown && !clicks && !listAddsN) return <div style={{ fontSize: 12, color: "var(--color-text-tertiary)" }}>No handoffs or list adds yet in this period.</div>;
          return (
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <div style={{ background: "var(--color-background-secondary)", border: "0.5px solid var(--color-border-tertiary)", borderRadius: 8, padding: "7px 12px", fontSize: 11 }}>
                <span style={{ color: "var(--color-text-tertiary)" }}>Shown</span><span style={{ fontWeight: 600, marginLeft: 8 }}>{n(shown)}</span>
              </div>
              <div style={{ background: "var(--color-background-secondary)", border: "0.5px solid var(--color-border-tertiary)", borderRadius: 8, padding: "7px 12px", fontSize: 11 }}>
                <span style={{ color: "var(--color-text-tertiary)" }}>Taps</span><span style={{ fontWeight: 600, marginLeft: 8 }}>{n(clicks)}</span>
                <span style={{ color: "var(--color-text-tertiary)", marginLeft: 8 }}>{shown > 0 ? ((clicks / shown) * 100).toFixed(1) + "% of shown" : ""}</span>
              </div>
              <div style={{ background: "var(--color-background-secondary)", border: "0.5px solid var(--color-border-tertiary)", borderRadius: 8, padding: "7px 12px", fontSize: 11 }}>
                <span style={{ color: "var(--color-text-tertiary)" }}>List adds</span><span style={{ fontWeight: 600, marginLeft: 8 }}>{n(listAddsN)}</span>
                <span style={{ color: "var(--color-text-tertiary)", marginLeft: 6 }}>({n(listPeople)} people)</span>
              </div>
              {clicksBy.map((r, i) => (
                <div key={i} style={{ background: "var(--color-background-secondary)", border: "0.5px solid var(--color-border-tertiary)", borderRadius: 8, padding: "7px 12px", fontSize: 11 }}>
                  <span style={{ color: "var(--color-text-tertiary)", textTransform: "capitalize" }}>{r.platform}</span><span style={{ fontWeight: 600, marginLeft: 8 }}>{n(r.n)}</span>
                  <span style={{ color: "var(--color-text-tertiary)", marginLeft: 6 }}>({n(r.people)} people)</span>
                </div>
              ))}
            </div>
          );
        })()}
      </Section>
    </div>
  );
}
