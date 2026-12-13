// lib/invoicePdf.js
//
// A one-page receipt / GST tax invoice as a real PDF, with no dependency.
// The document is a handful of text lines, so a hand-written PDF (standard
// Helvetica fonts, no embedding) is smaller and safer than a PDF library:
// nothing to install, nothing to keep patched, deterministic output.
//
// Standard PDF fonts cannot show the rupee sign, so amounts are written
// "Rs. 399.00" here (the on-screen invoice page uses the ₹ symbol). Any other
// non-Latin-1 character is replaced rather than corrupting the file.

import { invoiceView } from "./invoiceView.js";

const PAGE_W = 595; // A4 in points
const PAGE_H = 842;

function sanitize(s) {
  return String(s ?? "")
    .replace(/₹/g, "Rs. ")
    .replace(/[—–]/g, "-")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[^\x20-\x7E]/g, "?");
}

function esc(s) {
  return sanitize(s).replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

function money(paise) {
  return `Rs. ${(Number(paise) / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function wrap(text, max) {
  const words = sanitize(text).split(/\s+/).filter(Boolean);
  const lines = [];
  let cur = "";
  for (const w of words) {
    if ((cur + " " + w).trim().length > max) {
      if (cur) lines.push(cur);
      cur = w;
    } else {
      cur = (cur + " " + w).trim();
    }
  }
  if (cur) lines.push(cur);
  return lines;
}

// Helvetica advance widths (per 1000) for characters 32..126, needed to
// centre the title and right-align values.
const WIDTHS = [278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584];
const BOLD_WIDTHS = [278,333,474,556,556,889,722,238,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,333,333,584,584,584,611,975,722,722,722,722,667,611,778,722,278,556,722,611,833,722,778,667,778,722,667,611,722,667,944,667,667,611,333,278,333,584,556,333,556,611,556,611,556,333,611,611,278,278,556,278,889,611,611,611,611,389,556,333,611,556,778,556,556,500,389,280,389,584];

function textWidth(str, size, bold) {
  const table = bold ? BOLD_WIDTHS : WIDTHS;
  let total = 0;
  for (const ch of sanitize(str)) total += table[ch.charCodeAt(0) - 32] ?? 556;
  return (total * size) / 1000;
}

const LEFT = 50;
const RIGHT = PAGE_W - 50;

// doc: a row from getPaymentDocument(); cfg: supplierConfig().
export function buildInvoicePdf(doc, cfg) {
  const view = invoiceView(doc, cfg);
  const ops = [];
  let y = PAGE_H - 60;
  const text = (x, size, bold, str) => ops.push(`BT /${bold ? "F2" : "F1"} ${size} Tf ${x.toFixed(2)} ${y} Td (${esc(str)}) Tj ET`);
  const rule = () => ops.push(`0.6 w ${LEFT} ${y} m ${RIGHT} ${y} l S`);
  // Label on the left, value right-aligned; long values wrap onto more lines.
  const row = (label, value, { bold = false, size = 11, wrapLabel = 60, wrapValue = 52 } = {}) => {
    const labels = wrap(label, wrapLabel);
    const values = wrap(value, wrapValue);
    for (let i = 0; i < Math.max(labels.length, values.length); i++) {
      if (labels[i]) text(LEFT, size, bold, labels[i]);
      if (values[i]) text(RIGHT - textWidth(values[i], size, bold), size, bold, values[i]);
      y -= size + 5;
    }
    y -= 5;
  };

  text((PAGE_W - textWidth(view.title, 18, true)) / 2, 18, true, view.title);
  y -= 34;

  text(LEFT, 13, true, view.supplier.name);
  y -= 20;
  for (const line of wrap(view.supplier.address || "", 95)) {
    text(LEFT, 10, false, line);
    y -= 14;
  }
  if (view.supplier.gstin) {
    y -= 4;
    text(LEFT, 11, true, "GSTIN:");
    text(LEFT + textWidth("GSTIN: ", 11, true), 11, false, view.supplier.gstin);
    y -= 14;
  }
  y -= 6;
  rule();
  y -= 22;

  for (const [label, value] of view.rows) row(label, value);
  y -= 2;
  rule();
  y -= 22;

  view.lines.forEach(([label, paise], i) => row(label, money(paise), { bold: i === 0, wrapLabel: 62 }));
  rule();
  y -= 22;
  row(view.total[0], money(view.total[1]), { bold: true, size: 13 });

  y -= 18;
  if (!view.isInvoice) {
    for (const line of wrap("This is a receipt for the payment above. The amount paid is inclusive of any applicable taxes.", 90)) {
      text(LEFT, 9, false, line);
      y -= 12;
    }
  }
  text(LEFT, 9, false, "Computer-generated; no signature required. Questions: deploy@pibitsai.com");

  const stream = ops.join("\n");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 5 0 R /F2 6 0 R >> >> /Contents 4 0 R >>`,
    `<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>",
  ];

  let pdf = "%PDF-1.4\n";
  const offsets = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(pdf, "latin1"));
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefAt = Buffer.byteLength(pdf, "latin1");
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) pdf += `${String(off).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}
