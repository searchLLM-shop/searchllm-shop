#!/usr/bin/env node
// scripts/set-campaign-status.mjs
//
// Moves every listing of one or more vCommission campaigns from one status to
// another, in small id-range chunks so no single statement runs long.
// Written to take the paused Shopsy (11008) and Myntra (10882) rows out of the
// live ('approved') set — millions of paused rows sitting in front of the
// Tata CLiQ rows made every search scan past them first (2026-12-09).
//
//   $env:DATABASE_URL = "<your Supabase pooled connection string>"
//   node scripts/set-campaign-status.mjs --campaigns=11008,10882                (plan only)
//   node scripts/set-campaign-status.mjs --campaigns=11008,10882 --execute      (do it)
//
// To bring a campaign back later:
//   node scripts/set-campaign-status.mjs --campaigns=10882 --from=rejected --to=approved --execute
//
// Defaults: --from=approved --to=rejected. Only rows currently in --from are
// touched, so it is safe to stop and run again; it carries on where it was.
// Rows are NOT deleted, so database size does not go down (and the updates
// leave dead row versions that the database cleans up on its own afterwards).
import pg from "pg";

const arg = (n, f) => { const h = process.argv.find((a) => a.startsWith(`--${n}=`)); return h ? h.split("=").slice(1).join("=") : f; };
const campaigns = String(arg("campaigns", "")).split(",").map((s) => s.trim()).filter((s) => /^\d+$/.test(s));
const from = arg("from", "approved");
const to = arg("to", "rejected");
const execute = process.argv.includes("--execute");
const CHUNK = Math.min(Math.max(Number(arg("chunk", 10000)) || 10000, 1000), 50000);
const ok = ["approved", "rejected", "pending"];
if (!campaigns.length) { console.error("Pass --campaigns=11008,10882"); process.exit(1); }
if (!ok.includes(from) || !ok.includes(to) || from === to) { console.error("--from/--to must be different values of approved|rejected|pending"); process.exit(1); }
if (!process.env.DATABASE_URL) { console.error("Set DATABASE_URL first."); process.exit(1); }

const cs = process.env.DATABASE_URL;
const isLocal = cs.includes("localhost") || cs.includes("127.0.0.1");
const ssl = isLocal ? false
  : process.env.DATABASE_CA_CERT ? { ca: process.env.DATABASE_CA_CERT, rejectUnauthorized: true }
  : { rejectUnauthorized: process.env.DATABASE_SSL_INSECURE !== "1" };
const pool = new pg.Pool({ connectionString: cs, ssl, max: 1, connectionTimeoutMillis: 20000 });
pool.on("error", (e) => console.error("pool error (non-fatal):", e.message));

// campaign_id sits inside network_link followed by "&" (or the end of the string).
const patterns = campaigns.flatMap((id) => [`%campaign_id=${id}&%`, `%campaign_id=${id}`]);
const maxId = (await pool.query("SELECT MAX(id)::int AS m FROM listings")).rows[0].m;
console.log(`Campaigns ${campaigns.join(", ")}: ${from} -> ${to}, scanning ids 1..${maxId.toLocaleString()} in chunks of ${CHUNK.toLocaleString()}.`);
if (!execute) { console.log("Plan only. Add --execute to run it."); await pool.end(); process.exit(0); }

const started = Date.now();
let changed = 0;
for (let lo = 1; lo <= maxId; lo += CHUNK) {
  const hi = lo + CHUNK - 1;
  for (let attempt = 1; ; attempt++) {
    try {
      const r = await pool.query(
        `UPDATE listings SET status = $1
         WHERE id BETWEEN $2 AND $3 AND status = $4 AND network = 'vCommission'
           AND network_link LIKE ANY($5::text[])`,
        [to, lo, hi, from, patterns]
      );
      changed += r.rowCount;
      break;
    } catch (e) {
      console.error(`  ids ${lo}-${hi} failed (${attempt}/5): ${e.message}`);
      if (attempt >= 5) { console.error(`Stopped at id ${lo}. Run the same command again to continue.`); await pool.end(); process.exit(1); }
      await new Promise((res) => setTimeout(res, 3000));
    }
  }
  if (((lo - 1) / CHUNK) % 20 === 0) console.log(`  up to id ${hi.toLocaleString()} — ${changed.toLocaleString()} changed (${Math.round((Date.now() - started) / 1000)}s)`);
}
console.log(`\nFinished: ${changed.toLocaleString()} listings moved from ${from} to ${to}.`);
await pool.end();
