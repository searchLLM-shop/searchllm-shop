// app/billing/page.jsx
//
// The step between a "Pay" button and Razorpay: collects what the GST invoice
// needs. Prefilled from the member's last payment, confirmed every time.

import { auth } from "@clerk/nextjs/server";
import { getBillingDetails, getDecryptedPhonesForUsers } from "@/lib/db";
import { LOYALTY } from "@/lib/constants";
import { supplierConfig } from "@/lib/gst";
import { stateName } from "@/lib/indiaStates";
import BillingForm from "./BillingForm";

export const dynamic = "force-dynamic";
export const metadata = { title: "Billing details — SearchLLM.shop", robots: { index: false, follow: false } };

export default async function BillingPage() {
  const { userId } = await auth();
  const main = { maxWidth: 520, margin: "32px auto", padding: "0 20px", color: "#1a1a1a", fontFamily: "system-ui, sans-serif" };

  if (!userId) {
    return (
      <main style={main}>
        <p style={{ fontSize: 14 }}>Please <a href="/" style={{ color: "#0F6E56" }}>sign in</a> to pay the platform fee.</p>
      </main>
    );
  }

  const [saved, phones] = await Promise.all([
    getBillingDetails(userId).catch(() => null),
    getDecryptedPhonesForUsers([userId]).catch(() => new Map()),
  ]);
  const cfg = supplierConfig();

  return (
    <main style={main}>
      <h1 style={{ fontSize: 20, fontWeight: 600, marginBottom: 10 }}>Billing details for your invoice</h1>
      <p style={{ fontSize: 13, color: "#555", lineHeight: 1.7 }}>
        Enter your own details, as the person paying. Your state decides how the {cfg.rate}% GST inside the ₹{LOYALTY.PLATFORM_FEE_INR} is shown: {stateName(cfg.stateCode)} is CGST {cfg.rate / 2}% + SGST {cfg.rate / 2}%, any other state or union territory is IGST {cfg.rate}%. You pay ₹{LOYALTY.PLATFORM_FEE_INR} either way.
      </p>
      <p style={{ fontSize: 13, color: "#555", lineHeight: 1.7 }}>
        Voucher details are asked separately when you redeem, so you can gift a voucher to someone else.
      </p>
      <BillingForm initial={saved} mobile={phones.get(userId) || null} fee={LOYALTY.PLATFORM_FEE_INR} />
    </main>
  );
}
