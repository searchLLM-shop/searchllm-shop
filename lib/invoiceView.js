// lib/invoiceView.js
//
// What a receipt / tax invoice says, in one place, so the on-screen page and
// the PDF can never drift apart. Amounts stay in paise; each renderer formats
// its own currency symbol.

import { stateName } from "./indiaStates.js";

const day = (d) =>
  new Date(d).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" });

// doc: a row from getPaymentDocument(); cfg: supplierConfig().
export function invoiceView(doc, cfg) {
  const isInvoice = doc.docType === "tax_invoice";
  const to = doc.recipient || null;
  const stateCode = doc.placeOfSupply || to?.stateCode || null;
  const state = stateName(stateCode);
  const interState = Number(doc.igstPaise) > 0;

  const rows = [
    [isInvoice ? "Invoice Number" : "Receipt Number", doc.docNumber],
    [isInvoice ? "Invoice Date" : "Receipt Date", day(doc.issuedAt || doc.paidAt)],
    ["Payment Date", day(doc.paidAt)],
    ["Payment Reference", doc.paymentId],
    ["Billed To", to ? `${to.firstName} ${to.lastName}` : "SearchLLM.shop Member"],
  ];
  if (to) {
    rows.push(["Address", `${[to.address, to.city].filter(Boolean).join(", ")} - ${to.pincode}`]);
    if (to.mobile) rows.push(["Mobile", to.mobile]);
    rows.push(["Email", to.email]);
  }
  if (isInvoice && state) {
    rows.push(
      ["Customer State", state],
      ["Place of Supply", `${state} (${stateCode})`],
      ["Supply Type", interState ? "B2C - Inter-State" : "B2C - Intra-State"],
      ["Reverse Charge Applicable", "No"]
    );
  }

  const rate = Number(doc.gstRate);
  const lines = [[`${doc.description}${isInvoice && doc.sac ? ` (SAC ${doc.sac})` : ""}`, isInvoice ? doc.taxablePaise : doc.amountPaise]];
  if (isInvoice) {
    if (doc.cgstPaise > 0) lines.push([`CGST @ ${rate / 2}%`, doc.cgstPaise]);
    if (doc.sgstPaise > 0) lines.push([`SGST @ ${rate / 2}%`, doc.sgstPaise]);
    if (doc.igstPaise > 0) lines.push([`IGST @ ${rate}%`, doc.igstPaise]);
  }

  return {
    isInvoice,
    title: isInvoice ? "TAX INVOICE" : "PAYMENT RECEIPT",
    supplier: { name: cfg.legalName, address: cfg.address, gstin: doc.supplierGstin || null },
    rows,
    lines,
    total: [isInvoice ? "Total paid (inclusive of GST)" : "Total paid", doc.amountPaise],
  };
}
