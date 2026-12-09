#!/usr/bin/env node
// scripts/remove-network-listings.mjs
//
// Stops recommending a network's listings and deletes them from the database.
// Written for Awin (2026-12-09) but works for any `network` value.
//
// DRY RUN by default — it only prints what it would do. Add --execute to act.
//
//   $env:DATABASE_URL = "<your Supabase pooled connection string>"
//   node scripts/remove-network-listings.mjs --network=Awin             (preview)
//   node scripts/remove-network-listings.mjs --network=Awin --execute   (do it)
//
// Order of work (each step is safe to repeat):
//   1. status -> 'rejected'      recommendations stop immediately
//   2. clear references         network_clicks / microsites keep their rows but
//                               lose the link to the listing (those two tables
//                               would otherwise block the delete)
//   3. DELETE in batches        shopping-list items for these products go with
//                               them (ON DELETE CASCADE); events keep their rows
// Deleted rows leave free space inside the database but the disk size shown in
// Supabase does not shrink by itself — see the note printed at the end.
import pg from "pg";

const arg = (n, f) => { const h = process.argv.find((a) => a.startsWith(`--${n}=`)); return h ? h.split("=").slice(1).join("=") : f; };
const network = arg("network", "");
const execute = process.argv.includes("--execute");
if (!network) { console.error("Pass --network=<name>, e.g. --network=Awin"); process.exit(1); }
if (!process.env.DATABASE_URL) { console.error("Set DATABASE_URL first."); process.exit(1); }

const cs = process.env.DATABASE_URL;
const isLocal = cs.includes("localhost") || cs.includes("127.0.0.1");
const ssl = isLocal ? false
  : process.env.DATABASE_CA_CERT ? { ca: process.env.DATABASE_CA_CERT, rejectUnauthorized: true }
  : { rejectUnauthorized: process.env.DATABASE_SSL_INSECURE !== "1" };
const pool = new pg.Pool({ connectionString: cs, ssl, max: 1, connectionTimeoutMillis: 20000 });
pool.on("error", (e) => console.error("pool error (non-fatal):", e.message));

async function retry(label, fn) {
  for (let i = 1; i <= 5; i++) {
    try { return await fn(); } catch (e) {
      console.error(`  ${label} failed (${i}/5): ${e.message}`);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
  throw new Error(`${label} kept failing — run the same command again to continue`);
}

const count = async (sql) => (await pool.query(sql, [network])).rows[0].n;
const total = await count(`SELECT COUNT(*)::int n FROM listings WHERE network = $1`);
const byStatus = (await pool.query(`SELECT status, COUNT(*)::int n FROM listings WHERE network = $1 GROUP BY status`, [network])).rows;
const clicks = await count(`SELECT COUNT(*)::int n FROM network_clicks WHERE listing_id IN (SELECT id FROM listings WHERE network = $1)`);
const sites = await count(`SELECT COUNT(*)::int n FROM microsites WHERE listing_id IN (SELECT id FROM listings WHERE network = $1)`);
const lists = await count(`SELECT COUNT(*)::int n FROM shopping_list_items WHERE listing_id IN (SELECT id FROM listings WHERE network = $1)`).catch(() => 0);
console.log(`${network}: ${total.toLocaleString()} listings`, byStatus.map((r) => `${r.status}=${r.n}`).join(" "));
console.log(`  referenced by: ${clicks} click records, ${sites} answer pages, ${lists} shopping-list items`);
if (!execute) { console.log("\nDry run only. Add --execute to reject, unlink and delete."); await pool.end(); process.exit(0); }

await retry("reject", () => pool.query(`UPDATE listings SET status = 'rejected' WHERE network = $1 AND status <> 'rejected'`, [network]));
console.log("1/3 recommendations stopped (all set to rejected)");

await retry("unlink clicks", () => pool.query(`UPDATE network_clicks SET listing_id = NULL WHERE listing_id IN (SELECT id FROM listings WHERE network = $1)`, [network]));
await retry("unlink pages", () => pool.query(`UPDATE microsites SET listing_id = NULL WHERE listing_id IN (SELECT id FROM listings WHERE network = $1)`, [network]));
console.log("2/3 references cleared");

let deleted = 0;
while (true) {
  const r = await retry("delete", () => pool.query(`DELETE FROM listings WHERE id IN (SELECT id FROM listings WHERE network = $1 LIMIT 2000)`, [network]));
  deleted += r.rowCount;
  console.log(`  deleted ${deleted.toLocaleString()}`);
  if (r.rowCount < 2000) break;
}
console.log(`3/3 done: ${deleted.toLocaleString()} ${network} listings deleted.`);
console.log("Note: Supabase shows disk SIZE, which only goes down after a full vacuum/resize — see the chat for details.");
await pool.end();
