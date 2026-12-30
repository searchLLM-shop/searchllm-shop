"use client";

// The DPDP consent box, used by the one-off prompt for
// existing members (sign-up itself shows a one-line agreement notice). Never pre-ticked. Says what is collected, why, that it is
// not sold, and how to withdraw.
export default function ConsentCheckbox({ checked, onChange }) {
  return (
    <label style={{ display: "flex", alignItems: "flex-start", gap: 8, fontSize: 12, color: "#374151", marginTop: 12, lineHeight: 1.5, cursor: "pointer" }}>
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} style={{ marginTop: 2, flexShrink: 0 }} />
      <span>
        I agree that SearchLLM.shop may use my mobile number and my activity on the site to create my account, answer my searches, run the rewards programme and keep the service safe, and may text me about my account: sign-in codes, my points and when a gift voucher is ready. This is set out in the{" "}
        <a href="/privacy" target="_blank" style={{ color: "#0F6E56" }}>Privacy Policy</a> and{" "}
        <a href="/terms" target="_blank" style={{ color: "#0F6E56" }}>Terms</a>. My data is never sold. I can withdraw this consent at any time from Privacy in my account or by writing to deploy@pibitsai.com.
      </span>
    </label>
  );
}
