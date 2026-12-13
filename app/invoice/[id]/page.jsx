// app/invoice/[id]/page.jsx
//
// A printable receipt / GST tax invoice for one platform-fee payment.
// Owner-only: the document is looked up by (id, session user id), so one
// shopper can never open another's. "Print / Save as PDF" uses the
// browser's own print dialog. The wording comes from lib/invoiceView.js,
// shared with the downloadable PDF.

import { auth } from "@clerk/nextjs/server";
import { notFound } from "next/navigation";
import { getPaymentDocument } from "@/lib/db";
import { supplierConfig, formatInrPaise } from "@/lib/gst";
import { invoiceView } from "@/lib/invoiceView";
import PrintButton from "./PrintButton";

export const dynamic = "force-dynamic";
export const metadata = { title: "Invoice — SearchLLM.shop", robots: { index: false, follow: false } };

const rowStyle = { display: "flex", justifyContent: "space-between", gap: 24, padding: "7px 0", fontSize: 14 };
const value = { textAlign: "right", overflowWrap: "anywhere" };
const rule = { borderTop: "1px solid #ddd", margin: "14px 0" };

export default async function InvoicePage({ params }) {
  const { id } = await params;
  const { userId } = await auth();
  const docId = Number.parseInt(id, 10);
  if (!userId || !Number.isInteger(docId)) notFound();

  const doc = await getPaymentDocument(userId, docId);
  if (!doc) notFound();

  const view = invoiceView(doc, supplierConfig());

  return (
    <main style={{ maxWidth: 640, margin: "32px auto", padding: "0 20px", color: "#1a1a1a", fontFamily: "system-ui, sans-serif" }}>
      <h1 style={{ fontSize: 20, fontWeight: 700, textAlign: "center", margin: "0 0 20px" }}>{view.title}</h1>

      <div style={{ fontSize: 16, fontWeight: 700 }}>{view.supplier.name}</div>
      {view.supplier.address && <div style={{ fontSize: 13, marginTop: 8 }}>{view.supplier.address}</div>}
      {view.supplier.gstin && <div style={{ fontSize: 14, marginTop: 8 }}><strong>GSTIN:</strong> {view.supplier.gstin}</div>}

      <div style={rule} />
      {view.rows.map(([label, text]) => (
        <div key={label} style={rowStyle}><span style={{ flexShrink: 0 }}>{label}</span><span style={value}>{text}</span></div>
      ))}

      <div style={rule} />
      {view.lines.map(([label, paise], i) => (
        <div key={label} style={{ ...rowStyle, fontWeight: i === 0 ? 600 : 400 }}><span>{label}</span><span style={{ whiteSpace: "nowrap" }}>{formatInrPaise(paise)}</span></div>
      ))}
      <div style={rule} />
      <div style={{ ...rowStyle, fontSize: 16, fontWeight: 700 }}>
        <span>{view.total[0]}</span>
        <span>{formatInrPaise(view.total[1])}</span>
      </div>

      {!view.isInvoice && (
        <p style={{ fontSize: 12, color: "#666", marginTop: 20 }}>
          This is a receipt for the payment above. The amount paid is inclusive of any applicable taxes.
        </p>
      )}
      <p style={{ fontSize: 12, color: "#666", marginTop: 16 }}>
        Computer-generated; no signature required. Questions: deploy@pibitsai.com
      </p>

      <PrintButton />
    </main>
  );
}
