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

// listings has no plain index on "network", so a bare WHERE network = ... scans
// all ~5M rows and hits Supabase's statement timeout. The unique index on
// (network, external_id) WHERE external_id IS NOT NULL does cover it, but only
// when the query repeats that condition. So: find the ids ONCE through that
// index, then work from the id list everywhere else.
const { rows: idRows } = await retry("find listings", () =>
  pool.query(`SELECT id, status FROM listings WHERE network = $1 AND external_id IS NOT NULL`, [network]));
const ids = idRows.map((r) => r.id);
const byStatus = {};
for (const r of idRows) byStatus[r.status] = (byStatus[r.status] || 0) + 1;
console.log(`${network}: ${ids.length.toLocaleString()} listings`, Object.entries(byStatus).map(([k, v]) => `${k}=${v}`).join(" "));
if (!ids.length) { console.log("Nothing to remove."); await pool.end(); process.exit(0); }

const countRef = async (table) =>
  (await pool.query(`SELECT COUNT(*)::int n FROM ${table} WHERE listing_id = ANY($1::int[])`, [ids])).rows[0].n;
const clicks = await retry("count clicks", () => countRef("network_clicks"));
const sites = await retry("count pages", () => countRef("microsites"));
const lists = await countRef("shopping_list_items").catch(() => 0);
console.log(`  referenced by: ${clicks} click records, ${sites} answer pages, ${lists} shopping-list items`);
if (!execute) { console.log("Dry run only. Add --execute to reject, unlink and delete."); await pool.end(); process.exit(0); }

const CHUNK = 2000;
for (let i = 0; i < ids.length; i += CHUNK) {
  const part = ids.slice(i, i + CHUNK);
  await retry("reject", () => pool.query(`UPDATE listings SET status = 'rejected' WHERE id = ANY($1::int[]) AND status <> 'rejected'`, [part]));
}
console.log("1/3 recommendations stopped (all set to rejected)");

await retry("unlink clicks", () => pool.query(`UPDATE network_clicks SET listing_id = NULL WHERE listing_id = ANY($1::int[])`, [ids]));
await retry("unlink pages", () => pool.query(`UPDATE microsites SET listing_id = NULL WHERE listing_id = ANY($1::int[])`, [ids]));
console.log("2/3 references cleared");

let deleted = 0;
for (let i = 0; i < ids.length; i += CHUNK) {
  const part = ids.slice(i, i + CHUNK);
  const r = await retry("delete", () => pool.query(`DELETE FROM listings WHERE id = ANY($1::int[])`, [part]));
  deleted += r.rowCount;
  console.log(`  deleted ${deleted.toLocaleString()}`);
}
console.log(`3/3 done: ${deleted.toLocaleString()} ${network} listings deleted.`);
console.log("Note: Supabase shows disk SIZE, which only goes down after a full vacuum/resize — see the chat for details.");
await pool.end();
