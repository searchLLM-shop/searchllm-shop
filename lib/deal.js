// lib/deal.js
//
// "Steal a Deal" (2026-12-30): a member who orders ₹3,000 or more through one of
// our partner links uploads two screenshots (order placed, order delivered);
// an admin checks them and awards a gift voucher that needs NO platform fee.
//
// What makes a claim eligible is our own record of the member clicking the
// partner link (/out/, network_clicks) while signed in — the other links on an
// answer (/alt, search links) are never recorded there, so cannot be claimed.
// Amazon is excluded: its affiliate rules forbid rewarding purchases.
//
// Screenshots carry names, addresses and payment details, so they are stored
// encrypted, shown only to admins, and deleted 90 days after the decision.
import { createHash } from "crypto";
import { query } from "@/lib/db";
import { encryptPII, decryptPII } from "@/lib/piiCrypto";
import { DEAL } from "@/lib/dealConfig";
import { LOYALTY } from "@/lib/constants";

let ready = null;
export function ensureDealTables() {
  if (!ready) {
    ready = (async () => {
      await query(`CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
      await query(`CREATE TABLE IF NOT EXISTS deal_claims (
        id SERIAL PRIMARY KEY,
        user_id TEXT NOT NULL,
        click_id TEXT NOT NULL,
        order_id TEXT NOT NULL,
        order_amount NUMERIC(12,2) NOT NULL,
        order_date DATE NOT NULL,
        status TEXT NOT NULL DEFAULT 'draft',   -- draft | submitted | approved | rejected
        voucher_inr INTEGER,
        admin_note TEXT,
        decided_by TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        submitted_at TIMESTAMPTZ,
        decided_at TIMESTAMPTZ
      )`);
      // One order can be claimed once, by anyone; a rejected claim frees it.
      await query(`CREATE UNIQUE INDEX IF NOT EXISTS deal_claims_order ON deal_claims (lower(order_id)) WHERE status <> 'rejected'`);
      await query(`CREATE TABLE IF NOT EXISTS deal_proofs (
        claim_id INTEGER NOT NULL REFERENCES deal_claims(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,                     -- order | delivered
        mime TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        data_encrypted TEXT NOT NULL,
        uploaded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (claim_id, kind)
      )`);
      await query(`ALTER TABLE app_settings ENABLE ROW LEVEL SECURITY`);
      await query(`ALTER TABLE deal_claims ENABLE ROW LEVEL SECURITY`);
      await query(`ALTER TABLE deal_proofs ENABLE ROW LEVEL SECURITY`);
    })().catch((err) => {
      ready = null; // try again next time
      throw err;
    });
  }
  return ready;
}

// --- Campaign switch ---------------------------------------------------------
export const DEAL_MODES = ["off", "test", "live"];

export async function getDealMode() {
  await ensureDealTables();
  const { rows } = await query(`SELECT value FROM app_settings WHERE key = 'deal_mode'`);
  return DEAL_MODES.includes(rows[0]?.value) ? rows[0].value : "live";
}

export async function setDealMode(mode) {
  if (!DEAL_MODES.includes(mode)) return false;
  await ensureDealTables();
  await query(
    `INSERT INTO app_settings (key, value) VALUES ('deal_mode', $1)
     ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = now()`,
    [mode]
  );
  return true;
}

export const dealOpenFor = (mode, isAdmin) => mode === "live" || (mode === "test" && isAdmin);

// --- Amazon switch ----------------------------------------------------------
// On unless an admin turns it off (owner's decision, 2026-12-30). Note that
// Amazon's Associates rules forbid offering any incentive for using its links,
// and breaking them can close the account.
export async function getDealAmazon() {
  await ensureDealTables();
  const { rows } = await query(`SELECT value FROM app_settings WHERE key = 'deal_amazon'`);
  return rows[0]?.value !== "off";
}

export async function setDealAmazon(on) {
  await ensureDealTables();
  await query(
    `INSERT INTO app_settings (key, value) VALUES ('deal_amazon', $1)
     ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = now()`,
    [on ? "on" : "off"]
  );
}

// The deal voucher value a member has not yet redeemed (0 if none): shown to
// them as "your voucher is ready". No points or platform fee are involved.
export async function getReadyDealVoucher(userId) {
  const { rows } = await query(
    `SELECT
       COALESCE((SELECT SUM(points) FROM points_ledger WHERE user_id = $1 AND status = 'confirmed' AND source = 'deal'), 0) AS deal,
       COALESCE((SELECT SUM(points) FROM points_ledger WHERE user_id = $1 AND status = 'confirmed'), 0) AS confirmed,
       (SELECT COUNT(*) FROM user_checkpoints WHERE user_id = $1 AND kind = 'platform_fee' AND status = 'paid') AS blocks,
       COALESCE((SELECT SUM(points) FROM redemptions WHERE user_id = $1 AND status <> 'rejected'), 0) AS held`,
    [userId]
  );
  const r = rows[0];
  const deal = Number(r.deal);
  const redeemable = Math.min(Number(r.confirmed), Number(r.blocks) * LOYALTY.POINTS_BLOCK_SIZE + deal) - Number(r.held);
  return Math.max(0, Math.floor(Math.min(deal, redeemable)));
}

// --- Member side -------------------------------------------------------------
// A claimable "click" is one of ours: a partner link (network_clicks) or, only
// while the Amazon switch is on and links carry our Associates tag, an Amazon
// link (alt_clicks, referred to as "alt:<id>").
const amazonLinksTagged = () => Boolean(process.env.AMAZON_ASSOCIATES_TAG);

async function clickRows(userId) {
  const amazon = await getDealAmazon();
  const partner = await query(
    `SELECT c.click_id AS "clickId", c.created_at AS "clickedAt", l.product, l.brand, c.network,
            to_char((c.created_at AT TIME ZONE 'Asia/Kolkata')::date, 'YYYY-MM-DD') AS day
     FROM network_clicks c JOIN listings l ON l.id = c.listing_id
     WHERE c.identity = $1 AND ($3::boolean OR c.network NOT ILIKE '%amazon%')
       AND (c.created_at AT TIME ZONE 'Asia/Kolkata')::date >= $2::date
     ORDER BY c.created_at DESC LIMIT 200`,
    [userId, DEAL.START_DATE, amazon]
  );
  if (!amazon || !amazonLinksTagged()) return partner.rows;
  const alt = await query(
    `SELECT 'alt:' || id AS "clickId", created_at AS "clickedAt", product, brand, 'Amazon' AS network,
            to_char((created_at AT TIME ZONE 'Asia/Kolkata')::date, 'YYYY-MM-DD') AS day
     FROM alt_clicks
     WHERE identity = $1 AND (created_at AT TIME ZONE 'Asia/Kolkata')::date >= $2::date
     ORDER BY created_at DESC LIMIT 200`,
    [userId, DEAL.START_DATE]
  );
  return [...partner.rows, ...alt.rows].sort((x, y) => new Date(y.clickedAt) - new Date(x.clickedAt));
}

// The products this member opened through our links, newest first, once each.
export async function getEligibleClicks(userId) {
  await ensureDealTables();
  const seen = new Set();
  return (await clickRows(userId))
    .filter((c) => { const key = `${c.network}|${c.product}`; if (seen.has(key)) return false; seen.add(key); return true; })
    .slice(0, 30);
}

export async function getClaimsForUser(userId) {
  await ensureDealTables();
  const { rows } = await query(
    `SELECT d.id, d.order_id AS "orderId", d.order_amount AS "orderAmount", to_char(d.order_date, 'YYYY-MM-DD') AS "orderDate",
            d.status, d.voucher_inr AS "voucherInr", d.admin_note AS "adminNote", d.created_at AS "createdAt",
            COALESCE(l.product, a.product) AS product, COALESCE(l.brand, a.brand) AS brand,
            EXISTS (SELECT 1 FROM deal_proofs p WHERE p.claim_id = d.id AND p.kind = 'order') AS "hasOrder",
            EXISTS (SELECT 1 FROM deal_proofs p WHERE p.claim_id = d.id AND p.kind = 'delivered') AS "hasDelivered"
     FROM deal_claims d
     LEFT JOIN network_clicks c ON c.click_id = d.click_id
     LEFT JOIN listings l ON l.id = c.listing_id
     LEFT JOIN alt_clicks a ON d.click_id = 'alt:' || a.id
     WHERE d.user_id = $1 ORDER BY d.created_at DESC LIMIT 50`,
    [userId]
  );
  return rows.map((r) => ({ ...r, orderAmount: Number(r.orderAmount) }));
}

const todayIst = () => new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);

export async function createClaim(userId, { clickId, orderId, amount, orderDate }) {
  await ensureDealTables();
  const id = String(orderId || "").trim();
  const value = Number(amount);
  const date = String(orderDate || "");
  if (!/^[A-Za-z0-9][A-Za-z0-9 _\-#/]{3,59}$/.test(id)) return { ok: false, reason: "Enter the order ID exactly as the store shows it." };
  if (!Number.isFinite(value) || value < DEAL.MIN_ORDER_INR || value > 10_000_000) return { ok: false, reason: `The order must be ₹${DEAL.MIN_ORDER_INR} or more.` };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date > todayIst() || date < DEAL.START_DATE) return { ok: false, reason: `Enter the order date, on or after ${DEAL.START_DATE} and not in the future.` };

  const click = (await clickRows(userId)).find((c) => c.clickId === String(clickId || ""));
  if (!click) return { ok: false, reason: "Pick the product you opened through our partner link." };
  if (date < click.day) return { ok: false, reason: "The order date is before you opened that link from our site, so it does not qualify." };

  const open = await query(`SELECT COUNT(*)::int AS n FROM deal_claims WHERE user_id = $1 AND status IN ('draft', 'submitted')`, [userId]);
  if (open.rows[0].n >= 5) return { ok: false, reason: "You have 5 claims in progress. Finish those first." };

  try {
    const { rows } = await query(
      `INSERT INTO deal_claims (user_id, click_id, order_id, order_amount, order_date) VALUES ($1, $2, $3, $4, $5::date) RETURNING id`,
      [userId, clickId, id, value, date]
    );
    return { ok: true, id: rows[0].id };
  } catch (err) {
    if (/deal_claims_order|unique/i.test(err.message)) return { ok: false, reason: "That order ID has already been claimed." };
    throw err;
  }
}

// The type is read from the file's own first bytes, never from what the sender says.
export function sniffImage(buf) {
  if (buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  return null;
}

// Adds or replaces one screenshot while the claim is still a draft. When both
// are present the claim goes to the admin.
export async function addProof(userId, claimId, kind, base64) {
  await ensureDealTables();
  if (kind !== "order" && kind !== "delivered") return { ok: false, reason: "Unknown screenshot type." };
  const buf = Buffer.from(String(base64 || ""), "base64");
  if (!buf.length || buf.length > DEAL.MAX_PROOF_BYTES) return { ok: false, reason: "The image is too large. Please upload a screenshot under 1.5 MB." };
  const mime = sniffImage(buf);
  if (!mime) return { ok: false, reason: "Please upload a screenshot image (JPG, PNG or WebP)." };

  const own = await query(`SELECT 1 FROM deal_claims WHERE id = $1 AND user_id = $2 AND status = 'draft'`, [claimId, userId]);
  if (!own.rows.length) return { ok: false, reason: "This claim can no longer be changed." };

  await query(
    `INSERT INTO deal_proofs (claim_id, kind, mime, sha256, data_encrypted) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (claim_id, kind) DO UPDATE SET mime = $3, sha256 = $4, data_encrypted = $5, uploaded_at = now()`,
    [claimId, kind, mime, createHash("sha256").update(buf).digest("hex"), encryptPII(buf.toString("base64"))]
  );
  const { rows } = await query(
    `UPDATE deal_claims SET status = 'submitted', submitted_at = now()
     WHERE id = $1 AND status = 'draft'
       AND (SELECT COUNT(*) FROM deal_proofs p WHERE p.claim_id = $1) = 2
     RETURNING id`,
    [claimId]
  );
  return { ok: true, submitted: rows.length > 0 };
}

// --- Admin side --------------------------------------------------------------
export async function getClaimsForAdmin() {
  await ensureDealTables();
  await purgeOldProofs();
  const { rows } = await query(
    `SELECT d.id, d.user_id AS "userId", d.order_id AS "orderId", d.order_amount AS "orderAmount",
            to_char(d.order_date, 'YYYY-MM-DD') AS "orderDate", d.status, d.voucher_inr AS "voucherInr",
            d.admin_note AS "adminNote", d.created_at AS "createdAt", d.submitted_at AS "submittedAt", d.decided_at AS "decidedAt",
            d.click_id AS "clickId", COALESCE(c.created_at, a.created_at) AS "clickedAt",
            COALESCE(c.network, CASE WHEN a.id IS NOT NULL THEN 'Amazon link' END) AS network, c.conversion_status AS "networkStatus",
            COALESCE(l.product, a.product) AS product, COALESCE(l.brand, a.brand) AS brand, ui.phone_encrypted,
            EXISTS (SELECT 1 FROM deal_proofs p WHERE p.claim_id = d.id AND p.kind = 'order') AS "hasOrder",
            EXISTS (SELECT 1 FROM deal_proofs p WHERE p.claim_id = d.id AND p.kind = 'delivered') AS "hasDelivered",
            EXISTS (SELECT 1 FROM deal_proofs p JOIN deal_proofs q ON q.sha256 = p.sha256 AND q.claim_id <> p.claim_id
                    WHERE p.claim_id = d.id) AS "reusedImage"
     FROM deal_claims d
     LEFT JOIN network_clicks c ON c.click_id = d.click_id
     LEFT JOIN listings l ON l.id = c.listing_id
     LEFT JOIN alt_clicks a ON d.click_id = 'alt:' || a.id
     LEFT JOIN user_identities ui ON ui.clerk_user_id = d.user_id
     ORDER BY (d.status = 'submitted') DESC, d.created_at DESC LIMIT 200`
  );
  return rows.map(({ phone_encrypted, ...r }) => {
    let mobile = null;
    try { mobile = phone_encrypted ? decryptPII(phone_encrypted) : null; } catch { /* unreadable */ }
    return { ...r, orderAmount: Number(r.orderAmount), mobile };
  });
}

export async function getProofImage(claimId, kind) {
  await ensureDealTables();
  const { rows } = await query(`SELECT mime, data_encrypted FROM deal_proofs WHERE claim_id = $1 AND kind = $2`, [claimId, kind]);
  if (!rows.length) return null;
  return { mime: rows[0].mime, bytes: Buffer.from(decryptPII(rows[0].data_encrypted), "base64") };
}

// Approval and the voucher value are written in ONE statement, so a double
// click can never award twice. source='deal' is what exempts it from the fee.
export async function approveClaim(claimId, voucherInr, adminUserId) {
  await ensureDealTables();
  if (!DEAL.VOUCHER_OPTIONS.includes(voucherInr)) return { ok: false, reason: "Choose the voucher value." };
  const { rows } = await query(
    `WITH d AS (
       UPDATE deal_claims SET status = 'approved', voucher_inr = $2, decided_at = now(), decided_by = $3
       WHERE id = $1 AND status = 'submitted' RETURNING id, user_id
     )
     INSERT INTO points_ledger (user_id, points, status, source, note)
     SELECT user_id, $2, 'confirmed', 'deal', 'deal:' || id FROM d
     RETURNING id`,
    [claimId, voucherInr, adminUserId]
  );
  return rows.length ? { ok: true } : { ok: false, reason: "This claim is not waiting for approval." };
}

export async function rejectClaim(claimId, note, adminUserId) {
  await ensureDealTables();
  const reason = String(note || "").trim().slice(0, 300);
  if (!reason) return { ok: false, reason: "Give a reason; the member will see it." };
  const { rowCount } = await query(
    `UPDATE deal_claims SET status = 'rejected', admin_note = $2, decided_at = now(), decided_by = $3
     WHERE id = $1 AND status IN ('submitted', 'draft')`,
    [claimId, reason, adminUserId]
  );
  return rowCount ? { ok: true } : { ok: false, reason: "This claim has already been decided." };
}

export async function deleteProofs(claimId) {
  await ensureDealTables();
  await query(`DELETE FROM deal_proofs WHERE claim_id = $1`, [claimId]);
}

export async function purgeOldProofs() {
  await ensureDealTables();
  await query(
    `DELETE FROM deal_proofs WHERE claim_id IN (
       SELECT id FROM deal_claims
       WHERE (status IN ('approved', 'rejected') AND decided_at < now() - make_interval(days => $1::int))
          OR (status = 'draft' AND created_at < now() - make_interval(days => $1::int)))`,
    [DEAL.PROOF_RETENTION_DAYS]
  );
}
