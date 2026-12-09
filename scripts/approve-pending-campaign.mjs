#!/usr/bin/env node
// scripts/approve-pending-campaign.mjs
//
// Approves every PENDING listing that belongs to one vCommission campaign,
// straight from your machine to the database, in small batches. Use it when
// the admin Review queue cannot load or finish a bulk approval (1.1M rows).
//
// Only rows that are still 'pending' are touched, so it is safe to stop and
// run it again — it carries on from wherever it got to.
//
//   $env:DATABASE_URL = "<your Supabase pooled connection string>"
//   node scripts/approve-pending-campaign.mjs --campaign=10240
//
// Optional: --status=rejected (default approved), --batch=10000,
// DATABASE_SSL_INSECURE=1 / DATABASE_CA_CERT like the importer.
import pg from "pg";

const arg = (name, fallback) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.split("=")[1] : fallback;
};
const campaign = String(arg("campaign", "")).replace(/[^0-9]/g, "");
const status = arg("status", "approved");
const batch = Math.min(Math.max(Number(arg("batch", 10000)) || 10000, 500), 50000);

if (!campaign) { console.error("Pass --campaign=<id>, e.g. --campaign=10240"); process.exit(1); }
if (!["approved", "rejected"].includes(status)) { console.error("--status must be approved or rejected"); process.exit(1); }
if (!process.env.DATABASE_URL) { console.error("Set DATABASE_URL first (production Supabase connection string)."); process.exit(1); }

const cs = process.env.DATABASE_URL;
const isLocal = cs.includes("localhost") || cs.includes("127.0.0.1");
const ssl = isLocal ? false
  : process.env.DATABASE_CA_CERT ? { ca: process.env.DATABASE_CA_CERT, rejectUnauthorized: true }
  : { rejectUnauthorized: process.env.DATABASE_SSL_INSECURE !== "1" };
const pool = new pg.Pool({ connectionString: cs, ssl, max: 1, connectionTimeoutMillis: 20000 });
pool.on("error", (e) => console.error("pool error (non-fatal):", e.message));

// external_id is "<campaign>-<product id>" for every row the importer wrote.
const prefix = `${campaign}-%`;
console.log(`Setting pending vCommission campaign ${campaign} listings to '${status}' in batches of ${batch}…`);

const started = Date.now();
let total = 0, failures = 0;
while (true) {
  try {
    const r = await pool.query(
      `UPDATE listings SET status = $1
       WHERE id IN (
         SELECT id FROM listings
         WHERE status = 'pending' AND network = 'vCommission' AND external_id LIKE $2
         LIMIT $3
       )`,
      [status, prefix, batch]
    );
    failures = 0;
    total += r.rowCount;
    const secs = Math.round((Date.now() - started) / 1000);
    console.log(`  ${total.toLocaleString()} done (${secs}s)`);
    if (r.rowCount < batch) break;
  } catch (e) {
    failures++;
    console.error(`  batch failed (${failures}/5): ${e.message}`);
    if (failures >= 5) { console.error("Giving up — run the same command again to continue."); break; }
    await new Promise((res) => setTimeout(res, 3000));
  }
}
console.log(`\nFinished: ${total.toLocaleString()} listings set to '${status}'.`);
await pool.end();
