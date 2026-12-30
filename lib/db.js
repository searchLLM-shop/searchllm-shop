// lib/db.js
//
// Minimal Postgres client. Works with Vercel Postgres, Supabase, Neon, or
// any standard Postgres connection string in DATABASE_URL.
//
// Run the schema below once against your database before first deploy
// (psql $DATABASE_URL -f schema.sql, or paste into your provider's SQL console).

import { Pool } from "pg";
import crypto from "crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { ENABLE_GERMAN, LOYALTY, REFERRALS, PAUSED_VCOMMISSION_CAMPAIGNS } from "@/lib/constants";
import { contentHash, evaluateGate } from "@/lib/publicationGate";
import { encryptPII, decryptPII } from "@/lib/piiCrypto";
import { MINOR_SQL_REGEX } from "@/lib/contentFilter";
import { stateName } from "@/lib/indiaStates";

// While ENABLE_GERMAN is off, listings serving ONLY German-speaking markets
// are invisible everywhere: excluded from the matcher (never recommended),
// the review queue (never shown), bulk actions (never approved unseen), and
// the keyword-enrichment backlog (never enriched in the wrong language).
// Their rows and state are untouched, so re-enabling the flag restores them
// exactly as they were. Regions are uppercased at sync time, so the array
// containment check is safe. Appended to WHERE clauses on `listings`.
const GERMAN_ONLY_FILTER = ENABLE_GERMAN
  ? ""
  : ` AND NOT (regions IS NOT NULL AND cardinality(regions) > 0
              AND regions <@ ARRAY['DE','AT','CH','LI'])`;

// Listings from a paused vCommission campaign (Shopsy — see
// PAUSED_VCOMMISSION_CAMPAIGNS in lib/constants.js) are invisible to matching,
// the outbound redirect, answer pages and shopping lists. Written against the
// campaign_id inside network_link (always followed by "&" or the end of the
// string). Appended to WHERE clauses on `listings`; empty when nothing is paused.
const PAUSED_CAMPAIGN_FILTER = PAUSED_VCOMMISSION_CAMPAIGNS.map(
  (id) => ` AND network_link NOT LIKE '%campaign_id=${id}&%' AND network_link NOT LIKE '%campaign_id=${id}'`
).join("");
// Same, for a query that aliases the table (alias must be passed with a dot).
const pausedCampaignFilterFor = (alias) =>
  PAUSED_CAMPAIGN_FILTER.replace(/network_link/g, `${alias}.network_link`);

let pool;
let reportPool;
// Builds a pool with the shared connection/TLS settings. `overrides` adjusts
// size and timeouts for the one caller (admin reports) that needs different
// ones — see getReportPool.
function makePool(overrides = {}) {
  {
    const connectionString = process.env.DATABASE_URL || "";
    const isLocal = connectionString.includes("localhost") || connectionString.includes("127.0.0.1");
    // SECURITY (2026-08-25 review, corrected same day after this broke
    // production): rejectUnauthorized:false disables TLS certificate
    // verification entirely — the connection is still encrypted, but the
    // app accepts ANY certificate, including one presented by a
    // man-in-the-middle. Turning it on unconditionally broke real
    // production traffic: Supabase's connection pooler presents a
    // certificate that does NOT chain to a CA in Node's default trust
    // store (confirmed live — "self-signed certificate in certificate
    // chain"), unlike a direct-to-RDS connection. The correct fix isn't
    // "verify" vs "don't" — it's supplying the SPECIFIC root certificate
    // Supabase signs with (Dashboard → Project Settings → Database →
    // Connection Info → "Server root certificate"), via DATABASE_CA_CERT,
    // so verification actually has something correct to check against.
    // DATABASE_SSL_INSECURE=1 stays as the fallback for a provider that
    // never gives you a CA cert to pin at all — but pinning the real one
    // is what closes the original gap; the insecure flag on its own does
    // not, it only avoids crashing.
    const sslInsecure = process.env.DATABASE_SSL_INSECURE === "1";
    const caCert = process.env.DATABASE_CA_CERT;
    let ssl;
    if (isLocal) {
      ssl = false;
    } else if (caCert) {
      // Pin the actual issuer — real verification, not a guess about
      // whether Node's built-in CA bundle happens to include it.
      ssl = { ca: caCert, rejectUnauthorized: true };
    } else {
      ssl = { rejectUnauthorized: !sslInsecure };
    }
    const p = new Pool({
      connectionString,
      ssl,
      // Serverless-friendly settings: keep the pool tiny (each function
      // instance handles one request at a time) and don't let idle
      // connections linger between invocations, which was causing
      // intermittent connection failures under the sync's load.
      max: 1,
      idleTimeoutMillis: 10000,
      connectionTimeoutMillis: 15000,
      allowExitOnIdle: true,
      ...overrides,
    });
    // A pool-level error listener prevents an unhandled 'error' event on
    // an idle client from crashing the whole function (FUNCTION_INVOCATION_FAILED).
    p.on("error", (err) => {
      console.error("Postgres pool error (non-fatal):", err.message);
    });
    return p;
  }
}

function getPool() {
  if (!pool) pool = makePool();
  return pool;
}

// Admin reports run ~16 aggregate queries at once, several of them full
// scans of `listings` (millions of rows since the Myntra import). Through the
// one-connection pool they queued behind each other, and whichever waited
// past connectionTimeoutMillis (15s) failed with "timeout exceeded when
// trying to connect" — a queueing error, not a connection problem. Reports
// therefore get their own small pool with a long connect timeout and a
// per-statement ceiling, used only inside reportContext (see query()).
function getReportPool() {
  if (!reportPool) reportPool = makePool({ max: 4, connectionTimeoutMillis: 90000, statement_timeout: 50000 });
  return reportPool;
}
const reportContext = new AsyncLocalStorage();

export async function query(text, params) {
  const client = reportContext.getStore() ? getReportPool() : getPool();
  return client.query(text, params);
}

export async function getApprovedListings() {
  const { rows } = await query(
    `SELECT id, brand, product, price, category, keywords, network, network_link AS "networkLink", pitch, regions
     FROM listings WHERE status = 'approved'`
  );
  return rows;
}

// Paginated. This previously returned EVERY pending listing — fine at a few
// dozen, fatal once a marketplace feed pushes the queue into the thousands:
// the query, the payload and the rendering all grow without limit, and the
// admin page simply never loads. Bulk actions still apply to the whole queue
// server-side; only the display is paged.
export async function getPendingListings({ limit = 50, offset = 0 } = {}) {
  const { rows } = await query(
    `SELECT id, brand, product, price, category, keywords, network,
            network_link AS "networkLink", pitch, source, created_at AS "createdAt",
            image_url AS "imageUrl", rating, rating_count AS "ratingCount"
     FROM listings WHERE status = 'pending'${GERMAN_ONLY_FILTER}
     ORDER BY id ASC
     LIMIT $1 OFFSET $2`,
    [limit, offset]
  );
  return rows;
}

// Total awaiting review, and a per-network breakdown so it's clear what the
// bulk action would actually affect.
//
// With a million-plus pending rows (2026-12-09, the Tata CLiQ import) this
// count is a multi-second scan, and when it ran past the function limit the
// whole review queue came back as an empty response ("Unexpected end of JSON
// input"). It now runs under its own statement timeout and, if it cannot
// finish, returns total: null ("unknown") instead of taking the page down —
// the bulk buttons still work, they just cannot name the number.
export async function countPendingListings() {
  const client = await getPool().connect();
  let rows;
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL statement_timeout = 25000");
    ({ rows } = await client.query(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE network = 'Awin')::int AS awin,
              COUNT(*) FILTER (WHERE network = 'Impact')::int AS impact,
              COUNT(*) FILTER (WHERE network = 'vCommission')::int AS vcommission
       FROM listings WHERE status = 'pending'${GERMAN_ONLY_FILTER}`
    ));
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("countPendingListings failed:", e.message);
    return { total: null, awin: null, impact: null, vcommission: null, pausedGerman: 0, countFailed: true };
  } finally {
    client.release();
  }
  // German-only pendings are deliberately invisible to the queue and to
  // bulk actions while the market is paused — but an inventory count that
  // says "446 pending" next to an empty queue looks like a bug. Count them
  // separately so the UI can SAY where they are instead of hiding them.
  let pausedGerman = 0;
  if (!ENABLE_GERMAN) {
    const paused = await query(
      `SELECT COUNT(*)::int AS n FROM listings
       WHERE status = 'pending'
         AND regions IS NOT NULL AND cardinality(regions) > 0
         AND regions <@ ARRAY['DE','AT','CH','LI']`
    );
    pausedGerman = paused.rows[0].n;
  }
  return { ...rows[0], pausedGerman };
}

export async function insertListing(listing) {
  const { rows } = await query(
    `INSERT INTO listings (brand, product, price, category, keywords, network, network_link, pitch, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending')
     RETURNING id`,
    [
      listing.brand,
      listing.product,
      listing.price,
      listing.category,
      listing.keywords,
      listing.network,
      listing.networkLink,
      listing.pitch,
    ]
  );
  return rows[0].id;
}

export async function setListingStatus(id, status) {
  if (!["approved", "rejected", "pending"].includes(status)) {
    throw new Error("Invalid status");
  }
  await query(`UPDATE listings SET status = $1 WHERE id = $2`, [status, id]);
}

// Bulk approve/reject every currently-pending listing, optionally scoped
// to one network. Only ever touches rows that are already pending — never
// re-opens an approved listing. German-only listings are skipped while
// paused: they're hidden from the queue, and a bulk action must never
// change the status of a row the reviewer can't see.
//
// Batched (2026-09-18): a bare single UPDATE with no row cap, run against
// the 3,486,370-row pending Myntra import, would be one enormous
// long-running transaction with a real risk of exceeding this route's
// function timeout — and this route had no maxDuration set at all before
// today, meaning whatever short platform default applied. Batching into
// LIMIT-bounded chunks keeps each individual UPDATE fast regardless of
// total volume. Returns { count, done } — done:false means the time
// budget ran out with pending rows still left; the caller (see
// app/api/admin/listings/route.js) can just call again, since this only
// ever touches rows still in 'pending' — safe to re-invoke any number of
// times, nothing here depends on being called exactly once.
// Defaults tightened 2026-09-18: a 504 hit at these settings on the real
// pending-Myntra run — 45s budget left too little margin under this
// route's 60s maxDuration when an individual batch ran slower than usual
// (real traffic + real DB load, not a fixed cost). Smaller batches and a
// shorter budget trade a few more round trips for a much wider safety
// margin against the hard cutoff.
export async function bulkSetPendingStatus(status, network, { batchSize = 5000, timeBudgetMs = 25000 } = {}) {
  if (!["approved", "rejected"].includes(status)) {
    throw new Error("Invalid bulk status");
  }
  const startedAt = Date.now();
  let total = 0;
  while (true) {
    const result = network
      ? await query(
          `UPDATE listings SET status = $1
           WHERE id IN (
             SELECT id FROM listings
             WHERE status = 'pending' AND network = $2${GERMAN_ONLY_FILTER}
             LIMIT $3
           )`,
          [status, network, batchSize]
        )
      : await query(
          `UPDATE listings SET status = $1
           WHERE id IN (
             SELECT id FROM listings
             WHERE status = 'pending'${GERMAN_ONLY_FILTER}
             LIMIT $2
           )`,
          [status, batchSize]
        );
    total += result.rowCount;
    if (result.rowCount < batchSize) return { count: total, done: true }; // nothing left to do
    if (Date.now() - startedAt > timeBudgetMs) return { count: total, done: false }; // out of time, more remain
  }
}

export async function insertMicrosite(microsite) {
  const { rows } = await query(
    `INSERT INTO microsites
       (title, summary, task_type, learnings, listing_id, query_hash,
        slug, topic, headline, body, who_for, who_skip, alternatives, country, status,
        search_performed, content_hash, clarifications, popularity_level)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
     RETURNING id`,
    [
      microsite.title,
      microsite.summary,
      microsite.taskType,
      JSON.stringify(microsite.learnings || []),
      microsite.listingId || null,
      microsite.queryHash || null,
      microsite.slug || null,
      microsite.topic || null,
      microsite.headline || null,
      microsite.body || null,
      microsite.whoFor || null,
      microsite.whoSkip || null,
      JSON.stringify(microsite.alternatives || []),
      microsite.country || null,
      // Drafts by default: an answer becomes a public page only after review,
      // the same standard applied to every listing on the platform.
      "draft",
      // Gate inputs recorded at write time — both are free to compute
      // here, so the publication gate costs zero extra database operations
      // per search. The full gate runs later, at publish time.
      microsite.searchPerformed === true,
      contentHash([microsite.headline, microsite.body, microsite.whoFor, microsite.whoSkip].filter(Boolean).join(' ')),
      // What lib/clarify.js asked and what the shopper answered, if anything
      // — see the clarifications column note in schema.sql.
      JSON.stringify(microsite.clarifications || []),
      // Cosmic-layer popularity gate input — see the popularity_level
      // column note in schema.sql and the popularity check in
      // lib/publicationGate.js.
      microsite.popularityLevel || null,
    ]
  );
  return rows[0]?.id ?? null;
}

// What happened when the long page text was attempted, shown in the admin
// Answer pages tab. Column created on first use.
let pageNoteReady = null;
function ensurePageNoteColumn() {
  if (!pageNoteReady) {
    pageNoteReady = query(`ALTER TABLE microsites ADD COLUMN IF NOT EXISTS page_note TEXT`).catch((err) => {
      pageNoteReady = null;
      throw err;
    });
  }
  return pageNoteReady;
}

export async function setMicrositePageNote(id, note) {
  await ensurePageNoteColumn();
  await query(`UPDATE microsites SET page_note = $2 WHERE id = $1`, [id, String(note || "").slice(0, 200)]);
}

// Replaces a draft's body with the longer public-page version (lib/answerPage.js).
// Drafts only: a page already published or rejected is never rewritten.
export async function setMicrositeBody(id, body) {
  const { rowCount } = await query(
    `UPDATE microsites SET body = $2, content_hash = $3 WHERE id = $1 AND status = 'draft'`,
    [id, body, contentHash(body)]
  );
  return rowCount > 0;
}

// --- Phase 3: real per-user daily quota ---
//
// identity is a Clerk user ID for signed-in users, or a stable guest ID
// (see lib/guestId.js) for anonymous users. day is always UTC, matching
// the "resets at 00:00 UTC" behavior promised in the product copy.

export async function getAndIncrementUsage(identity) {
  const { rows } = await query(
    `INSERT INTO usage_daily (identity, day, search_count)
     VALUES ($1, (now() AT TIME ZONE 'utc')::date, 1)
     ON CONFLICT (identity, day)
     DO UPDATE SET search_count = usage_daily.search_count + 1
     RETURNING search_count`,
    [identity]
  );
  return rows[0].search_count;
}

export async function getUsageToday(identity) {
  const { rows } = await query(
    `SELECT search_count FROM usage_daily
     WHERE identity = $1 AND day = (now() AT TIME ZONE 'utc')::date`,
    [identity]
  );
  return rows[0]?.search_count || 0;
}

// REMOVED (2026-08-25): getUserPlan/upsertUserPlan read and wrote
// user_plans, which backed the now-removed Plus subscription tier. Nothing
// calls upsertUserPlan any more (the checkout/webhook flow is a single
// flat platform-fee payment now — see payPlatformFeeBlock), so the table
// has been dead since that change; both lookups are removed with it.

// --- Phase: feed ingestion ---
//
// Upserts a normalized listing from a feed sync. New products write as
// 'pending' — exactly the same starting state as a manual brand
// submission, so feed-sourced listings go through the same human review
// gate, never bypassing it. Re-syncing an already-known product (same
// network + externalId) updates its price/details in place without
// resetting its review status — an already-approved listing stays
// approved when its price refreshes; it doesn't go back into the queue.

// Returns the set of external IDs already stored for a network, so the
// sync can SKIP products it already has and advance to new ones each run
// — otherwise every run re-reads the feed from the top and re-imports the
// same first N products, never reaching the rest of a large catalog.
export async function getExistingExternalIds(network) {
  const { rows } = await query(
    `SELECT external_id FROM listings WHERE network = $1 AND external_id IS NOT NULL`,
    [network]
  );
  return new Set(rows.map((r) => r.external_id));
}

export async function upsertFeedListing(network, listing) {
  const { rows } = await query(
    `INSERT INTO listings (brand, product, price, category, keywords, network, network_link, pitch, status, source, external_id, last_synced_at, regions)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', 'feed', $9, now(), $10)
     ON CONFLICT (network, external_id) WHERE external_id IS NOT NULL
     DO UPDATE SET
       brand = $1, product = $2, price = $3, category = $4,
       -- Preserve AI-enriched keywords, same as the bulk upsert above.
       keywords = CASE WHEN listings.keywords_enriched_at IS NOT NULL
                       THEN listings.keywords ELSE $5 END,
       network_link = $7, pitch = $8, last_synced_at = now(),
       regions = $10
     RETURNING id, (xmax = 0) AS inserted`,
    [
      listing.brand,
      listing.product,
      listing.price,
      listing.category,
      listing.keywords,
      network,
      listing.networkLink,
      listing.pitch,
      listing.externalId,
      listing.regions || null,
    ]
  );
  return { id: rows[0].id, isNew: rows[0].inserted };
}

// Batch upsert: writes many listings in ONE query instead of one round-trip
// per listing. 150 sequential inserts to a remote database was slow enough
// to risk the function being killed; this collapses it to a single insert.
// Returns { inserted, updated } counts.
export async function bulkUpsertFeedListings(network, listings) {
  if (!listings.length) return { inserted: 0, updated: 0 };

  // Postgres allows at most 65535 bind parameters per statement. At 15 columns
  // that's ~4300 rows, so split large batches rather than letting a big sync
  // fail on a limit that only appears at scale.
  const MAX_ROWS_PER_STATEMENT = 400;
  if (listings.length > MAX_ROWS_PER_STATEMENT) {
    let inserted = 0, updated = 0;
    for (let i = 0; i < listings.length; i += MAX_ROWS_PER_STATEMENT) {
      const part = await bulkUpsertFeedListings(network, listings.slice(i, i + MAX_ROWS_PER_STATEMENT));
      inserted += part.inserted;
      updated += part.updated;
    }
    return { inserted, updated };
  }

  const cols = 15;
  const valueRows = [];
  const params = [];
  listings.forEach((l, i) => {
    const b = i * cols;
    valueRows.push(
      `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6}, $${b + 7}, $${b + 8}, 'pending', 'feed', $${b + 9}, now(), $${b + 10}, $${b + 11}, $${b + 12}, $${b + 13}, $${b + 14}, $${b + 15})`
    );
    params.push(
      l.brand, l.product, l.price, l.category, l.keywords,
      network, l.networkLink, l.pitch, l.externalId, l.regions || null,
      l.imageUrl || null, l.merchantDomain || null, l.discount || null,
      l.rating ?? null, l.ratingCount ?? null
    );
  });

  const { rows } = await query(
    `INSERT INTO listings (brand, product, price, category, keywords, network, network_link, pitch, status, source, external_id, last_synced_at, regions, image_url, merchant_domain, discount, rating, rating_count)
     VALUES ${valueRows.join(", ")}
     ON CONFLICT (network, external_id) WHERE external_id IS NOT NULL
     DO UPDATE SET
       brand = EXCLUDED.brand, product = EXCLUDED.product, price = EXCLUDED.price,
       category = EXCLUDED.category,
       -- Keep AI-enriched keywords. Unconditionally taking EXCLUDED.keywords
       -- silently reverted enriched listings to mechanical title-words on
       -- the next hourly sync — undoing paid enrichment within the hour.
       keywords = CASE WHEN listings.keywords_enriched_at IS NOT NULL
                       THEN listings.keywords ELSE EXCLUDED.keywords END,
       network_link = EXCLUDED.network_link, pitch = EXCLUDED.pitch,
       last_synced_at = now(), regions = EXCLUDED.regions,
       image_url = EXCLUDED.image_url, merchant_domain = EXCLUDED.merchant_domain,
       discount = EXCLUDED.discount, rating = EXCLUDED.rating,
       rating_count = EXCLUDED.rating_count
     RETURNING (xmax = 0) AS inserted`,
    params
  );

  let inserted = 0;
  for (const r of rows) if (r.inserted) inserted += 1;
  return { inserted, updated: rows.length - inserted };
}

export async function logSyncRun({ network, status, productsSeen, newListings, updatedListings, errorMessage }) {
  await query(
    `INSERT INTO feed_sync_runs (network, status, products_seen, new_listings, updated_listings, error_message, finished_at)
     VALUES ($1, $2, $3, $4, $5, $6, now())`,
    [network, status, productsSeen || 0, newListings || 0, updatedListings || 0, errorMessage || null]
  );
}


// Normalizes a report window. Every windowed report function accepts an
// optional { from, to } range (YYYY-MM-DD, inclusive); when absent, the
// days-lookback presets behave exactly as before. Dates are validated here
// once so no query ever sees unchecked input, and the span is capped so a
// typo ("from: 1026-01-01") can't scan years of rows.
export function normalizeRange(days = 30, range = null) {
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  if (range && DATE_RE.test(range.from || "") && DATE_RE.test(range.to || "")) {
    let { from, to } = range;
    if (from > to) [from, to] = [to, from];
    const span = (new Date(to) - new Date(from)) / 86400000;
    if (span >= 0 && span <= 366) return { from, to };
  }
  const to = new Date().toISOString().slice(0, 10);
  const from = new Date(Date.now() - (Math.max(1, days) - 1) * 86400000).toISOString().slice(0, 10);
  return { from, to };
}

// Cumulative inventory per network for the sync panel: how many products a
// network has contributed IN TOTAL and where they stand, next to the per-run
// telemetry — "536 seen this run" means little without "227,041 total,
// 540 approved". German-paused listings are included in these counts on
// purpose: they exist in the inventory, they're just not currently servable.
export async function getInventoryByNetwork() {
  const { rows } = await query(
    `SELECT network,
            COUNT(*) AS total,
            COUNT(*) FILTER (WHERE status = 'approved') AS approved,
            COUNT(*) FILTER (WHERE status = 'pending') AS pending,
            COUNT(*) FILTER (WHERE status = 'rejected') AS rejected
     FROM listings
     GROUP BY network
     ORDER BY total DESC`
  );
  return rows;
}

export async function getLatestSyncRuns() {
  const { rows } = await query(
    `SELECT DISTINCT ON (network) network, status, products_seen AS "productsSeen",
            new_listings AS "newListings", updated_listings AS "updatedListings",
            error_message AS "errorMessage", finished_at AS "finishedAt"
     FROM feed_sync_runs
     ORDER BY network, finished_at DESC`
  );
  return rows;
}

// --- Feed cursor: which advertiser feed index to download next ---
// Guarantees the Awin sync downloads exactly one feed per run, advancing
// through the list across runs instead of downloading many at once.
async function ensureSyncStateTable() {
  await query(`CREATE TABLE IF NOT EXISTS sync_state (key TEXT PRIMARY KEY, value BIGINT NOT NULL DEFAULT 0)`);
}

export async function getFeedCursor(key) {
  try {
    const { rows } = await query(`SELECT value FROM sync_state WHERE key = $1`, [key]);
    // BIGINT comes back from pg as a string; byte offsets stay far below 2^53.
    return Number(rows[0]?.value ?? 0);
  } catch (err) {
    // Table may not exist yet — create it and start from 0 rather than
    // crashing the whole sync.
    await ensureSyncStateTable();
    return 0;
  }
}

export async function setFeedCursor(key, value) {
  try {
    await query(
      `INSERT INTO sync_state (key, value) VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE SET value = $2`,
      [key, value]
    );
  } catch (err) {
    await ensureSyncStateTable();
    await query(
      `INSERT INTO sync_state (key, value) VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE SET value = $2`,
      [key, value]
    );
  }
}

// --- AI keyword enrichment -------------------------------------------------
// Listings whose keywords are missing, empty, or still look like raw title
// fragments benefit from AI-generated shopper keywords. We fetch candidates
// here and write the improved keywords back.
// Only returns listings that have NOT been enriched yet, so each run picks up
// where the last one stopped and works steadily through the whole backlog —
// newest first, then older. Re-running until it reports nothing left covers
// every listing exactly once, rather than repeatedly redoing the newest 100.
//
// While ENABLE_GERMAN is off, listings serving ONLY German-speaking markets
// are deferred, not enriched in English: their keywords_enriched_at stays
// NULL, so the moment German is re-enabled the backlog picks them up and
// enriches them in German as designed (via GERMAN_ONLY_FILTER, top of file).
export async function getListingsNeedingKeywords(limit = 300) {
  const { rows } = await query(
    `SELECT id, brand, product, category, pitch, keywords, regions
     FROM listings
     WHERE status IN ('pending', 'approved')
       AND keywords_enriched_at IS NULL${GERMAN_ONLY_FILTER}
     ORDER BY id DESC
     LIMIT $1`,
    [limit]
  );
  return rows;
}

// How much work is left, so the UI can show progress rather than leaving you
// guessing whether another click is needed. Applies the same German-market
// deferral as the backlog query, so "pending" can actually reach zero instead
// of permanently reporting the deferred German rows.
export async function countListingsNeedingKeywords() {
  const { rows } = await query(
    `SELECT
       COUNT(*) FILTER (WHERE keywords_enriched_at IS NULL${GERMAN_ONLY_FILTER}) AS pending,
       COUNT(*) FILTER (WHERE keywords_enriched_at IS NOT NULL) AS done
     FROM listings WHERE status IN ('pending', 'approved')`
  );
  return rows[0];
}

export async function updateListingKeywords(id, keywords) {
  await query(
    `UPDATE listings SET keywords = $1, keywords_enriched_at = now() WHERE id = $2`,
    [keywords, id]
  );
}

// Marks a listing as processed even when the model returned nothing usable —
// otherwise a listing the AI can't improve would be retried forever, costing
// money on every run and blocking the backlog behind it.
export async function markKeywordsAttempted(ids) {
  if (!ids.length) return;
  await query(
    `UPDATE listings SET keywords_enriched_at = now() WHERE id = ANY($1::int[])`,
    [ids]
  );
}

// --- Scalable listing search -----------------------------------------------
// Previously every search loaded ALL approved listings into memory and scored
// them in JavaScript. That's fine for a few hundred rows and untenable once a
// marketplace feed pushes the table into six figures. Postgres now does the
// narrowing with an indexed array-overlap, returning a small candidate set
// that JS scores precisely (stopwords, word boundaries, phrase weighting).
// 200 candidates: at 22K+ approved products a popular word ("tv") matches
// hundreds of rows, and — the subtle part — a single title-weight FTS hit
// produces an IDENTICAL rank for every one of them (verified in production:
// 20 rows, one rank). Ties with no secondary sort return in arbitrary
// order, so a narrow LIMIT was taking an arbitrary slice that could hold
// every TV accessory and no TV. Wide slice + deterministic tie-breakers
// (rating_count as a popularity proxy, then id) make the slice stable and
// sensible. The JS scorer handles 200 rows in microseconds.
// priceRange: optional {min, max} (numbers, either may be null) pushed into
// the seed's WHERE. The seed is an UNORDERED slice of the matching set (see
// below), so for a budget query most of its 5,000 slots went to products
// the JS budget filter then threw away — "55 inch 4k tv under 60000"
// shortlisted dust covers and 32-inch sets while the in-budget 55-inch TVs
// never made the slice. Filtering on price here spends the slots on
// products that can actually be offered. Prices are free text, so only
// strings that are plainly one amount are compared; anything else (a range,
// "from ₹x", empty) passes through for the JS filter to judge.
export async function findCandidateListings(terms, userCountry, limit = 200, excludeMinors = false, rawText = "", priceRange = null) {
  if (!Array.isArray(terms) || terms.length === 0) return [];
  const priceMin = Number.isFinite(priceRange?.min) ? priceRange.min : null;
  const priceMax = Number.isFinite(priceRange?.max) ? priceRange.max : null;

  // Full-text branch: single-word terms OR'd into a tsquery. Word pairs
  // ("whey protein") are excluded here — their words are present
  // individually anyway — and each term is reduced to [a-z0-9] so no user
  // input can reach to_tsquery as syntax. FTS brings English stemming
  // ("powders" finds "powder") and frees matching from depending on the
  // keywords array, which is what lets AI keyword enrichment stay off.
  const ftsQuery = terms
    .filter((t) => !t.includes(" "))
    .map((t) => t.replace(/[^a-z0-9]/g, ""))
    .filter((t) => t.length >= 3)
    .join(" | ");

  // excludeMinors: applied HERE, at the SQL level, not just in
  // findTopMatchingListings' post-fetch JS filter (lib/listingMatcher.js).
  // Real gap found 2026-09-18: on a "women red dress for a party" query,
  // this catalog's kids'-dress titles rank so densely by search_tsv rank
  // that genuine women's dresses never survived into the top-`limit`
  // candidates at all — the JS-side exclusion had nothing left to rescue.
  // $5 carries the flag as a bind param so this stays one query shape for
  // every caller rather than two SQL strings to keep in sync.
  //
  // TWO-STAGE query (2026-09-18, after three failed attempts at taming
  // the tsquery itself — capping to the longest terms, then a quorum of
  // co-occurring terms drawn two different ways — see git history on this
  // function for the full story of why each one still left a sequential
  // scan over a seven-figure "matching" set: this catalog's fashion
  // titles are formulaic enough that even requiring 2 real words like
  // "women"+"saree" to co-occur barely narrowed anything, because most
  // banarasi-saree listings contain BOTH as routine boilerplate). None of
  // those approaches address the actual cost driver: ts_rank has to be
  // computed and sorted for every row the WHERE clause matches BEFORE the
  // outer LIMIT can apply, and for a sufficiently generic query on a
  // 3.8M-row catalog, "every row the WHERE clause matches" can genuinely
  // be over a million rows — trying to shrink the match count away
  // (rather than bounding the WORK) keeps failing because the vocabulary
  // itself is a red herring: it's not that these terms are unusually
  // broad, it's that the catalog just got dramatically bigger.
  //
  // The actual fix: an inner CTE with a LIMIT and NO ORDER BY, so
  // Postgres never has to compute ts_rank (or examine the full matching
  // set) at all — it can stop as soon as it's gathered enough rows,
  // regardless of how many rows would have matched in total. The outer
  // query then ranks only that bounded seed set, which is cheap
  // regardless. Trade-off: the seed set isn't guaranteed to contain the
  // GLOBALLY top-ranked matches if the true matching set exceeds
  // SEED_LIMIT — acceptable here because findCandidateListings was never
  // the precision layer (findTopMatchingListings' JS scorer is, with its
  // own multi-term weighting, product-type boost, and quality nudges);
  // this only ever needed to hand it a reasonable pool, not a perfect one.
  const SEED_LIMIT = 5000;
  // timeoutMs > 0 runs the query in a transaction with a database-side
  // statement_timeout, so a slow plan is CANCELLED by the database instead of
  // holding the shopper's search (and the connection) for a minute.
  const runSeedQuery = async (priceClause, extraParams, timeoutMs = 0) => {
    const sql = `WITH seed AS (
       SELECT id, brand, product, price, category, keywords, network,
              network_link, pitch, regions, image_url, merchant_domain, discount,
              rating, rating_count, search_tsv, source
       FROM listings
       WHERE status = 'approved'
         AND (keywords && $1::text[]
              OR ($4 <> '' AND search_tsv @@ to_tsquery('english', $4)))
         AND ($2::text IS NULL OR regions IS NULL OR $2 = ANY(regions))${GERMAN_ONLY_FILTER}${PAUSED_CAMPAIGN_FILTER}
         AND (NOT $5::boolean OR NOT (product ~* $6))${priceClause}
       LIMIT $7
     )
     SELECT id, brand, product, price, category, keywords, network,
            network_link AS "networkLink", pitch, regions,
            image_url AS "imageUrl", merchant_domain AS "merchantDomain", discount,
            rating, rating_count AS "ratingCount", source
     FROM seed
     ORDER BY (CASE WHEN $4 <> '' THEN ts_rank(search_tsv, to_tsquery('english', $4)) ELSE 0 END) DESC,
              rating_count DESC NULLS LAST, id DESC
     LIMIT $3`;
    const params = [terms, userCountry, limit, ftsQuery, excludeMinors, MINOR_SQL_REGEX, SEED_LIMIT, ...extraParams];
    if (!timeoutMs) return query(sql, params);
    const client = await getPool().connect();
    try {
      await client.query("BEGIN");
      await client.query(`SET LOCAL statement_timeout = ${Math.floor(timeoutMs)}`);
      const res = await client.query(sql, params);
      await client.query("COMMIT");
      return res;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  };

  // The price clause is only added for budget queries, so every other
  // search runs exactly the query it always has. If the clause itself ever
  // errors, fall back to that unfiltered query rather than failing a search.
  if (priceMin !== null || priceMax !== null) {
    const priceClause = `
         AND CASE WHEN price ~ '^[^0-9.]*[0-9][0-9,]*(\\.[0-9]+)?[^0-9.]*$'
                  THEN regexp_replace(price, '[^0-9.]', '', 'g')::numeric
                         BETWEEN COALESCE($8::numeric, 0) AND COALESCE($9::numeric, 1000000000000)
                  ELSE true END`;
    try {
      // 6s ceiling (2026-11-20): a NARROW price window ("around 1L" -> 55k-125k)
      // matches few rows among everything the text query hits, so the unordered
      // LIMIT never fills and the scan covers the whole table — live, that made
      // such searches wait 43-58s before the answer even started. Past 6s the
      // database cancels it and we fall through to the unfiltered query below.
      const { rows } = await runSeedQuery(priceClause, [priceMin, priceMax], 6000);
      return rows;
    } catch (err) {
      console.error("findCandidateListings price filter failed or timed out, retrying without it:", err.message);
    }
  }
  const { rows } = await runSeedQuery("", []);
  return rows;
}

// Second, STRICT candidate fetch for queries carrying a hard spec — every
// term must be present (AND), so a "55 inch 4k tv" query reaches the real
// 55-inch 4K TVs instead of whatever the OR'd, unordered slice happened to
// hold. See strictSearchTerms in lib/listingMatcher.js. Selective by
// construction (all terms must co-occur), so the full ranking is cheap.
// Never throws: any failure is an empty list, and the caller merges it into
// the normal pool, so it can only ever add candidates.
export async function findStrictCandidates(terms, userCountry, excludeMinors = false, priceRange = null, limit = 200) {
  try {
    // `terms` is either an array of words (AND-ed), or a ready-made tsquery
    // string with OR groups (see browseStrictTsquery in lib/listingMatcher.js).
    // A string is only accepted if it is made purely of lowercase
    // letters/digits, spaces and the operators & | ( ) — nothing else can
    // reach to_tsquery.
    const tsq = typeof terms === "string"
      ? (/^[a-z0-9 &|()]+$/.test(terms) ? terms : "")
      : (terms || [])
          .map((t) => String(t).replace(/[^a-z0-9]/g, ""))
          .filter((t) => t.length >= 2)
          .join(" & ");
    if (!tsq) return [];
    const priceMin = Number.isFinite(priceRange?.min) ? priceRange.min : null;
    const priceMax = Number.isFinite(priceRange?.max) ? priceRange.max : null;
    const hasPrice = priceMin !== null || priceMax !== null;
    const priceClause = hasPrice
      ? `
         AND CASE WHEN price ~ '^[^0-9.]*[0-9][0-9,]*(\\.[0-9]+)?[^0-9.]*$'
                  THEN regexp_replace(price, '[^0-9.]', '', 'g')::numeric
                         BETWEEN COALESCE($5::numeric, 0) AND COALESCE($6::numeric, 1000000000000)
                  ELSE true END`
      : "";
    // TWO-STAGE, bounded work (2026-10-18). The first version ranked EVERY
    // match: for a broad combination ("white sneakers men") that is a
    // six-figure ts_rank sort, and because the pool holds one connection per
    // instance and the caller's 3s race does not cancel a running query, the
    // abandoned queries piled up and starved the database — research failed
    // with "timeout exceeded when trying to connect". Now: an unordered
    // LIMIT stage (cheap, and every row already matches colour + type +
    // audience), ranking only that bounded set, inside a transaction with a
    // hard statement_timeout so the DATABASE cancels it, not just the caller.
    const sql = `WITH seed AS (
         SELECT id, brand, product, price, category, keywords, network,
                network_link, pitch, regions, image_url, merchant_domain, discount,
                rating, rating_count, search_tsv, source
         FROM listings
         WHERE status = 'approved'
           AND search_tsv @@ to_tsquery('english', $1)
           AND ($2::text IS NULL OR regions IS NULL OR $2 = ANY(regions))${GERMAN_ONLY_FILTER}${PAUSED_CAMPAIGN_FILTER}
           AND (NOT $3::boolean OR NOT (product ~* $4))${priceClause}
         LIMIT 1500
       )
       SELECT id, brand, product, price, category, keywords, network,
              network_link AS "networkLink", pitch, regions,
              image_url AS "imageUrl", merchant_domain AS "merchantDomain", discount,
              rating, rating_count AS "ratingCount", source
       FROM seed
       ORDER BY ts_rank(search_tsv, to_tsquery('english', $1)) DESC,
                rating_count DESC NULLS LAST, id DESC
       LIMIT ${Number(limit) || 200}`;
    const params = [tsq, userCountry, excludeMinors, MINOR_SQL_REGEX, ...(hasPrice ? [priceMin, priceMax] : [])];

    const client = await getPool().connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL statement_timeout = 2500");
      const { rows } = await client.query(sql, params);
      await client.query("COMMIT");
      return rows;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error("findStrictCandidates failed (ignored):", err.message);
    return [];
  }
}

// Single approved listing for the outbound redirect. Applies the German
// pause: a paused listing's link should not work even if someone holds an
// old /out/ URL to it.
export async function getApprovedListingById(id) {
  const { rows } = await query(
    `SELECT id, network, network_link AS "networkLink"
     FROM listings
     WHERE id = $1 AND status = 'approved'${GERMAN_ONLY_FILTER}${PAUSED_CAMPAIGN_FILTER}`,
    [id]
  );
  return rows[0] || null;
}

// One row per outbound click through /out/[listingId]. The click_id in this
// row is what the affiliate network echoes back in its transaction reports —
// see the network_clicks DDL in schema.sql for the full design notes.
export async function recordNetworkClick({ clickId, listingId, network, identity, context, country }) {
  await query(
    `INSERT INTO network_clicks (click_id, listing_id, network, identity, context, country)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [clickId, listingId || null, network || null, identity || null, context || null, country || null]
  );
}

// Writes a network-reported conversion onto its click row, matched by the
// click_id we sent out as the sub-ID. Re-polling overwrites: the network's
// latest status wins, which is how pending → approved/declined progresses.
// Returns true when a row was matched. The partial unique index on
// (network, network_transaction_id) makes double-crediting impossible: if
// the same transaction somehow maps to a second click row, the second write
// is skipped rather than crediting the sale twice.
export async function updateClickConversion({ clickId, status, orderValue, commission, currency, transactionId }) {
  if (!clickId) return false;
  try {
    const { rowCount } = await query(
      `UPDATE network_clicks
       SET conversion_status = $2, order_value = $3, commission = $4,
           currency = $5, network_transaction_id = NULLIF($6, ''), matched_at = now()
       WHERE click_id = $1
         AND (network_transaction_id IS NULL OR network_transaction_id = NULLIF($6, ''))`,
      [clickId, status, orderValue, commission, currency, transactionId ?? ""]
    );
    return rowCount > 0;
  } catch (err) {
    if (err.code === "23505") return false; // txn already credited to another click
    throw err;
  }
}

// Revenue rollup for the reports panel. Commission sums are grouped by
// network AND currency because vCommission pays INR while Awin programmes
// pay EUR/GBP — summing across currencies would be a number that means
// nothing. The totals row therefore carries counts only.
export async function getRevenueSummary(days = 30, range = null) {
  const { from, to } = normalizeRange(days, range);
  const [totals, byNetwork, daily] = await Promise.all([
    query(
      `SELECT
         COUNT(*) AS out_clicks,
         COUNT(*) FILTER (WHERE conversion_status IS NOT NULL) AS conversions,
         COUNT(*) FILTER (WHERE conversion_status = 'pending') AS pending,
         COUNT(*) FILTER (WHERE conversion_status = 'approved') AS approved,
         COUNT(*) FILTER (WHERE conversion_status = 'declined') AS declined
       FROM network_clicks
       WHERE created_at::date BETWEEN $1::date AND $2::date`,
      [from, to]
    ),
    query(
      `SELECT network, COALESCE(currency, '—') AS currency,
         COUNT(*) AS out_clicks,
         COUNT(*) FILTER (WHERE conversion_status IS NOT NULL) AS conversions,
         COALESCE(SUM(order_value) FILTER (WHERE conversion_status IN ('pending','approved')), 0) AS order_value,
         COALESCE(SUM(commission) FILTER (WHERE conversion_status = 'pending'), 0) AS commission_pending,
         COALESCE(SUM(commission) FILTER (WHERE conversion_status = 'approved'), 0) AS commission_approved,
         COALESCE(SUM(commission) FILTER (WHERE conversion_status = 'declined'), 0) AS commission_declined
       FROM network_clicks
       WHERE created_at::date BETWEEN $1::date AND $2::date
       GROUP BY network, currency
       ORDER BY out_clicks DESC`,
      [from, to]
    ),
    query(
      `SELECT d::date AS day,
         COALESCE((SELECT COUNT(*) FROM network_clicks c WHERE c.created_at::date = d::date), 0) AS out_clicks,
         COALESCE((SELECT COUNT(*) FROM network_clicks c WHERE c.created_at::date = d::date AND c.conversion_status IS NOT NULL), 0) AS conversions,
         COALESCE((SELECT SUM(c.commission) FROM network_clicks c WHERE c.created_at::date = d::date AND c.conversion_status IN ('pending','approved')), 0) AS commission
       FROM generate_series($1::date, $2::date, '1 day') d
       ORDER BY day DESC`,
      [from, to]
    ),
  ]);
  return { totals: totals.rows[0], byNetwork: byNetwork.rows, daily: daily.rows };
}

// --- Search query log (anonymous) -------------------------------------------

// Records a search query with NO identity attached — see the search_queries
// DDL for why that is a hard rule, not an implementation detail. Fire-and-
// forget from the research route; logging must never slow or fail a search.
export async function recordSearchQuery({ queryText, matched, listingId, network, country, productType }) {
  const q = String(queryText || "").trim().slice(0, 300);
  if (!q) return;
  const pt = productType ? String(productType).trim().slice(0, 120) : null;
  await query(
    `INSERT INTO search_queries (query, matched, listing_id, network, country, product_type)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [q, !!matched, listingId || null, network || null, country || null, pt || null]
  );
}

// Category-level version of getSearchQueryStats' top/topUnmatched, grouped
// on the model's own normalized product_type instead of raw query text —
// added 2026-09-29 so "what's trending" and "what has no affiliate link"
// read as actual categories (e.g. "smart tv") instead of fragmenting
// across every phrasing a shopper typed. Rows before this column existed
// have product_type = NULL and are excluded, same as any other backfill
// gap — trends accumulate correctly from here forward. Still anonymous —
// same search_queries table, no identity ever attached.
export async function getCategoryTrends(days = 30, range = null, limit = 20) {
  const { from, to } = normalizeRange(days, range);
  const [trending, gaps] = await Promise.all([
    query(
      `SELECT lower(trim(product_type)) AS category,
              COUNT(*) AS searches,
              COUNT(*) FILTER (WHERE matched) AS matched,
              MAX(created_at) AS last_seen
       FROM search_queries
       WHERE created_at::date BETWEEN $1::date AND $2::date
         AND product_type IS NOT NULL AND trim(product_type) <> ''
       GROUP BY 1 ORDER BY searches DESC, last_seen DESC LIMIT $3`,
      [from, to, limit]
    ),
    query(
      `SELECT lower(trim(product_type)) AS category,
              COUNT(*) AS searches,
              MAX(created_at) AS last_seen
       FROM search_queries
       WHERE created_at::date BETWEEN $1::date AND $2::date
         AND product_type IS NOT NULL AND trim(product_type) <> ''
         AND matched = false
       GROUP BY 1 ORDER BY searches DESC, last_seen DESC LIMIT $3`,
      [from, to, limit]
    ),
  ]);
  return { trending: trending.rows, gaps: gaps.rows };
}

// Public "trending now" strip (app/api/trending/route.js) — same
// category grouping as getCategoryTrends, but WHERE matched = true only:
// showing a shopper a "trending" pill that leads to "not in our partner
// inventory" is a worse experience than just not showing it, so the
// public surface deliberately only ever shows categories we can actually
// answer well. The unmatched/gap side stays admin-only (getCategoryTrends
// above) — that's the internal signal, not a shopper-facing one.
export async function getPublicTrendingCategories(days = 7, limit = 8) {
  const { rows } = await query(
    `SELECT lower(trim(product_type)) AS category, COUNT(*) AS searches
     FROM search_queries
     WHERE created_at >= now() - ($1 || ' days')::interval
       AND product_type IS NOT NULL AND trim(product_type) <> ''
       AND matched = true
     GROUP BY 1
     HAVING COUNT(*) >= 2
     ORDER BY searches DESC
     LIMIT $2`,
    [days, limit]
  );
  return rows.map((r) => r.category);
}

// The demand signal: what people search, how often, and how often we had
// something to show. The unmatched side of this is the exact list to take
// to the networks — "these are the feeds our shoppers are asking for".
export async function getSearchQueryStats(days = 30, range = null) {
  const { from, to } = normalizeRange(days, range);
  const [totals, top, topUnmatched] = await Promise.all([
    query(
      `SELECT COUNT(*) AS searches,
              COUNT(*) FILTER (WHERE matched) AS matched,
              COUNT(DISTINCT lower(trim(query))) AS distinct_queries
       FROM search_queries
       WHERE created_at::date BETWEEN $1::date AND $2::date`,
      [from, to]
    ),
    query(
      `SELECT lower(trim(query)) AS query,
              COUNT(*) AS searches,
              COUNT(*) FILTER (WHERE matched) AS matched,
              MAX(created_at) AS last_seen
       FROM search_queries
       WHERE created_at::date BETWEEN $1::date AND $2::date
       GROUP BY 1 ORDER BY searches DESC, last_seen DESC LIMIT 50`,
      [from, to]
    ),
    query(
      `SELECT lower(trim(query)) AS query,
              COUNT(*) AS searches,
              MAX(created_at) AS last_seen,
              MAX(country) AS country
       FROM search_queries
       WHERE created_at::date BETWEEN $1::date AND $2::date
         AND matched = false
       GROUP BY 1 ORDER BY searches DESC, last_seen DESC LIMIT 50`,
      [from, to]
    ),
  ]);
  return { totals: totals.rows[0], top: top.rows, topUnmatched: topUnmatched.rows };
}

// Recent raw queries, paginated — for reading the actual phrasing people
// use, which the grouped view flattens.
export async function getRecentSearchQueries(days = 30, page = 1, pageSize = 50, range = null) {
  const { from, to } = normalizeRange(days, range);
  const offset = (Math.max(1, page) - 1) * pageSize;
  const [items, count] = await Promise.all([
    query(
      `SELECT query, matched, network, country, created_at
       FROM search_queries
       WHERE created_at::date BETWEEN $1::date AND $2::date
       ORDER BY created_at DESC LIMIT $3 OFFSET $4`,
      [from, to, pageSize, offset]
    ),
    query(
      `SELECT COUNT(*) AS total FROM search_queries
       WHERE created_at::date BETWEEN $1::date AND $2::date`,
      [from, to]
    ),
  ]);
  return { items: items.rows, total: Number(count.rows[0].total) };
}

// --- Product browser ---------------------------------------------------------

// Approved products of one network, paginated — the admin's view of what
// can actually be served to shoppers. Paginated without exception (rule #2:
// unbounded result sets have collapsed this app before). Optionally
// filtered to one category, driving the category pills in the browser.
export async function getApprovedListingsByNetwork(network, page = 1, pageSize = 50, category = null) {
  const offset = (Math.max(1, page) - 1) * pageSize;
  const [items, count] = await Promise.all([
    query(
      `SELECT id, brand, product, price, category, keywords, regions,
              rating, rating_count AS "ratingCount", image_url AS "imageUrl",
              merchant_domain AS "merchantDomain", discount,
              network_link AS "networkLink", created_at
       FROM listings
       WHERE status = 'approved' AND network = $1
         AND ($4::text IS NULL OR category = $4)
       ORDER BY id DESC LIMIT $2 OFFSET $3`,
      [network, pageSize, offset, category]
    ),
    query(
      `SELECT COUNT(*) AS total FROM listings
       WHERE status = 'approved' AND network = $1
         AND ($2::text IS NULL OR category = $2)`,
      [network, category]
    ),
  ]);
  return { items: items.rows, total: Number(count.rows[0].total) };
}

// Category breakdown of a network's approved products — what the inventory
// actually consists of, in the site's own taxonomy (electronics, fashion,
// health, ...) assigned at sync time by mapCategory.
export async function getCategoriesForNetwork(network) {
  const { rows } = await query(
    `SELECT COALESCE(category, 'other') AS category, COUNT(*) AS total
     FROM listings
     WHERE status = 'approved' AND network = $1
     GROUP BY 1 ORDER BY total DESC`,
    [network]
  );
  return rows;
}

// Performance rolled up by category: what KIND of products get clicked and
// sell, which is the level at which feed-request and approval decisions are
// actually made. Grouped by category AND currency for the same reason as
// the network revenue rollup — INR and EUR must never be summed together.
export async function getPerformanceByCategory(days = 30, range = null) {
  const { from, to } = normalizeRange(days, range);
  const { rows } = await query(
    `SELECT COALESCE(l.category, 'other') AS category,
            MAX(c.currency) AS currency,
            COUNT(c.*) AS clicks,
            COUNT(*) FILTER (WHERE c.conversion_status IS NOT NULL) AS conversions,
            COUNT(*) FILTER (WHERE c.conversion_status = 'approved') AS approved,
            COALESCE(SUM(c.commission) FILTER (WHERE c.conversion_status IN ('pending','approved')), 0) AS commission
     FROM network_clicks c
     JOIN listings l ON l.id = c.listing_id
     WHERE c.created_at::date BETWEEN $1::date AND $2::date
     GROUP BY 1
     ORDER BY conversions DESC, clicks DESC`,
    [from, to]
  );
  return rows;
}

// Inventory split by category, for the reports panel and export — the
// companion to the country split: WHAT we have, next to WHERE we can
// serve it.
export async function getInventoryByCategory() {
  const { rows } = await query(
    `SELECT COALESCE(category, 'other') AS category,
            COUNT(*) AS total,
            COUNT(*) FILTER (WHERE status = 'approved') AS approved,
            COUNT(*) FILTER (WHERE status = 'pending') AS pending
     FROM listings
     GROUP BY 1
     ORDER BY total DESC`
  );
  return rows;
}

// --- Product performance ------------------------------------------------------

// Which products actually get clicked and which actually sell — the ground
// truth that query counts can only hint at. Built entirely from the click
// plumbing: every /out/ click is a row in network_clicks, and the conversion
// poll fills in what the networks confirmed. Commission/order sums are per
// row currency (MAX(currency) is a display hint — a single product converts
// in one currency in practice). Paginated (rule #2).
export async function getProductPerformance(days = 30, page = 1, pageSize = 50, range = null) {
  const { from, to } = normalizeRange(days, range);
  const offset = (Math.max(1, page) - 1) * pageSize;
  const [items, count] = await Promise.all([
    query(
      `SELECT l.id, l.brand, l.product, l.network, l.price,
              l.image_url AS "imageUrl",
              COUNT(c.*) AS clicks,
              COUNT(*) FILTER (WHERE c.conversion_status IS NOT NULL) AS conversions,
              COUNT(*) FILTER (WHERE c.conversion_status = 'approved') AS approved,
              COUNT(*) FILTER (WHERE c.conversion_status = 'pending') AS pending,
              COUNT(*) FILTER (WHERE c.conversion_status = 'declined') AS declined,
              COALESCE(SUM(c.commission) FILTER (WHERE c.conversion_status IN ('pending','approved')), 0) AS commission,
              COALESCE(SUM(c.order_value) FILTER (WHERE c.conversion_status IN ('pending','approved')), 0) AS order_value,
              MAX(c.currency) AS currency
       FROM network_clicks c
       JOIN listings l ON l.id = c.listing_id
       WHERE c.created_at::date BETWEEN $1::date AND $2::date
       GROUP BY l.id, l.brand, l.product, l.network, l.price, l.image_url
       ORDER BY conversions DESC, clicks DESC, l.id DESC
       LIMIT $3 OFFSET $4`,
      [from, to, pageSize, offset]
    ),
    query(
      `SELECT COUNT(DISTINCT c.listing_id) AS total
       FROM network_clicks c
       WHERE c.created_at::date BETWEEN $1::date AND $2::date
         AND c.listing_id IS NOT NULL`,
      [from, to]
    ),
  ]);
  return { items: items.rows, total: Number(count.rows[0].total) };
}

// Inventory split by country. A listing serving several countries counts
// once per country (so the column can sum past the listing count — that is
// the honest way to answer "what can we serve in X"); listings with no
// region data are unrestricted and grouped as such.
export async function getInventoryByCountry() {
  const { rows } = await query(
    `SELECT COALESCE(r.region, 'Unrestricted') AS country,
            COUNT(*) AS total,
            COUNT(*) FILTER (WHERE l.status = 'approved') AS approved,
            COUNT(*) FILTER (WHERE l.status = 'pending') AS pending
     FROM listings l
     LEFT JOIN LATERAL unnest(l.regions) AS r(region) ON true
     GROUP BY 1
     ORDER BY total DESC
     LIMIT 30`
  );
  return rows;
}

// --- Loyalty programme --------------------------------------------------------

// Enrols a signed-in user. Consent timestamp matters: only clicks made
// AFTER this moment ever accrue points — enforced in the earning query.
export async function joinLoyalty(userId) {
  await query(
    `INSERT INTO loyalty_members (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING`,
    [userId]
  );
}

// DISABLED (2026-08-25, explicit direction): purchase points were removed
// from the platform entirely — see the LOYALTY.POINTS comment in
// lib/constants.js for why (only Awin's conversion feed is actually
// verified; vCommission's and Amazon's are not, so paying out a point on
// an unverifiable claim was the problem, not the solution). No longer
// called from lib/conversions.js's pollConversions(). The early return
// below is the entire change — the query underneath is left intact,
// complete and working (flat points, cap-aware, idempotent re-polls via
// the click_id unique key), so re-enabling this later is deleting one
// line, not re-deriving the design.
export async function syncLoyaltyLedger() {
  return 0;
  // eslint-disable-next-line no-unreachable
  const { rowCount } = await query(
    `INSERT INTO points_ledger (user_id, click_id, points, status, commission, currency, network, listing_id)
     SELECT c.identity, c.click_id,
            $1,
            CASE c.conversion_status WHEN 'approved' THEN 'confirmed'
                                     WHEN 'declined' THEN 'reversed'
                                     ELSE 'pending' END,
            c.commission, c.currency, c.network, c.listing_id
     FROM network_clicks c
     JOIN loyalty_members m ON m.user_id = c.identity AND c.created_at >= m.consented_at
     LEFT JOIN user_plans up ON up.user_id = c.identity
     WHERE c.conversion_status IS NOT NULL
       AND COALESCE(c.currency, 'INR') = 'INR'
       AND c.commission > 0
       AND (
         up.plan = 'plus'
         OR COALESCE((SELECT SUM(points) FROM points_ledger pl
                      WHERE pl.user_id = c.identity AND pl.status = 'confirmed'), 0) + $1 <= $2
       )
     ON CONFLICT (click_id) DO UPDATE SET
       status = EXCLUDED.status,
       points = EXCLUDED.points,
       commission = EXCLUDED.commission,
       updated_at = now()
     WHERE points_ledger.status IS DISTINCT FROM EXCLUDED.status
        OR points_ledger.points IS DISTINCT FROM EXCLUDED.points`,
    // Re-enabling: this referenced LOYALTY.POINTS.PURCHASE, which no
    // longer exists in lib/constants.js — restore that constant too.
    [25, LOYALTY.VOUCHER_UNLOCK_POINTS]
  );
  return rowCount;
}

// Everything the Rewards tab shows in one call. Available balance is
// confirmed points minus every redemption that isn't rejected — a REQUESTED
// redemption holds its points immediately, so the same balance can't be
// spent twice while an admin fulfils it. Block-ceiling fields (2026-08-25:
// flat platform-fee model, no plan tier) are computed inline here rather
// than via a second call to getPointsBlockStatus, since the Rewards tab
// needs both in the same round trip anyway.
// The customer's state on voucher redemptions (2026-12-13), encrypted like
// the other KYC fields. Added on first use, so no SQL has to be run by hand.
let kycStateReady = null;
function ensureKycStateColumn() {
  if (!kycStateReady) {
    kycStateReady = query(
      `ALTER TABLE redemptions ADD COLUMN IF NOT EXISTS kyc_state TEXT;
       ALTER TABLE loyalty_members ADD COLUMN IF NOT EXISTS kyc_state TEXT;`
    ).catch((err) => {
      kycStateReady = null; // try again next time
      throw err;
    });
  }
  return kycStateReady;
}

export async function getRewardsSummary(userId) {
  await ensureKycStateColumn();
  const [member, balances, ledger, redemptions, blocksPaidRow, searchToday, dealRow] = await Promise.all([
    query(`SELECT consented_at, kyc_first_name, kyc_last_name, kyc_mobile, kyc_email, kyc_address, kyc_state FROM loyalty_members WHERE user_id = $1`, [userId]),
    query(
      `SELECT
         COALESCE(SUM(points) FILTER (WHERE status = 'confirmed'), 0) AS confirmed,
         COALESCE(SUM(points) FILTER (WHERE status = 'pending'), 0) AS pending,
         COALESCE((SELECT SUM(points) FROM redemptions r
                   WHERE r.user_id = $1 AND r.status <> 'rejected'), 0) AS held_or_redeemed
       FROM points_ledger WHERE user_id = $1`,
      [userId]
    ),
    query(
      `SELECT pl.points, pl.status, pl.source, pl.note, pl.network, pl.created_at, pl.updated_at, l.product, l.brand
       FROM points_ledger pl LEFT JOIN listings l ON l.id = pl.listing_id
       WHERE pl.user_id = $1 ORDER BY pl.created_at DESC LIMIT 50`,
      [userId]
    ),
    query(
      `SELECT id, points, voucher_type, status, voucher_code, created_at, fulfilled_at
       FROM redemptions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 20`,
      [userId]
    ),
    query(
      `SELECT COUNT(*) AS blocks_paid FROM user_checkpoints
       WHERE user_id = $1 AND kind = 'platform_fee' AND status = 'paid'`,
      [userId]
    ),
    query(
      `SELECT COALESCE(SUM(points), 0) AS today FROM points_ledger
       WHERE user_id = $1 AND source IN ('search', 'click')
         AND created_at::date = (now() AT TIME ZONE 'utc')::date`,
      [userId]
    ),
    query(
      `SELECT COALESCE(SUM(points), 0) AS deal FROM points_ledger
       WHERE user_id = $1 AND status = 'confirmed' AND source = 'deal'`,
      [userId]
    ),
  ]);
  const b = balances.rows[0];
  const confirmed = Number(b.confirmed);
  const deal = Number(dealRow.rows[0].deal);
  const earnedPoints = confirmed - deal; // what counts towards the 250-point blocks
  const m = member.rows[0];
  const blocksPaid = Number(blocksPaidRow.rows[0].blocks_paid);
  const ceiling = (blocksPaid + 1) * LOYALTY.POINTS_BLOCK_SIZE;
  return {
    isMember: member.rows.length > 0,
    memberSince: m?.consented_at || null,
    confirmed,
    totalPoints: earnedPoints,
    dealValue: deal,
    pending: Number(b.pending),
    available: Math.max(0, Math.floor(confirmed - Number(b.held_or_redeemed))),
    // What can be turned into a voucher NOW: only points inside blocks whose
    // platform fee has been paid, less what is already held or redeemed. Same
    // rule requestRedemption enforces.
    redeemable: Math.max(0, Math.floor(
      Math.min(confirmed, blocksPaid * LOYALTY.POINTS_BLOCK_SIZE + deal) - Number(b.held_or_redeemed)
    )),
    ledger: ledger.rows,
    // voucher_code decrypted here too (2026-09-14, Qwikcilver UAT test #42:
    // "Card Number and Card PIN received as Spend API response should be
    // encrypted and stored" — this column held plaintext until now, the
    // one KYC-adjacent field the 2026-08-25 encryption pass missed since
    // it isn't technically KYC. Same decryptPII() used everywhere else;
    // legacy plaintext rows pass through unchanged, nothing to backfill.
    redemptions: redemptions.rows.map((r) => ({ ...r, voucher_code: decryptPII(r.voucher_code) })),
    // Block-ceiling status (2026-08-25): earning pauses at `ceiling` until
    // the platform fee for THIS block is paid — see creditSearchPoints/
    // creditClickPoints for the same formula enforced at credit time.
    blocksPaid,
    ceiling,
    atCeiling: earnedPoints >= ceiling,
    searchPointsToday: Number(searchToday.rows[0].today),
    // RBI KYC on file (see requestRedemption) — prefilled into the
    // redemption confirmation form, always re-shown/re-confirmed there.
    // Name is first/last (2026-08-25); the old single kyc_name column is
    // no longer read here. Columns are encrypted at rest (2026-08-25,
    // security review) — decrypted here, the one place this profile is
    // ever read back for display/prefill.
    storedKyc: m && (m.kyc_first_name || m.kyc_last_name || m.kyc_mobile || m.kyc_email || m.kyc_address)
      ? { firstName: decryptPII(m.kyc_first_name) || "", lastName: decryptPII(m.kyc_last_name) || "", mobile: decryptPII(m.kyc_mobile) || "", email: decryptPII(m.kyc_email) || "", address: decryptPII(m.kyc_address) || "", stateCode: decryptPII(m.kyc_state) || "" }
      : null,
  };
}

// Race-safe redemption: the balance check and the insert are ONE statement,
// so two concurrent requests cannot both pass a stale balance check. Returns
// true when the redemption was created.
//
// RBI mandate for gift vouchers issued in India (added 2026-08-25, name
// split into first/last the same day): every redemption stores a KYC
// snapshot (first name, last name, mobile, email, address) as it was shown
// and confirmed at that moment — kyc is required, validated by the caller
// (app/api/rewards/route.js) before this is called. The snapshot on the
// redemption row is the audit record of truth; the best-effort upsert into
// loyalty_members below is only the "on file" convenience copy used to
// prefill the confirmation form next time, and its failure must never fail
// the redemption itself.
//
// Encrypted at rest (2026-08-25, security review): every kyc_* value is
// encrypted here, once, before either write — both the redemption snapshot
// and the loyalty_members "on file" copy store ciphertext, never plaintext.
// Encrypting once and reusing the result (rather than calling encryptPII
// per column per query) also means both writes are byte-for-byte
// consistent for the same confirmation.
export async function requestRedemption(userId, points, voucherType, kyc) {
  const encFirstName = encryptPII(kyc.firstName);
  const encLastName = encryptPII(kyc.lastName);
  const encMobile = encryptPII(kyc.mobile);
  const encEmail = encryptPII(kyc.email);
  const encAddress = encryptPII(kyc.address);
  const encState = encryptPII(kyc.stateCode);
  await ensureKycStateColumn();

  // The platform fee is required BEFORE a voucher (2026-12-10). A voucher may
  // only come out of 250-point blocks that have been paid for: the lower of
  // (confirmed points) and (paid blocks x 250), less everything already held or
  // redeemed. Checking the balance alone was not enough — the first block is
  // free to EARN into, so a 250-point account could redeem without ever paying.
  const { rowCount } = await query(
    `INSERT INTO redemptions (user_id, points, voucher_type, kyc_first_name, kyc_last_name, kyc_mobile, kyc_email, kyc_address, kyc_confirmed_at, kyc_state)
     SELECT $1, $2::int, $3, $4, $5, $6, $7, $8, now(), $10
     WHERE LEAST(
       (SELECT COALESCE(SUM(points) FILTER (WHERE status = 'confirmed'), 0)
        FROM points_ledger WHERE user_id = $1),
       (SELECT COUNT(*) FROM user_checkpoints
        WHERE user_id = $1 AND kind = 'platform_fee' AND status = 'paid') * $9::int
       + (SELECT COALESCE(SUM(points), 0) FROM points_ledger WHERE user_id = $1 AND status = 'confirmed' AND source = 'deal')
     ) - COALESCE((SELECT SUM(points) FROM redemptions r
                   WHERE r.user_id = $1 AND r.status <> 'rejected'), 0) >= $2::int`,
    [userId, points, voucherType, encFirstName, encLastName, encMobile, encEmail, encAddress, LOYALTY.POINTS_BLOCK_SIZE, encState]
  );
  if (rowCount > 0) {
    query(
      `UPDATE loyalty_members
       SET kyc_first_name = $2, kyc_last_name = $3, kyc_mobile = $4, kyc_email = $5, kyc_address = $6, kyc_state = $7, kyc_updated_at = now()
       WHERE user_id = $1`,
      [userId, encFirstName, encLastName, encMobile, encEmail, encAddress, encState]
    ).catch((e) => console.error("KYC profile upsert failed (redemption already recorded):", e.message));
  }
  return rowCount > 0;
}

// The earning ceiling, as a SQL fragment reused by both credit functions
// below: (blocks already paid for + the one free block everyone starts
// with) × block size. Blocks paid = COUNT of 'platform_fee' checkpoints
// with status='paid' (see resolveCheckpoint / payPlatformFeeBlock) — a
// one-way ratchet, never re-locked once paid. A brand-new account with
// zero paid blocks gets a ceiling of exactly POINTS_BLOCK_SIZE (250): the
// first block is always free to EARN into, the fee is only ever required
// to cross OUT of a completed block.
const CEILING_SQL = `(
  COALESCE((SELECT COUNT(*) FROM user_checkpoints
            WHERE user_id = $1 AND kind = 'platform_fee' AND status = 'paid'), 0) + 1
) * $BLOCK_PARAM`;

// How many more points the user ($1) can be given before the next unpaid
// block boundary. Every credit is trimmed to this, so a balance lands exactly
// on 250, 500, … and nothing is added past it until that fee is paid. (Before
// 2026-12-13 a credit that would overshoot was dropped whole, which could
// leave a member just short of the mark and never asked to pay.)
const roomSql = (blockParam) => `(${CEILING_SQL.replace("$BLOCK_PARAM", blockParam)}
  - COALESCE((SELECT SUM(points) FROM points_ledger
              WHERE user_id = $1 AND status = 'confirmed' AND source <> 'deal'), 0))`;

// Credits search points to a REGISTERED user — every pick earns, up to the
// current block ceiling (2026-08-25: flat platform-fee model, no plan
// involved at all — see the LOYALTY.PLATFORM_FEE_INR comment in
// lib/constants.js). Earning simply pauses at each unpaid 250-point
// boundary for every account, with no exception. One ledger row per
// search (source='search', immediately confirmed — there's no network to
// wait for). The trailing SELECT reads the pre-insert snapshot, so the
// CTE's points are added back explicitly — also correctly reports 0
// earned (not the nominal rate) when the block boundary blocked the insert.
//
// A retry of a search whose answer never arrived (2026-12-18): such a search
// was never credited, because the points are added when the answer is built,
// yet the free retry used to earn nothing either, so a stalled first search
// could leave a new member with no points at all. A retry now credits once,
// unless the same question was already credited in the last 10 minutes, so
// chaining retries can never earn twice. queryKey ties the two attempts together.
export async function creditSearchPoints(userId, { queryKey = null, isRetry = false } = {}) {
  const per = LOYALTY.POINTS.SEARCH;
  const { rows } = await query(
    `WITH room AS (
       SELECT ${roomSql("$3")} AS remaining
     ),
     ins AS (
       INSERT INTO points_ledger (user_id, points, status, source, note)
       SELECT $1, LEAST($2::numeric, room.remaining), 'confirmed', 'search',
              'search pick' || CASE WHEN $5::text <> '' THEN ':' || $5::text ELSE '' END
       FROM room
       WHERE room.remaining > 0
         AND ($4::boolean = false OR NOT EXISTS (
           SELECT 1 FROM points_ledger
           WHERE user_id = $1 AND source = 'search' AND $5::text <> ''
             AND note = 'search pick:' || $5::text
             AND created_at > now() - interval '10 minutes'))
       RETURNING points
     )
     SELECT
       COALESCE((SELECT points FROM ins), 0) AS earned,
       (SELECT remaining FROM room) - COALESCE((SELECT points FROM ins), 0) <= 0 AS at_ceiling,
       ${CEILING_SQL.replace("$BLOCK_PARAM", "$3")} AS ceiling,
       COALESCE((SELECT SUM(points) FROM points_ledger
                 WHERE user_id = $1 AND source IN ('search', 'click')
                   AND created_at::date = (now() AT TIME ZONE 'utc')::date), 0)
       + COALESCE((SELECT points FROM ins), 0) AS today_total,
       COALESCE((SELECT SUM(points) FROM points_ledger
                 WHERE user_id = $1 AND status = 'confirmed' AND source <> 'deal'), 0)
       + COALESCE((SELECT points FROM ins), 0) AS total_points`,
    [userId, per, LOYALTY.POINTS_BLOCK_SIZE, isRetry === true, queryKey || ""]
  );
  const earned = Number(rows[0].earned);
  return {
    earned,
    todayTotal: Number(rows[0].today_total),
    total: Math.floor(Number(rows[0].total_points)),
    capped: earned === 0,
    atCeiling: rows[0].at_ceiling,
    ceiling: Number(rows[0].ceiling),
  };
}

// Credits click points when a signed-in user follows an affiliate link —
// the action closest to revenue earns the most. Still ONE credit per
// product per day (unchanged anti-gaming dedupe): the note carries
// listing+date and the WHERE makes repeat clicks on the same card a no-op,
// otherwise this would be a self-service points mint. Same block-ceiling
// rule as creditSearchPoints, no exceptions. Returns points credited (0 on
// either the dedupe path or the ceiling).
export async function creditClickPoints(userId, listingId) {
  const per = LOYALTY.POINTS.CLICK;
  const { rows } = await query(
    `INSERT INTO points_ledger (user_id, points, status, source, note, listing_id)
     SELECT $1, LEAST($2::numeric, room.remaining), 'confirmed', 'click', 'click:' || $3::int || ':' || (now() AT TIME ZONE 'utc')::date, $3::int
     FROM (SELECT ${roomSql("$4")} AS remaining) room
     WHERE room.remaining > 0
     AND NOT EXISTS (
       SELECT 1 FROM points_ledger
       WHERE user_id = $1 AND source = 'click'
         AND note = 'click:' || $3::int || ':' || (now() AT TIME ZONE 'utc')::date
     )
     RETURNING points`,
    [userId, per, listingId, LOYALTY.POINTS_BLOCK_SIZE]
  );
  return Number(rows[0]?.points || 0);
}

// --- vCommission purchase points (admin-attested, 2026-09) --------------
//
// Reintroduces purchase points, but sidesteps the exact problem that got
// them removed on 2026-08-25 (see the LOYALTY comment in lib/constants.js):
// instead of trusting vCommission's own never-verified automated
// conversions endpoint, a human admin reads vCommission's periodic
// purchase report and manually confirms each one here. The admin's
// confirmation IS the verification. Scope is deliberately narrow —
// vCommission (Shopsy/Myntra) only, admin-attested only.

// Lists network_clicks rows for the admin panel — vCommission only,
// newest first, optionally scoped to a date range (how the admin actually
// works: cross-referencing vCommission's own report by date). `eligible`
// mirrors the exact join rule the disabled syncLoyaltyLedger() used: the
// click's identity must be a real loyalty member, and the click must have
// happened at/after they joined — a guest click or a click that predates
// opt-in can never earn points, no matter what commission is entered.
export async function getVcommissionClicksForAdmin({ limit = 50, offset = 0, from, to } = {}) {
  const conditions = [`c.network = 'vCommission'`];
  const params = [];
  if (from) { params.push(from); conditions.push(`c.created_at >= $${params.length}`); }
  if (to) { params.push(to); conditions.push(`c.created_at < $${params.length}`); }
  const where = conditions.join(" AND ");

  const listParams = [...params, limit, offset];
  const limitIdx = listParams.length - 1;
  const offsetIdx = listParams.length;
  const { rows } = await query(
    `SELECT c.id, c.click_id, c.identity, c.created_at, c.commission, c.currency,
            c.listing_id, l.product, l.brand, l.merchant_domain,
            (m.user_id IS NOT NULL AND c.created_at >= m.consented_at) AS eligible,
            pl.points AS credited_points
     FROM network_clicks c
     LEFT JOIN listings l ON l.id = c.listing_id
     LEFT JOIN loyalty_members m ON m.user_id = c.identity
     LEFT JOIN points_ledger pl ON pl.click_id = c.click_id AND pl.source = 'purchase'
     WHERE ${where}
     ORDER BY c.created_at DESC
     LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
    listParams
  );

  const { rows: countRows } = await query(
    `SELECT COUNT(*) AS total FROM network_clicks c WHERE ${where}`,
    params
  );

  return { clicks: rows, total: Number(countRows[0].total) };
}

// The actual credit. Idempotent on click_id (ON CONFLICT DO UPDATE): an
// admin correcting a previously-entered commission updates the same ledger
// row rather than creating a second one. Also records the commission onto
// the network_clicks row itself via updateClickConversion, so the existing
// revenue reporting (getRevenueSummary/getProductPerformance, both read
// network_clicks.commission) reflects vCommission's admin-confirmed
// purchases too, not just the points side.
//
// The `existing` CTE is the subtle correctness detail: when EDITING an
// already-credited row, the ceiling check must subtract what that row
// PREVIOUSLY contributed before re-checking against the new total — the
// same points shouldn't count twice against the ceiling just because a
// correction touched them.
export async function creditVcommissionPurchasePoints({ clickId, commissionInr }) {
  const rate = LOYALTY.VCOMMISSION_PURCHASE_POINTS_RATE;
  const points = Math.round(Number(commissionInr) * rate);

  await updateClickConversion({
    clickId,
    status: "approved",
    orderValue: null,
    commission: commissionInr,
    currency: "INR",
    transactionId: null,
  });

  const { rows } = await query(
    `WITH click AS (
       SELECT c.identity, c.listing_id FROM network_clicks c
       JOIN loyalty_members m ON m.user_id = c.identity AND c.created_at >= m.consented_at
       WHERE c.click_id = $1 AND c.network = 'vCommission'
     ),
     existing AS (
       SELECT points FROM points_ledger WHERE click_id = $1
     ),
     upsert AS (
       INSERT INTO points_ledger (user_id, click_id, points, status, commission, currency, network, listing_id, source, note)
       SELECT click.identity, $1, $3, 'confirmed', $2, 'INR', 'vCommission', click.listing_id, 'purchase', 'vCommission purchase, admin-confirmed'
       FROM click
       WHERE (
         COALESCE((SELECT SUM(points) FROM points_ledger WHERE user_id = click.identity AND status = 'confirmed' AND source <> 'deal'), 0)
         - COALESCE((SELECT points FROM existing), 0)
         + $3
       ) <= (
         COALESCE((SELECT COUNT(*) FROM user_checkpoints
                   WHERE user_id = click.identity AND kind = 'platform_fee' AND status = 'paid'), 0) + 1
       ) * $4
       ON CONFLICT (click_id) DO UPDATE SET
         points = EXCLUDED.points, commission = EXCLUDED.commission, currency = EXCLUDED.currency,
         listing_id = EXCLUDED.listing_id, updated_at = now()
       RETURNING points, user_id
     )
     SELECT points, user_id FROM upsert`,
    [clickId, commissionInr, points, LOYALTY.POINTS_BLOCK_SIZE]
  );

  if (!rows.length) {
    return {
      ok: false,
      reason: "Not eligible — this click isn't from a registered rewards member (or predates their opt-in), or crediting would exceed their current points-block ceiling.",
    };
  }
  return { ok: true, points: Number(rows[0].points), userId: rows[0].user_id };
}

// --- Referral programme (2026-09-12) -------------------------------------
//
// A registered user shares their own link via their own WhatsApp — we
// never send anything ourselves, never see the friend's phone number (see
// app/api/referrals/route.js). Each CONFIRMED new registration earns the
// referrer REFERRALS.POINTS_PER_REFERRAL points, capped at
// REFERRALS.MAX_REFERRALS for life.

// Lazily generates a short, permanent referral code on first need — never
// regenerated once created, same "create once" precedent as
// lib/guestId.js's cookie. Collision retry is cheap insurance at 8 hex
// chars (32 bits), not a realistic concern at this scale.
export async function getOrCreateReferralCode(userId) {
  const { rows } = await query(`SELECT code FROM referral_codes WHERE user_id = $1`, [userId]);
  if (rows.length) return rows[0].code;
  for (let i = 0; i < 5; i++) {
    const code = newToken(4);
    try {
      await query(`INSERT INTO referral_codes (user_id, code) VALUES ($1, $2)`, [userId, code]);
      return code;
    } catch (err) {
      if (err.code === "23505") continue; // code collision — retry with a fresh one
      throw err;
    }
  }
  throw new Error("Could not generate a referral code");
}

// Cheap existence check for the /r/[code] landing route — no need to
// resolve the actual referrer here, that only matters at confirm time.
export async function referralCodeExists(code) {
  if (!code) return false;
  const { rows } = await query(`SELECT 1 FROM referral_codes WHERE code = $1`, [code]);
  return rows.length > 0;
}

// Everything the Referrals tab shows: the share link's code, how many
// successful referrals so far (and whether the cap is reached), total
// points earned from referrals specifically, and a lightweight history —
// dates only, the referred person's identity is never surfaced to the
// referrer.
export async function getReferralsSummary(userId) {
  const code = await getOrCreateReferralCode(userId);
  const { rows } = await query(
    `SELECT points, created_at FROM referrals WHERE referrer_user_id = $1 ORDER BY created_at DESC`,
    [userId]
  );
  const referralsMade = rows.length;
  const pointsEarned = rows.reduce((sum, r) => sum + Number(r.points), 0);
  return {
    code,
    referralsMade,
    maxReferrals: REFERRALS.MAX_REFERRALS,
    capped: referralsMade >= REFERRALS.MAX_REFERRALS,
    pointsEarned,
    pointsPerReferral: REFERRALS.POINTS_PER_REFERRAL,
    history: rows.map((r) => ({ points: Number(r.points), createdAt: r.created_at })),
  };
}

// The actual credit. Idempotent on referred_user_id (a UNIQUE constraint on
// `referrals`) — a person can complete exactly one successful referral,
// ever, no matter how many times a confirm attempt fires (reloads,
// retries). Self-referral and the per-referrer cap are both enforced in
// the same atomic statement as the insert, not as separate pre-checks, so
// there's no race between checking and inserting.
export async function confirmReferral({ referredUserId, code }) {
  const points = REFERRALS.POINTS_PER_REFERRAL;
  const { rows } = await query(
    `WITH ref AS (
       SELECT user_id FROM referral_codes WHERE code = $2
     ),
     capcheck AS (
       SELECT COUNT(*) AS n FROM referrals WHERE referrer_user_id = (SELECT user_id FROM ref)
     ),
     ins AS (
       INSERT INTO referrals (referrer_user_id, referred_user_id, code, points)
       SELECT ref.user_id, $1, $2, $3
       FROM ref
       WHERE ref.user_id IS NOT NULL
         AND ref.user_id != $1
         AND (SELECT n FROM capcheck) < $4
       ON CONFLICT (referred_user_id) DO NOTHING
       RETURNING referrer_user_id
     )
     SELECT referrer_user_id FROM ins`,
    [referredUserId, code, points, REFERRALS.MAX_REFERRALS]
  );
  if (!rows.length) return { ok: false };

  const referrerUserId = rows[0].referrer_user_id;
  // Same block-ceiling gate as creditSearchPoints/creditVcommissionPurchasePoints
  // — referral points are just another confirmed source, no exception.
  await query(
    `INSERT INTO points_ledger (user_id, points, status, source, note)
     SELECT $1, LEAST($2::numeric, room.remaining), 'confirmed', 'referral', 'referral:' || $3
     FROM (SELECT ${roomSql("$4")} AS remaining) room
     WHERE room.remaining > 0`,
    [referrerUserId, points, referredUserId, LOYALTY.POINTS_BLOCK_SIZE]
  );
  // Best-effort — a referrer's points must be visible/redeemable even if
  // they never separately clicked "Join"; failure here must never undo
  // the referral credit above.
  try { await joinLoyalty(referrerUserId); } catch (err) { console.error("joinLoyalty on referral failed:", err.message); }

  return { ok: true, referrerUserId, points };
}

// Admin report: platform-wide referral activity.
export async function getReferralsReport() {
  const [totals, topReferrers] = await Promise.all([
    query(
      `SELECT COUNT(*) AS total_referrals,
              COALESCE(SUM(points), 0) AS total_points,
              COUNT(DISTINCT referrer_user_id) AS unique_referrers
       FROM referrals`
    ),
    query(
      `SELECT referrer_user_id, COUNT(*) AS referrals, SUM(points) AS points, MAX(created_at) AS last_referral_at
       FROM referrals
       GROUP BY referrer_user_id
       ORDER BY referrals DESC, points DESC
       LIMIT 50`
    ),
  ]);
  return {
    totalReferrals: Number(totals.rows[0].total_referrals),
    totalPoints: Number(totals.rows[0].total_points),
    uniqueReferrers: Number(totals.rows[0].unique_referrers),
    topReferrers: topReferrers.rows.map((r) => ({
      referrerUserId: r.referrer_user_id,
      referrals: Number(r.referrals),
      points: Number(r.points),
      lastReferralAt: r.last_referral_at,
    })),
  };
}

// The status the Rewards UI and the homepage banner need: current
// confirmed total, the ceiling it's up against, whether earning is
// currently paused at that ceiling, and how many blocks have been paid
// for in total (informational).
export async function getPointsBlockStatus(userId) {
  const { rows } = await query(
    `SELECT
       COALESCE((SELECT SUM(points) FROM points_ledger WHERE user_id = $1 AND status = 'confirmed' AND source <> 'deal'), 0) AS confirmed,
       COALESCE((SELECT COUNT(*) FROM user_checkpoints
                 WHERE user_id = $1 AND kind = 'platform_fee' AND status = 'paid'), 0) AS blocks_paid`,
    [userId]
  );
  const confirmed = Number(rows[0].confirmed);
  const blocksPaid = Number(rows[0].blocks_paid);
  const ceiling = (blocksPaid + 1) * LOYALTY.POINTS_BLOCK_SIZE;
  return {
    confirmed,
    blocksPaid,
    ceiling,
    atCeiling: confirmed >= ceiling,
    nextBlockCeiling: ceiling + LOYALTY.POINTS_BLOCK_SIZE,
  };
}

// Records a successful ₹PLATFORM_FEE_INR payment — called from the
// Razorpay webhook on payment_link.paid for a "platform_fee" note. Reuses
// resolveCheckpoint's existing (user, kind, block_number) shape (kind=
// 'platform_fee' rather than the old 'search') — block_number auto-
// increments per user, which is exactly "how many blocks has this account
// paid for", so getPointsBlockStatus's COUNT above needs no separate
// counter column. Idempotent the same way resolveCheckpoint always was:
// a webhook retry just fails the UNIQUE(user_id, kind, block_number)
// constraint on an already-recorded block and no-ops.
export async function payPlatformFeeBlock(userId) {
  return resolveCheckpoint(userId, "platform_fee", "paid");
}

// Guest points are VIRTUAL — computed live from today's activity under the
// guest cookie identity, never stored, gone at midnight by construction.
// Search and click only (2026-08-25: purchase points removed from the
// platform entirely, see the LOYALTY.POINTS comment in lib/constants.js —
// this was also the ONE place a guest's purchase activity was ever looked
// at, so removing it means guest point calculation no longer touches
// conversion data at all).
export async function getGuestDaySummary(guestIdentity) {
  const { rows } = await query(
    `SELECT
       COALESCE((SELECT SUM(search_count) FROM usage_daily
                 WHERE identity = $1 AND day = (now() AT TIME ZONE 'utc')::date), 0) AS searches,
       COALESCE((SELECT COUNT(DISTINCT listing_id) FROM network_clicks
                 WHERE identity = $1 AND listing_id IS NOT NULL
                   AND created_at::date = (now() AT TIME ZONE 'utc')::date), 0) AS clicks`,
    [guestIdentity]
  );
  const r = rows[0];
  const searches = Number(r.searches);
  const clicks = Number(r.clicks);
  const total = searches * LOYALTY.POINTS.GUEST_PER_PICK + clicks * LOYALTY.POINTS.CLICK;
  return { searches, clicks, total };
}

// Convenience wrapper for the common case (most callers just want today's
// total, e.g. the header chip and the post-search banner).
export async function getGuestDayPoints(guestIdentity) {
  return (await getGuestDaySummary(guestIdentity)).total;
}

// The registration hook: a newly signed-in user carries their old guest
// cookie, so TODAY's guest points (search and click) convert into real
// ledger points, once, per source. The note carries the date, and the
// WHERE makes each claim idempotent — re-calls the same day insert nothing
// more.
export async function claimGuestDayPoints(userId, guestIdentity) {
  if (!guestIdentity) return 0;
  const summary = await getGuestDaySummary(guestIdentity);
  if (summary.total <= 0) return 0;

  const claimOne = async (source, points) => {
    if (points <= 0) return 0;
    const { rows } = await query(
      `INSERT INTO points_ledger (user_id, points, status, source, note)
       SELECT $1, LEAST($2::numeric, room.remaining), 'confirmed', $3, 'guest day claim ' || (now() AT TIME ZONE 'utc')::date
       FROM (SELECT ${roomSql("$4")} AS remaining) room
       WHERE room.remaining > 0
       AND NOT EXISTS (
         SELECT 1 FROM points_ledger
         WHERE user_id = $1 AND source = $3
           AND note = 'guest day claim ' || (now() AT TIME ZONE 'utc')::date
       )
       RETURNING points`,
      [userId, points, source, LOYALTY.POINTS_BLOCK_SIZE]
    );
    return Number(rows[0]?.points || 0);
  };

  // One after the other: each claim must see the room left by the one before.
  const search = await claimOne("search", summary.searches * LOYALTY.POINTS.GUEST_PER_PICK);
  const click = await claimOne("click", summary.clicks * LOYALTY.POINTS.CLICK);
  return search + click;
}

// Internal rewards report for the Reports tab and export: issuance by
// source, outstanding liability (confirmed minus redeemed — the number the
// business owes), and redemption totals by voucher brand. The provider-side
// (Woohoo/Qwikcilver) report comes from their dashboard once integrated;
// this internal view is the ground truth for reconciliation either way.
export async function getRewardsReport() {
  const [issuance, liability, byVoucher, feePayments, atCeiling, dailyIssuance] = await Promise.all([
    query(
      `SELECT source, status, COUNT(*) AS entries, COALESCE(SUM(points), 0) AS points
       FROM points_ledger GROUP BY source, status ORDER BY source, status`
    ),
    query(
      `SELECT
         COALESCE((SELECT SUM(points) FROM points_ledger WHERE status = 'confirmed'), 0)
       - COALESCE((SELECT SUM(points) FROM redemptions WHERE status <> 'rejected'), 0) AS outstanding,
         (SELECT COUNT(DISTINCT user_id) FROM loyalty_members) AS members`
    ),
    query(
      `SELECT voucher_type, status, COUNT(*) AS redemptions, COALESCE(SUM(points), 0) AS points_value
       FROM redemptions GROUP BY voucher_type, status ORDER BY points_value DESC`
    ),
    // Platform fee payments (2026-08-25: flat model, no plan tier) — every
    // paid block is one 'platform_fee' checkpoint, so a straight count
    // times the fee is exactly the real revenue this mechanism has
    // generated, reconcilable against Razorpay's own records.
    query(
      `SELECT COUNT(*) AS blocks_paid
       FROM user_checkpoints WHERE kind = 'platform_fee' AND status = 'paid'`
    ),
    // Members currently AT their ceiling — earning paused, a platform-fee
    // payment away from their next voucher. This is who the "you've
    // reached 250 points" banner is showing to right now; high and
    // growing without matching payment volume is the signal the fee or
    // the framing needs a look.
    query(
      `SELECT COUNT(*) AS members FROM (
         SELECT pl.user_id
         FROM points_ledger pl
         JOIN loyalty_members m ON m.user_id = pl.user_id
         GROUP BY pl.user_id
         HAVING COALESCE(SUM(pl.points) FILTER (WHERE pl.status = 'confirmed' AND pl.source <> 'deal'), 0) >=
                (COALESCE((SELECT COUNT(*) FROM user_checkpoints uc
                           WHERE uc.user_id = pl.user_id AND uc.kind = 'platform_fee' AND uc.status = 'paid'), 0) + 1) * $1
       ) at_ceiling`,
      [LOYALTY.POINTS_BLOCK_SIZE]
    ),
    // Daily issuance trend, last 30 days — same shape as the platform-wide
    // daily trend elsewhere in reporting, scoped to points.
    query(
      `SELECT created_at::date AS day, source, COALESCE(SUM(points), 0) AS points, COUNT(*) AS entries
       FROM points_ledger
       WHERE created_at >= now() - interval '30 days'
       GROUP BY 1, 2 ORDER BY 1, 2`
    ),
  ]);
  const feedback = await query(
    `SELECT kind, block_number, status, feedback, created_at, LEFT(user_id, 14) AS user_prefix
     FROM user_checkpoints WHERE feedback IS NOT NULL
     ORDER BY created_at DESC LIMIT 15`
  );
  return {
    issuance: issuance.rows,
    outstandingPoints: Number(liability.rows[0].outstanding),
    members: Number(liability.rows[0].members),
    platformFeeBlocksPaid: Number(feePayments.rows[0]?.blocks_paid || 0),
    platformFeeRevenue: Number(feePayments.rows[0]?.blocks_paid || 0) * LOYALTY.PLATFORM_FEE_INR,
    membersAtCeiling: Number(atCeiling.rows[0]?.members || 0),
    dailyIssuance: dailyIssuance.rows,
    byVoucher: byVoucher.rows,
    feedback: feedback.rows,
  };
}

// REMOVED (2026-08-25): getLifecycleStatus implemented the Plus-only
// query-cycle gate (25 queries with no purchase → Increase Usage). Both
// the plan tier and the Increase Usage mechanism it protected are gone —
// see LOYALTY.PLATFORM_FEE_INR in lib/constants.js. Research access is no
// longer gated at the query level for anyone, ever; the only remaining
// lever in the whole rewards system is whether NEW POINTS keep
// accumulating (creditSearchPoints/creditClickPoints's block ceiling),
// which never touches search access itself. Callers updated: the click
// gate in app/out/[listingId]/route.js and the search gate in
// app/api/research/route.js both no longer call this.

// The one thing worth carrying over from the old lifecycle engine: IP-level
// fair-use limits still exempt anyone with a real payment or purchase
// history (shared carrier IPs must never punish a paying customer). Used
// by both the search gate (app/api/research/route.js) and the click gate
// (app/out/[listingId]/route.js).
export async function hasPaymentCredit(identity) {
  const { rows } = await query(
    `SELECT
       (EXISTS(SELECT 1 FROM user_checkpoints WHERE user_id = $1 AND kind = 'platform_fee' AND status = 'paid')
        OR EXISTS(SELECT 1 FROM network_clicks WHERE identity = $1 AND conversion_status = 'approved')) AS has_credit`,
    [identity]
  );
  return rows[0]?.has_credit === true;
}

// Atomic quota check-and-consume: ONE statement replaces the old
// read-then-increment pair, which the code itself flagged as non-atomic
// (two simultaneous requests at the limit could both slip through). The
// ON CONFLICT ... WHERE only increments while under the limit, so a
// blocked request returns no row and consumes nothing.
export async function checkAndConsumeQuota(identity, limit) {
  const { rows, rowCount } = await query(
    `INSERT INTO usage_daily (identity, day, search_count)
     VALUES ($1, (now() AT TIME ZONE 'utc')::date, 1)
     ON CONFLICT (identity, day) DO UPDATE
       SET search_count = usage_daily.search_count + 1
       WHERE usage_daily.search_count < $2
     RETURNING search_count`,
    [identity, limit]
  );
  return { allowed: rowCount > 0, used: rows[0]?.search_count ?? limit };
}

// Gives back one pick spent on a search that failed before it could deliver
// an answer (see lib/retryTicket.js). Never goes below zero.
export async function refundQuota(identity) {
  await query(
    `UPDATE usage_daily SET search_count = GREATEST(search_count - 1, 0)
     WHERE identity = $1 AND day = (now() AT TIME ZONE 'utc')::date`,
    [identity]
  );
}

// Everything the header (and now the homepage rewards banner) needs in ONE
// query: plan, today's picks, the points balance, and the raw confirmed
// total (added 2026-08-25 — distinct from "balance", which subtracts
// redemptions; the homepage nudge needs the raw total against the 250-point
// ceiling, not what's left to spend). Guest day-points need no separate
// query at all — they're computed live, see getGuestDayPoints.
export async function getHeaderSnapshot(identity, userId) {
  const { rows } = await query(
    `SELECT
       COALESCE((SELECT search_count FROM usage_daily
                 WHERE identity = $1 AND day = (now() AT TIME ZONE 'utc')::date), 0) AS used,
       COALESCE((SELECT SUM(points) FROM points_ledger
                 WHERE user_id = $2 AND status = 'confirmed' AND source <> 'deal'), 0) AS confirmed,
       COALESCE((SELECT SUM(points) FROM points_ledger
                 WHERE user_id = $2 AND status = 'confirmed'), 0)
       - COALESCE((SELECT SUM(points) FROM redemptions
                   WHERE user_id = $2 AND status <> 'rejected'), 0) AS balance,
       COALESCE((SELECT SUM(points) FROM points_ledger
                 WHERE user_id = $2 AND status = 'pending'), 0) AS pending,
       COALESCE((SELECT COUNT(*) FROM user_checkpoints
                 WHERE user_id = $2 AND kind = 'platform_fee' AND status = 'paid'), 0) AS blocks_paid,
       (SELECT json_build_object('id', id, 'voucherType', voucher_type, 'points', points)
        FROM redemptions
        WHERE user_id = $2 AND status = 'fulfilled' AND fulfilled_at > now() - interval '30 days'
        ORDER BY fulfilled_at DESC LIMIT 1) AS voucher_ready`,
    [identity, userId || null]
  );
  const r = rows[0];
  const confirmed = Math.floor(Number(r.confirmed));
  const blocksPaid = Number(r.blocks_paid);
  const ceiling = (blocksPaid + 1) * LOYALTY.POINTS_BLOCK_SIZE;
  return {
    used: Number(r.used),
    totalPoints: confirmed,
    balance: Math.max(0, Math.floor(Number(r.balance))),
    pending: Math.floor(Number(r.pending)),
    ceiling,
    atCeiling: confirmed >= ceiling,
    // Latest voucher issued in the last 30 days, for the home page notice.
    voucherReady: r.voucher_ready || null,
  };
}

// --- IP-level fair use (hashed, rolling window) ------------------------------
// SECURITY (2026-08-25 review): a hardcoded salt makes this claim false —
// IPv4 is only ~4.3 billion addresses, and SHA-256 is fast enough that
// anyone with DB read access and knowledge of a PUBLIC, in-source salt can
// precompute a full rainbow table and reverse every ip_hash in minutes,
// which is exactly what the Privacy Policy (§6B) promises can't happen.
// IP_HASH_SALT MUST be set in Vercel (a long random value, e.g.
// `openssl rand -hex 32`) for that promise to actually hold — the
// hardcoded fallback below only exists so a missing env var degrades to
// today's (weak) behavior instead of crashing every search request.
const IP_SALT = process.env.IP_HASH_SALT || "sllm-ip-fairuse-v1";

export function hashIp(ip) {
  if (!ip) return null;
  return crypto.createHash("sha256").update(IP_SALT + String(ip)).digest("hex").slice(0, 32);
}

export async function recordIpActivity(ipHash, kind) {
  if (!ipHash) return;
  const col = kind === "click" ? "clicks" : "searches";
  await query(
    `INSERT INTO ip_activity (ip_hash, day, ${col}) VALUES ($1, (now() AT TIME ZONE 'utc')::date, 1)
     ON CONFLICT (ip_hash, day) DO UPDATE SET ${col} = ip_activity.${col} + 1`,
    [ipHash]
  );
}

// Record this hit AND return the rolling-window totals in one round trip.
// The data-modifying CTE always executes (Postgres guarantees this even
// when its output isn't read); the SELECT sees the pre-insert snapshot, so
// the window total lags by exactly this request — immaterial against
// thresholds in the hundreds, and worth one saved operation per search.
export async function recordAndCheckIp(ipHash, kind) {
  if (!ipHash) return { searchGated: false, clickGated: false };
  const col = kind === "click" ? "clicks" : "searches";
  const { rows } = await query(
    `WITH bump AS (
       INSERT INTO ip_activity (ip_hash, day, ${col})
       VALUES ($1, (now() AT TIME ZONE 'utc')::date, 1)
       ON CONFLICT (ip_hash, day) DO UPDATE SET ${col} = ip_activity.${col} + 1
       RETURNING 1
     )
     SELECT COALESCE(SUM(searches), 0) AS s, COALESCE(SUM(clicks), 0) AS c
     FROM ip_activity
     WHERE ip_hash = $1 AND day >= (now() AT TIME ZONE 'utc')::date - $2::int`,
    [ipHash, LOYALTY.IP_GATE.windowDays]
  );
  return {
    searchGated: Number(rows[0].s) >= LOYALTY.IP_GATE.searches,
    clickGated: Number(rows[0].c) >= LOYALTY.IP_GATE.clicks,
  };
}

// --- Customer identity, decoupled from Clerk (2026-09-22) ---------------
//
// See schema.sql's own comment on user_identities/phone_otp_sends for the
// full story. Same salted-SHA-256 pattern as hashIp above, deliberately its own
// salt (PHONE_HASH_SALT) — a phone number space is far smaller than IPv4
// and much more sensitive, so this MUST be set in Vercel (a long random
// value) for the "hash, never store the raw number for lookup" promise to
// actually hold. The hardcoded fallback only exists so a missing env var
// degrades to a (weak) default instead of crashing every auth request.
const PHONE_SALT = process.env.PHONE_HASH_SALT || "sllm-phone-identity-v1";

export function hashPhone(phone) {
  if (!phone) return null;
  const digits = String(phone).replace(/\D/g, "").slice(-10); // normalize, same convention as isAdminPhone
  if (!digits) return null;
  return crypto.createHash("sha256").update(PHONE_SALT + digits).digest("hex");
}

// 2026-09-27: OTP generation/storage/verification moved to MSG91's own
// OTP Verification API (lib/phoneAuth.js calls control.msg91.com/api/v5/
// otp + /otp/verify directly) — we no longer hash or store the code
// ourselves. This function is now only a send-COOLDOWN log: refuses a
// new OTP send within OTP_RESEND_COOLDOWN_MS of the last one for this
// phone, so a button mash (or a malicious script) can't run up real
// MSG91 SMS charges, independent of whatever retry limit MSG91 itself
// enforces. See schema.sql's phone_otp_sends comment for the full story.
const OTP_RESEND_COOLDOWN_MS = 45_000;

export async function checkOtpSendCooldown(phoneHash) {
  const { rows: recent } = await query(
    `SELECT created_at FROM phone_otp_sends WHERE phone_hash = $1 ORDER BY created_at DESC LIMIT 1`,
    [phoneHash]
  );
  if (recent.length && Date.now() - new Date(recent[0].created_at).getTime() < OTP_RESEND_COOLDOWN_MS) {
    return { ok: false, reason: "Please wait before requesting another code." };
  }
  await query(`INSERT INTO phone_otp_sends (phone_hash) VALUES ($1)`, [phoneHash]);
  return { ok: true };
}

export async function getUserIdentityByPhoneHash(phoneHash) {
  const { rows } = await query(`SELECT clerk_user_id FROM user_identities WHERE phone_hash = $1`, [phoneHash]);
  return rows[0]?.clerk_user_id || null;
}

export async function createUserIdentity(clerkUserId, phone) {
  await query(
    `INSERT INTO user_identities (clerk_user_id, phone_encrypted, phone_hash)
     VALUES ($1, $2, $3)
     ON CONFLICT (clerk_user_id) DO NOTHING`,
    [clerkUserId, encryptPII(phone), hashPhone(phone)]
  );
}

// Display/convenience only (account drawer, KYC form prefill, admin report
// labels) — never used for anything security-relevant, which always goes
// through hashPhone()/user_identities lookups instead.
export async function getDecryptedPhoneForUser(clerkUserId) {
  if (!clerkUserId) return null;
  const { rows } = await query(`SELECT phone_encrypted FROM user_identities WHERE clerk_user_id = $1`, [clerkUserId]);
  return rows[0] ? decryptPII(rows[0].phone_encrypted) : null;
}

// --- DPDP data-principal requests (access/correction/erasure) ----------
// See schema.sql's privacy_requests comment for the full story — a
// tracked, self-service version of Privacy Policy section 8's rights.

// "access" no longer goes through this pending-request path at all — a
// copy of your own data is safe to hand over instantly and automatically
// (app/api/privacy-request/export/route.js, scoped to the signed-in
// user's own id), so there's nothing for an admin to review or fulfil.
// Only "delete" needs a human: it's destructive/irreversible and touches
// rows across several tables, so it stays a real reviewed request.
const PRIVACY_REQUEST_TYPES = ["delete"];

// One pending request of a given type at a time per user — resubmitting
// while one is already open would just create duplicate admin work.
export async function createPrivacyRequest(clerkUserId, requestType) {
  if (!clerkUserId) return { ok: false, reason: "Not signed in." };
  if (!PRIVACY_REQUEST_TYPES.includes(requestType)) return { ok: false, reason: "Unknown request type." };
  const { rows: existing } = await query(
    `SELECT id FROM privacy_requests WHERE clerk_user_id = $1 AND request_type = $2 AND status = 'pending'`,
    [clerkUserId, requestType]
  );
  if (existing.length) return { ok: false, reason: "You already have a request of this type pending." };
  await query(
    `INSERT INTO privacy_requests (clerk_user_id, request_type) VALUES ($1, $2)`,
    [clerkUserId, requestType]
  );
  return { ok: true };
}

// Logs the audit trail for a self-service download (app/api/privacy-
// request/export/route.js) — already fulfilled the moment it's written,
// since the file was just handed to the user directly.
export async function logFulfilledAccessRequest(clerkUserId) {
  if (!clerkUserId) return;
  await query(
    `INSERT INTO privacy_requests (clerk_user_id, request_type, status, resolved_at)
     VALUES ($1, 'access', 'fulfilled', now())`,
    [clerkUserId]
  );
}

export async function getPrivacyRequestsForUser(clerkUserId) {
  if (!clerkUserId) return [];
  const { rows } = await query(
    `SELECT id, request_type, status, created_at, resolved_at FROM privacy_requests
     WHERE clerk_user_id = $1 ORDER BY created_at DESC LIMIT 20`,
    [clerkUserId]
  );
  return rows;
}

// Admin-facing: every non-resolved request first, then recent resolved
// ones for context — not paginated, this platform's whole user base is
// small enough that a flat list is the right amount of UI.
export async function getAllPrivacyRequests() {
  const { rows } = await query(
    `SELECT id, clerk_user_id, request_type, status, note, created_at, resolved_at
     FROM privacy_requests
     ORDER BY (status = 'pending') DESC, created_at DESC LIMIT 200`
  );
  return rows;
}

export async function resolvePrivacyRequest(id, status, note = null) {
  if (!["fulfilled", "rejected"].includes(status)) return { ok: false, reason: "Invalid status." };
  await query(
    `UPDATE privacy_requests SET status = $2, note = $3, resolved_at = now() WHERE id = $1`,
    [id, status, note]
  );
  return { ok: true };
}

// --- Promotional/marketing consent (2026-09-29) -------------------------
// See schema.sql's marketing_consent comment for the full story — kept
// entirely separate from the mandatory account-use consent gate, and
// separate from privacy_requests above (this isn't a request/response
// flow, it's a standing on/off preference).

// sms_asked_at (2026-12-14) records that a member has been asked about SMS,
// whatever they answered, so they are asked only once. Created on first use.
let smsAskedReady = null;
function ensureSmsAskedColumn() {
  if (!smsAskedReady) {
    smsAskedReady = query(
      `CREATE TABLE IF NOT EXISTS marketing_consent (
         clerk_user_id TEXT PRIMARY KEY,
         sms_consent BOOLEAN NOT NULL DEFAULT false,
         sms_consent_at TIMESTAMPTZ,
         email_consent BOOLEAN NOT NULL DEFAULT false,
         email_consent_at TIMESTAMPTZ,
         marketing_email_encrypted TEXT,
         updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
       );
       ALTER TABLE marketing_consent ENABLE ROW LEVEL SECURITY;
       ALTER TABLE marketing_consent ADD COLUMN IF NOT EXISTS sms_asked_at TIMESTAMPTZ;
       ALTER TABLE marketing_consent ADD COLUMN IF NOT EXISTS whatsapp_consent BOOLEAN NOT NULL DEFAULT false;
       ALTER TABLE marketing_consent ADD COLUMN IF NOT EXISTS whatsapp_consent_at TIMESTAMPTZ;
       ALTER TABLE marketing_consent ADD COLUMN IF NOT EXISTS whatsapp_asked_at TIMESTAMPTZ;
       ALTER TABLE marketing_consent ADD COLUMN IF NOT EXISTS marketing_reasks INT NOT NULL DEFAULT 0;`
    ).catch((err) => {
      smsAskedReady = null; // try again next time
      throw err;
    });
  }
  return smsAskedReady;
}

// The member saw the question at sign-up (it names SMS and WhatsApp) and did not opt in.
export async function markSmsAsked(clerkUserId) {
  if (!clerkUserId) return;
  await ensureSmsAskedColumn();
  await query(
    `INSERT INTO marketing_consent (clerk_user_id, sms_asked_at, whatsapp_asked_at) VALUES ($1, now(), now())
     ON CONFLICT (clerk_user_id) DO UPDATE SET sms_asked_at = COALESCE(marketing_consent.sms_asked_at, now()),
       whatsapp_asked_at = COALESCE(marketing_consent.whatsapp_asked_at, now())`,
    [clerkUserId]
  );
}

export async function getMarketingConsent(clerkUserId) {
  if (!clerkUserId) return { smsConsent: false, smsAsked: false, whatsappConsent: false, whatsappAsked: false, askNow: [], emailConsent: false, marketingEmail: null };
  await ensureSmsAskedColumn();
  const { rows } = await query(
    `SELECT sms_consent, sms_consent_at, sms_asked_at, whatsapp_consent, whatsapp_asked_at,
            whatsapp_consent_at, marketing_reasks, email_consent, marketing_email_encrypted
     FROM marketing_consent WHERE clerk_user_id = $1`,
    [clerkUserId]
  );
  const r = rows[0];
  return {
    smsConsent: r?.sms_consent === true,
    smsAsked: Boolean(r?.sms_asked_at || r?.sms_consent || r?.sms_consent_at),
    whatsappConsent: r?.whatsapp_consent === true,
    whatsappAsked: Boolean(r?.whatsapp_asked_at),
    askNow: promptChannels(r),
    emailConsent: r?.email_consent === true,
    marketingEmail: r?.marketing_email_encrypted ? decryptPII(r.marketing_email_encrypted) : null,
  };
}

// Which of SMS / WhatsApp the app may ask about now (2026-12-26). Asked the
// first time; after a "no", again no sooner than 30 days later and at most twice
// more, so it never becomes nagging. A channel the member switched off after
// having it on is never asked about again.
const REASK_AFTER_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_REASKS = 2;
function promptChannels(r, now = Date.now()) {
  const open = ["sms", "whatsapp"].filter((c) => r?.[`${c}_consent`] !== true && !r?.[`${c}_consent_at`]);
  if (!open.length) return [];
  const answered = [r?.sms_asked_at, r?.whatsapp_asked_at].filter(Boolean).map((d) => new Date(d).getTime());
  if (!answered.length) return open;
  // said yes to SMS before WhatsApp was ever offered: ask about WhatsApp once
  if (r.sms_consent === true && !r.whatsapp_asked_at) return open;
  const due = now - Math.max(...answered) >= REASK_AFTER_MS && (r.marketing_reasks || 0) < MAX_REASKS;
  return due ? open : [];
}

// The member's answer to the in-app question, for whichever channels it named.
export async function answerMarketingPrompt(clerkUserId, consent) {
  if (!clerkUserId) return;
  await ensureSmsAskedColumn();
  const { rows } = await query(
    `SELECT sms_consent, sms_consent_at, sms_asked_at, whatsapp_consent, whatsapp_consent_at, whatsapp_asked_at, marketing_reasks
     FROM marketing_consent WHERE clerk_user_id = $1`,
    [clerkUserId]
  );
  const r = rows[0];
  const channels = promptChannels(r);
  if (!channels.length) return;
  const isReask = channels.some((c) => r?.[`${c}_asked_at`]);
  if (channels.includes("sms")) await setSmsMarketingConsent(clerkUserId, consent);
  if (channels.includes("whatsapp")) await setWhatsappConsent(clerkUserId, consent);
  if (isReask) await query(`UPDATE marketing_consent SET marketing_reasks = marketing_reasks + 1 WHERE clerk_user_id = $1`, [clerkUserId]);
}

// SMS consent needs no email — it rides on the phone already in
// user_identities — so this is a plain on/off toggle, either direction,
// always available once signed in.
export async function setSmsMarketingConsent(clerkUserId, consent) {
  if (!clerkUserId) return;
  await ensureSmsAskedColumn();
  await query(
    `INSERT INTO marketing_consent (clerk_user_id, sms_consent, sms_consent_at, sms_asked_at, updated_at)
     VALUES ($1, $2, CASE WHEN $2 THEN now() ELSE NULL END, now(), now())
     ON CONFLICT (clerk_user_id) DO UPDATE SET
       sms_consent = $2,
       sms_asked_at = now(),
       sms_consent_at = CASE WHEN $2 THEN now() ELSE marketing_consent.sms_consent_at END,
       updated_at = now()`,
    [clerkUserId, !!consent]
  );
}

// WhatsApp is its own permission (2026-12-26): a yes to SMS does not cover it.
// Recorded now so it exists before any WhatsApp message is ever sent.
export async function setWhatsappConsent(clerkUserId, consent) {
  if (!clerkUserId) return;
  await ensureSmsAskedColumn();
  await query(
    `INSERT INTO marketing_consent (clerk_user_id, whatsapp_consent, whatsapp_consent_at, whatsapp_asked_at, updated_at)
     VALUES ($1, $2, CASE WHEN $2 THEN now() ELSE NULL END, now(), now())
     ON CONFLICT (clerk_user_id) DO UPDATE SET
       whatsapp_consent = $2,
       whatsapp_asked_at = now(),
       whatsapp_consent_at = CASE WHEN $2 THEN now() ELSE marketing_consent.whatsapp_consent_at END,
       updated_at = now()`,
    [clerkUserId, !!consent]
  );
}

// --- SMS follow-ups to new members (2026-12-14) --------------------------
// One row per member per message. The row is claimed BEFORE the text is
// sent, so two runs at once can never send the same message twice. Only a
// "failed" row (MSG91 refused it, nothing went out) can be claimed again.
let followupsReady = null;
function ensureFollowupTable() {
  if (!followupsReady) {
    followupsReady = ensureSmsAskedColumn()
      .then(() =>
        query(
          `CREATE TABLE IF NOT EXISTS sms_followups (
             clerk_user_id TEXT NOT NULL,
             stage TEXT NOT NULL,
             status TEXT NOT NULL,
             detail TEXT,
             sent_at TIMESTAMPTZ NOT NULL DEFAULT now(),
             PRIMARY KEY (clerk_user_id, stage)
           );
           ALTER TABLE sms_followups ENABLE ROW LEVEL SECURITY;`
        )
      )
      .catch((err) => {
        followupsReady = null; // try again next time
        throw err;
      });
  }
  return followupsReady;
}

// Members due a message: opted in to SMS, signed up between minDays and
// maxDays ago (IST calendar days), not seen on any later day, and not
// already sent this one. usage_daily.day is a UTC date; events carry a time.
export async function getFollowupCandidates(stage, minDays, maxDays, limit = 150) {
  await ensureFollowupTable();
  const { rows } = await query(
    `SELECT ui.clerk_user_id, ui.phone_encrypted
     FROM user_identities ui
     JOIN marketing_consent mc ON mc.clerk_user_id = ui.clerk_user_id AND mc.sms_consent
     WHERE ((now() AT TIME ZONE 'Asia/Kolkata')::date - (ui.created_at AT TIME ZONE 'Asia/Kolkata')::date)
             BETWEEN $2::int AND $3::int
       AND NOT EXISTS (SELECT 1 FROM usage_daily u
                       WHERE u.identity = ui.clerk_user_id AND u.day > (ui.created_at AT TIME ZONE 'utc')::date)
       AND NOT EXISTS (SELECT 1 FROM events e
                       WHERE e.identity = ui.clerk_user_id
                         AND (e.created_at AT TIME ZONE 'Asia/Kolkata')::date
                             > (ui.created_at AT TIME ZONE 'Asia/Kolkata')::date)
       AND NOT EXISTS (SELECT 1 FROM sms_followups f
                       WHERE f.clerk_user_id = ui.clerk_user_id AND f.stage = $1 AND f.status <> 'failed')
     ORDER BY ui.created_at
     LIMIT $4::int`,
    [stage, minDays, maxDays, limit]
  );
  return rows.map((r) => ({ userId: r.clerk_user_id, phone: decryptPII(r.phone_encrypted) }));
}

export async function claimFollowup(clerkUserId, stage) {
  const { rowCount } = await query(
    `INSERT INTO sms_followups (clerk_user_id, stage, status) VALUES ($1, $2, 'sending')
     ON CONFLICT (clerk_user_id, stage) DO UPDATE SET status = 'sending', detail = NULL, sent_at = now()
       WHERE sms_followups.status = 'failed'
     RETURNING stage`,
    [clerkUserId, stage]
  );
  return rowCount > 0;
}

export async function finishFollowup(clerkUserId, stage, status, detail = null) {
  await query(
    `UPDATE sms_followups SET status = $3, detail = $4, sent_at = now() WHERE clerk_user_id = $1 AND stage = $2`,
    [clerkUserId, stage, status, detail]
  );
}

// Per message: how many were sent or failed, and how many of those sent were
// seen signed in afterwards.
export async function getFollowupStats() {
  await ensureFollowupTable();
  const { rows } = await query(
    `SELECT f.stage,
            COUNT(*) FILTER (WHERE f.status = 'sent')::int AS sent,
            COUNT(*) FILTER (WHERE f.status <> 'sent')::int AS failed,
            COUNT(*) FILTER (WHERE f.status = 'sent' AND (
              EXISTS (SELECT 1 FROM events e WHERE e.identity = f.clerk_user_id AND e.created_at > f.sent_at)
              OR EXISTS (SELECT 1 FROM usage_daily u
                         WHERE u.identity = f.clerk_user_id AND u.day > (f.sent_at AT TIME ZONE 'utc')::date)
            ))::int AS came_back,
            (array_agg(f.detail ORDER BY f.sent_at DESC) FILTER (WHERE f.status <> 'sent'))[1] AS last_error
     FROM sms_followups f GROUP BY f.stage`
  );
  return rows;
}

export async function getFollowupsForUser(clerkUserId) {
  await ensureFollowupTable();
  const { rows } = await query(
    `SELECT stage, status, sent_at FROM sms_followups WHERE clerk_user_id = $1 ORDER BY sent_at`,
    [clerkUserId]
  );
  return rows;
}

// Opting IN to email marketing only happens at redemption time (the one
// place an email is ever collected) — this stores the consented email,
// encrypted, same as everywhere else PII is stored.
export async function setEmailMarketingConsentIn(clerkUserId, email) {
  if (!clerkUserId || !email) return;
  await query(
    `INSERT INTO marketing_consent (clerk_user_id, email_consent, email_consent_at, marketing_email_encrypted, updated_at)
     VALUES ($1, true, now(), $2, now())
     ON CONFLICT (clerk_user_id) DO UPDATE SET
       email_consent = true, email_consent_at = now(), marketing_email_encrypted = $2, updated_at = now()`,
    [clerkUserId, encryptPII(email)]
  );
}

// Opting OUT can happen any time from the Privacy tab — just flips the
// flag off, keeps the stored email in place so opting back in later
// doesn't need to be re-collected.
export async function setEmailMarketingConsentOut(clerkUserId) {
  if (!clerkUserId) return;
  await query(`UPDATE marketing_consent SET email_consent = false, updated_at = now() WHERE clerk_user_id = $1`, [clerkUserId]);
}

// Re-opt-in from the Privacy tab, reusing the email already on file —
// only valid if one exists (i.e. they opted in at least once before).
export async function setEmailMarketingConsentBackIn(clerkUserId) {
  if (!clerkUserId) return { ok: false, reason: "No email on file yet — opt in at your next redemption." };
  const { rowCount } = await query(
    `UPDATE marketing_consent SET email_consent = true, email_consent_at = now(), updated_at = now()
     WHERE clerk_user_id = $1 AND marketing_email_encrypted IS NOT NULL`,
    [clerkUserId]
  );
  if (!rowCount) return { ok: false, reason: "No email on file yet — opt in at your next redemption." };
  return { ok: true };
}

// See schema.sql's partner_order_status_checks comment — Qwikcilver's own
// UAT feedback (2026-09-30): cap manual Order Status re-checks per refno
// at 3, enforced server-side. Always records the attempt (even the one
// that gets rejected), so the count itself is an honest audit trail.
const PARTNER_ORDER_STATUS_CHECK_LIMIT = 3;

export async function checkAndRecordPartnerStatusCheck(refno) {
  const { rows } = await query(
    `INSERT INTO partner_order_status_checks (refno, checks, last_checked_at)
     VALUES ($1, 1, now())
     ON CONFLICT (refno) DO UPDATE SET
       checks = partner_order_status_checks.checks + 1,
       last_checked_at = now()
     RETURNING checks`,
    [refno]
  );
  const checks = rows[0].checks;
  return { ok: checks <= PARTNER_ORDER_STATUS_CHECK_LIMIT, checks, limit: PARTNER_ORDER_STATUS_CHECK_LIMIT };
}

export async function resolveCheckpoint(userId, kind, status, feedback = null) {
  // block_number is a per-(user,kind) sequence — computed in the insert so
  // it can't race, and the unique key makes webhook retries no-op only if
  // they collide, which a same-instant retry would.
  const { rowCount } = await query(
    `INSERT INTO user_checkpoints (user_id, kind, block_number, status, feedback)
     SELECT $1, $2,
            COALESCE((SELECT MAX(block_number) FROM user_checkpoints WHERE user_id = $1 AND kind = $2), 0) + 1,
            $3, $4
     ON CONFLICT (user_id, kind, block_number) DO NOTHING`,
    [userId, kind, status, feedback ? String(feedback).slice(0, 2000) : null]
  );
  return rowCount > 0;
}

// Lightweight points figure for the site header — polled with /api/usage
// after every search, so it must stay a single cheap query, not the full
// getRewardsSummary. For users: total confirmed points minus non-rejected
// redemptions (what they'd see as "their points"). Guests use
// getGuestDayPoints (virtual, from today's pick count).
export async function getHeaderPoints(userId) {
  const { rows } = await query(
    `SELECT COALESCE((SELECT SUM(points) FROM points_ledger WHERE user_id = $1 AND status = 'confirmed'), 0)
          - COALESCE((SELECT SUM(points) FROM redemptions WHERE user_id = $1 AND status <> 'rejected'), 0) AS balance,
          COALESCE((SELECT SUM(points) FROM points_ledger WHERE user_id = $1 AND status = 'pending'), 0) AS pending`,
    [userId]
  );
  return { balance: Math.max(0, Math.floor(Number(rows[0].balance))), pending: Math.floor(Number(rows[0].pending)) };
}

// Admin: the manual fulfilment queue. Requested first, then recent history.
// KYC fields included (added 2026-08-25, name split into first/last the
// same day) — the admin needs the confirmed name/mobile/email/address to
// actually address and issue the voucher under the RBI mandate; the
// redemption row is the audit snapshot of what the member confirmed at
// that moment (see requestRedemption). Columns are encrypted at rest —
// decrypted here, the only place this queue is ever read.
export async function getRedemptionQueue() {
  await ensureKycStateColumn();
  const { rows } = await query(
    `SELECT id, user_id, points, voucher_type, status, voucher_code, created_at, fulfilled_at,
            kyc_first_name, kyc_last_name, kyc_mobile, kyc_email, kyc_address, kyc_confirmed_at, kyc_state
     FROM redemptions
     ORDER BY (status = 'requested') DESC, created_at DESC LIMIT 100`
  );
  return rows.map((r) => ({
    ...r,
    voucher_code: decryptPII(r.voucher_code),
    kyc_first_name: decryptPII(r.kyc_first_name),
    kyc_last_name: decryptPII(r.kyc_last_name),
    kyc_mobile: decryptPII(r.kyc_mobile),
    kyc_email: decryptPII(r.kyc_email),
    kyc_address: decryptPII(r.kyc_address),
    kyc_state: stateName(decryptPII(r.kyc_state)),
  }));
}

// Admin: the FULL redemption history for download (added 2026-08-25) — no
// row cap, unlike getRedemptionQueue above (which exists to drive the
// day-to-day fulfilment workflow, deliberately bounded to the most recent
// 100). `from`/`to` are optional ISO dates (inclusive); omitted entirely
// means "everything, no date bound at all" — a compliance/audit export's
// natural default is "all of it", unlike the rest of the reporting suite
// (getReportSummary) which defaults to a 30-day window for a dashboard
// overview. Same decrypt-on-read posture as every other KYC read path.
export async function getAllRedemptions({ from = null, to = null } = {}) {
  await ensureKycStateColumn();
  const { rows } = await query(
    `SELECT id, user_id, points, voucher_type, status, voucher_code, created_at, fulfilled_at,
            kyc_first_name, kyc_last_name, kyc_mobile, kyc_email, kyc_address, kyc_confirmed_at, kyc_state
     FROM redemptions
     WHERE ($1::date IS NULL OR created_at::date >= $1::date)
       AND ($2::date IS NULL OR created_at::date <= $2::date)
     ORDER BY created_at DESC`,
    [from, to]
  );
  return rows.map((r) => ({
    ...r,
    voucher_code: decryptPII(r.voucher_code),
    kyc_first_name: decryptPII(r.kyc_first_name),
    kyc_last_name: decryptPII(r.kyc_last_name),
    kyc_mobile: decryptPII(r.kyc_mobile),
    kyc_email: decryptPII(r.kyc_email),
    kyc_address: decryptPII(r.kyc_address),
    kyc_state: stateName(decryptPII(r.kyc_state)),
  }));
}

// Fulfil with a voucher code, or reject (which returns the held points to
// the member's available balance automatically, since available excludes
// only non-rejected redemptions). Only 'requested' rows can transition.
export async function resolveRedemption(id, action, voucherCode = null) {
  if (action === "fulfill") {
    const { rowCount } = await query(
      `UPDATE redemptions SET status = 'fulfilled', voucher_code = $2, fulfilled_at = now()
       WHERE id = $1 AND status = 'requested'`,
      [id, encryptPII(voucherCode)]
    );
    return rowCount > 0;
  }
  if (action === "reject") {
    const { rowCount } = await query(
      `UPDATE redemptions SET status = 'rejected', fulfilled_at = now()
       WHERE id = $1 AND status = 'requested'`,
      [id]
    );
    return rowCount > 0;
  }
  return false;
}

export async function recordAltClick({ brand, product, identity, context }) {
  await query(
    `INSERT INTO alt_clicks (brand, product, identity, context) VALUES ($1, $2, $3, $4)`,
    [brand, product, identity, context]
  );
}

// Clicks by day and type over a range: sponsored (network_clicks) vs
// alternative (alt_clicks) side by side — the daily picture of where
// attention goes. Plus the brand-manager sheet: alternative demand ranked
// by clicks per brand+product.
export async function getClicksReport(days = 30, range = null) {
  const { from, to } = normalizeRange(days, range);
  const [byDay, altDemand, queriesByDay] = await Promise.all([
    query(
      `SELECT d::date AS day,
         COALESCE((SELECT COUNT(*) FROM network_clicks c WHERE c.created_at::date = d::date), 0) AS sponsored_clicks,
         COALESCE((SELECT COUNT(*) FROM alt_clicks a WHERE a.created_at::date = d::date), 0) AS alternative_clicks
       FROM generate_series($1::date, $2::date, '1 day') d
       ORDER BY day DESC`,
      [from, to]
    ),
    query(
      `SELECT COALESCE(brand, '—') AS brand, product, COUNT(*) AS clicks,
              MIN(created_at)::date AS first_seen, MAX(created_at)::date AS last_seen
       FROM alt_clicks
       WHERE created_at::date BETWEEN $1::date AND $2::date
       GROUP BY brand, product
       ORDER BY clicks DESC
       LIMIT 100`,
      [from, to]
    ),
    query(
      `SELECT created_at::date AS day, query AS query_text, matched
       FROM search_queries
       WHERE created_at::date BETWEEN $1::date AND $2::date
       ORDER BY created_at DESC
       LIMIT 5000`,
      [from, to]
    ),
  ]);
  return { byDay: byDay.rows, altDemand: altDemand.rows, queriesByDay: queriesByDay.rows, range: { from, to } };
}

// App-install adoption. No new table: the events table already carries
// event_type + identity + day with the right indexes. Installs are counted
// as unique identities, not raw events, since one person reinstalling
// shouldn't read as growth.
export async function getPwaStats(days = 30, range = null) {
  const { from, to } = normalizeRange(days, range);
  const [totals, daily, visitors] = await Promise.all([
    query(
      `SELECT event_type, COUNT(*) AS events, COUNT(DISTINCT identity) AS people
       FROM events
       WHERE event_type LIKE 'pwa_%' AND day BETWEEN $1::date AND $2::date
       GROUP BY event_type`,
      [from, to]
    ),
    query(
      `SELECT d::date AS day,
         COALESCE((SELECT COUNT(*) FROM events e
                   WHERE e.event_type = 'pwa_installed' AND e.day = d::date), 0) AS installs,
         COALESCE((SELECT COUNT(DISTINCT identity) FROM events e
                   WHERE e.event_type = 'pwa_standalone_visit' AND e.day = d::date), 0) AS app_users
       FROM generate_series($1::date, $2::date, '1 day') d
       ORDER BY day DESC`,
      [from, to]
    ),
    // The denominator: unique visitors in the same window.
    query(
      `SELECT COUNT(DISTINCT identity) AS people FROM events
       WHERE event_type = 'visit' AND day BETWEEN $1::date AND $2::date`,
      [from, to]
    ),
  ]);
  const byType = Object.fromEntries(
    totals.rows.map((r) => [r.event_type, { events: Number(r.events), people: Number(r.people) }])
  );
  const visitorCount = Number(visitors.rows[0].people);
  const installs = byType.pwa_installed?.events || 0;
  const appUsers = byType.pwa_standalone_visit?.people || 0;
  const rate = (n) => (visitorCount > 0 ? Math.round((n / visitorCount) * 1000) / 10 : null);
  return {
    installs,
    appUsers,
    appSessions: byType.pwa_standalone_visit?.events || 0,
    dismissed: byType.pwa_prompt_dismissed?.events || 0,
    visitors: visitorCount,
    // Per 100 unique visitors in the same window. Two rates, because the
    // denominators differ in honesty: installs are Android/desktop-only
    // (iOS fires no install event) while visitors include iPhones, so
    // installRate UNDERSTATES adoption. appUserRate counts every platform
    // and is the number to trust.
    installRate: rate(installs),
    appUserRate: rate(appUsers),
    daily: daily.rows,
  };
}

// --- Analytics -------------------------------------------------------------

export async function recordEvent({ eventType, identity, listingId, network, country, utm }) {
  if (!eventType) return;
  await query(
    `INSERT INTO events (event_type, identity, listing_id, network, country,
                         utm_source, utm_medium, utm_campaign, referrer_host)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [
      eventType, identity || null, listingId || null, network || null, country || null,
      utm?.source || null, utm?.medium || null, utm?.campaign || null, utm?.referrerHost || null,
    ]
  );
}

// Where visitors came from — the report that replaces what you'd otherwise
// install Google Analytics for.
export async function getTrafficSources(days = 30, range = null) {
  const { from, to } = normalizeRange(days, range);
  const { rows } = await query(
    `SELECT
       COALESCE(utm_source, referrer_host, 'direct') AS source,
       utm_medium AS medium,
       utm_campaign AS campaign,
       COUNT(DISTINCT identity) AS visitors,
       COUNT(*) AS visits
     FROM events
     WHERE event_type = 'visit' AND day BETWEEN $1::date AND $2::date
     GROUP BY 1, 2, 3
     ORDER BY visitors DESC
     LIMIT 40`,
    [from, to]
  );
  return rows;
}

// Campaign performance end to end: visitors, searches they ran, and clicks
// on partner products. This is what tells you whether an ad campaign paid
// for itself, which raw visitor counts never will.
export async function getCampaignPerformance(days = 30, range = null) {
  const { from, to } = normalizeRange(days, range);
  const { rows } = await query(
    `WITH first_touch AS (
       SELECT DISTINCT ON (identity) identity,
              COALESCE(utm_source, referrer_host, 'direct') AS source,
              utm_campaign AS campaign
       FROM events
       WHERE event_type = 'visit' AND day BETWEEN $1::date AND $2::date
       ORDER BY identity, created_at ASC
     )
     SELECT f.source, f.campaign,
            COUNT(DISTINCT f.identity) AS visitors,
            COALESCE(SUM(u.searches), 0) AS searches,
            COALESCE(SUM(c.clicks), 0) AS affiliate_clicks
     FROM first_touch f
     LEFT JOIN (SELECT identity, SUM(search_count) AS searches FROM usage_daily GROUP BY identity) u
       ON u.identity = f.identity
     LEFT JOIN (SELECT identity, COUNT(*) AS clicks FROM events WHERE event_type = 'affiliate_click' GROUP BY identity) c
       ON c.identity = f.identity
     GROUP BY f.source, f.campaign
     ORDER BY visitors DESC
     LIMIT 30`,
    [from, to]
  );
  return rows;
}

// Everything the reports panel needs, in one round trip per section.
export async function getReportSummary(days = 30, range = null) {
  // Everything inside runs on the report pool (see getReportPool).
  return reportContext.run(true, () => buildReportSummary(days, range));
}

async function buildReportSummary(days, range) {
  const { from, to } = normalizeRange(days, range);
  const [totals, daily, topProducts, byNetwork, topUsers, activity, sources, campaigns, revenue, rewardsReport, clicksReport, pwaStats, publicationStats, quickCommerce, funnel] =
    await Promise.all([
      query(
        `SELECT
           (SELECT COUNT(DISTINCT identity) FROM events WHERE event_type = 'visit' AND day BETWEEN $1::date AND $2::date) AS total_visitors,
           -- 2026-08-25: was COUNT(*) FROM user_plans, which only ever held
           -- a row for someone who'd gone through the (now-removed) Plus
           -- payment flow — it would report 0 forever going forward.
           -- points_ledger.user_id is populated for every signed-in search
           -- regardless of rewards membership, so DISTINCT user_id there is
           -- the accurate count of registered accounts who've searched.
           (SELECT COUNT(*) FROM (SELECT clerk_user_id FROM user_identities UNION SELECT user_id FROM points_ledger UNION SELECT user_id FROM loyalty_members) r) AS registered_users,
           (SELECT COALESCE(SUM(search_count), 0) FROM usage_daily WHERE day BETWEEN $1::date AND $2::date) AS total_searches,
           (SELECT COUNT(*) FROM events WHERE event_type = 'affiliate_click' AND day BETWEEN $1::date AND $2::date) AS total_clicks,
           (SELECT COUNT(*) FROM events WHERE event_type = 'no_match' AND day BETWEEN $1::date AND $2::date) AS no_match_searches,
           (SELECT COUNT(*) FROM events WHERE event_type = 'limit_reached' AND day BETWEEN $1::date AND $2::date) AS limit_hits`,
        [from, to]
      ),
      query(
        `SELECT d::date AS day,
           COALESCE((SELECT SUM(search_count) FROM usage_daily u WHERE u.day = d::date), 0) AS searches,
           COALESCE((SELECT COUNT(DISTINCT identity) FROM events e WHERE e.day = d::date AND e.event_type = 'visit'), 0) AS visitors,
           COALESCE((SELECT COUNT(*) FROM events e WHERE e.day = d::date AND e.event_type = 'affiliate_click'), 0) AS clicks,
           COALESCE((SELECT COUNT(DISTINCT identity) FROM usage_daily u WHERE u.day = d::date), 0) AS active_users
         FROM generate_series($1::date, $2::date, '1 day') d
         ORDER BY day DESC`,
        [from, to]
      ),
      query(
        `SELECT l.id, l.brand, l.product, l.network, l.price, COUNT(*) AS clicks
         FROM events e JOIN listings l ON l.id = e.listing_id
         WHERE e.event_type = 'affiliate_click' AND e.day BETWEEN $1::date AND $2::date
         GROUP BY l.id, l.brand, l.product, l.network, l.price
         ORDER BY clicks DESC LIMIT 15`,
        [from, to]
      ),
      query(
        `SELECT network, COUNT(*) AS clicks
         FROM events WHERE event_type = 'affiliate_click' AND network IS NOT NULL AND day BETWEEN $1::date AND $2::date
         GROUP BY network ORDER BY clicks DESC`,
        [from, to]
      ),
      query(
        `SELECT identity, SUM(search_count) AS searches,
                COUNT(DISTINCT day) AS active_days,
                MAX(day) AS last_seen
         FROM usage_daily WHERE day BETWEEN $1::date AND $2::date GROUP BY identity
         ORDER BY searches DESC LIMIT 25`,
        [from, to]
      ),
      query(
        `SELECT
           (SELECT COUNT(DISTINCT identity) FROM usage_daily WHERE day = (now() AT TIME ZONE 'utc')::date) AS dau,
           (SELECT COUNT(DISTINCT identity) FROM usage_daily WHERE day >= (now() AT TIME ZONE 'utc')::date - 6) AS wau,
           (SELECT COUNT(DISTINCT identity) FROM usage_daily WHERE day >= (now() AT TIME ZONE 'utc')::date - 29) AS mau`
      ),
      getTrafficSources(days, { from, to }).then((rows) => ({ rows })),
      getCampaignPerformance(days, { from, to }).then((rows) => ({ rows })),
      getRevenueSummary(days, { from, to }).then((r) => ({ rows: [r] })),
      getRewardsReport().then((r) => ({ rows: [r] })),
      getClicksReport(days, { from, to }).then((r) => ({ rows: [r] })),
      getPwaStats(days, { from, to }).then((r) => ({ rows: [r] })),
      getPublicationStats().then((r) => ({ rows: [r] })),
      // Quick-commerce handoff (lib/quickCommerce.js): how often the "Need it
      // fast?" row was shown, and taps per platform. Plain search links, no
      // affiliate revenue — this is demand evidence.
      query(
        `SELECT event_type, COALESCE(network, '') AS platform, COUNT(*)::int AS n,
                COUNT(DISTINCT identity)::int AS people
         FROM events
         WHERE event_type IN ('qc_shown', 'qc_click', 'list_add') AND day BETWEEN $1::date AND $2::date
         GROUP BY event_type, network`,
        [from, to]
      ),
      // Search funnel: of the visitors from each source, how many pressed
      // Search and how many got an answer.
      query(
        `WITH first_touch AS (
           SELECT DISTINCT ON (identity) identity, COALESCE(utm_source, referrer_host, 'direct') AS source
           FROM events WHERE event_type = 'visit' AND left(identity, 6) = 'guest_' AND day BETWEEN $1::date AND $2::date
           ORDER BY identity, created_at
         ), steps AS (
           SELECT identity,
                  bool_or(event_type = 'search_submitted') AS searched,
                  bool_or(event_type = 'inapp_browser') AS in_app,
                  bool_or(event_type = 'otp_requested') AS asked_code,
                  bool_or(event_type = 'otp_verified') AS code_ok,
                  bool_or(event_type = 'signup_completed') AS registered,
                  bool_or(event_type = 'search_answered') AS answered
           FROM events
           WHERE event_type IN ('search_submitted', 'inapp_browser', 'otp_requested', 'otp_verified', 'signup_completed', 'search_answered') AND day BETWEEN $1::date AND $2::date
           GROUP BY identity
         )
         SELECT f.source, COUNT(*)::int AS visitors,
                COUNT(*) FILTER (WHERE s.searched)::int AS searched,
                COUNT(*) FILTER (WHERE s.in_app)::int AS in_app,
                COUNT(*) FILTER (WHERE s.in_app AND s.asked_code)::int AS in_app_asked,
                COUNT(*) FILTER (WHERE s.in_app AND s.code_ok)::int AS in_app_ok,
                COUNT(*) FILTER (WHERE s.asked_code)::int AS asked_code,
                COUNT(*) FILTER (WHERE s.code_ok)::int AS code_ok,
                COUNT(*) FILTER (WHERE s.registered)::int AS registered,
                COUNT(*) FILTER (WHERE s.answered)::int AS answered
         FROM first_touch f LEFT JOIN steps s ON s.identity = f.identity
         GROUP BY f.source ORDER BY visitors DESC LIMIT 15`,
        [from, to]
      ),
    ]);

  return {
    range: { from, to },
    totals: totals.rows[0],
    daily: daily.rows,
    topProducts: topProducts.rows,
    byNetwork: byNetwork.rows,
    topUsers: topUsers.rows,
    activity: activity.rows[0],
    sources: sources.rows,
    campaigns: campaigns.rows,
    revenue: revenue.rows[0],
    rewards: rewardsReport.rows[0],
    clicksReport: clicksReport.rows[0],
    pwa: pwaStats.rows[0],
    publication: publicationStats.rows[0],
    quickCommerce: quickCommerce.rows,
    funnel: funnel.rows,
  };
}

// Every registered account, newest first (admin "Registered users" tab and
// export). Accounts come from user_identities (every mobile sign-up) plus any
// older account that only appears in the points tables; those have no mobile.
export async function getRegisteredUsers() {
  await ensureSmsAskedColumn();
  return reportContext.run(true, async () => {
    const { rows } = await query(
      `WITH ids AS (
         SELECT clerk_user_id AS id FROM user_identities
         UNION SELECT user_id FROM points_ledger
         UNION SELECT user_id FROM loyalty_members
       )
       SELECT ids.id, ui.phone_encrypted, ui.created_at AS signed_up,
              (SELECT COALESCE(SUM(search_count), 0) FROM usage_daily u WHERE u.identity = ids.id)::int AS searches,
              GREATEST(
                (SELECT MAX(u.day)::timestamptz FROM usage_daily u WHERE u.identity = ids.id),
                (SELECT MAX(e.created_at) FROM events e WHERE e.identity = ids.id)
              ) AS last_active,
              (SELECT COALESCE(SUM(p.points), 0) FROM points_ledger p WHERE p.user_id = ids.id AND p.status = 'confirmed') AS points,
              mc.sms_consent, mc.sms_asked_at, mc.whatsapp_consent, mc.whatsapp_asked_at
       FROM ids
       LEFT JOIN user_identities ui ON ui.clerk_user_id = ids.id
       LEFT JOIN marketing_consent mc ON mc.clerk_user_id = ids.id
       ORDER BY ui.created_at DESC NULLS LAST, ids.id
       LIMIT 5000`
    );
    return rows.map((r) => {
      let mobile = null;
      try { mobile = r.phone_encrypted ? decryptPII(r.phone_encrypted) : null; } catch { /* unreadable */ }
      return {
        userId: r.id,
        mobile,
        signedUp: r.signed_up,
        lastActive: r.last_active,
        searches: r.searches,
        points: Number(r.points),
        smsOffers: r.sms_consent ? "Yes" : r.sms_asked_at ? "No" : "No answer yet",
        whatsappOffers: r.whatsapp_consent ? "Yes" : r.whatsapp_asked_at ? "No" : "No answer yet",
      };
    });
  });
}

// --- Direct advertiser programme -------------------------------------------

import { randomBytes } from "crypto";

export function newToken(bytes = 16) {
  return randomBytes(bytes).toString("hex");
}

export async function createAdvertiser(data) {
  const { rows } = await query(
    `INSERT INTO advertisers
       (company_name, website, contact_name, contact_email, phone, gst_number,
        billing_address, commission_model, commission_rate, currency, postback_secret)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     RETURNING id, status`,
    [
      data.companyName, data.website, data.contactName || null, data.contactEmail,
      data.phone || null, data.gstNumber || null, data.billingAddress || null,
      data.commissionModel || "cps", data.commissionRate || 0,
      data.currency || "INR", newToken(24),
    ]
  );
  return rows[0];
}

export async function getAdvertisers(status) {
  const { rows } = status
    ? await query(`SELECT * FROM advertisers WHERE status = $1 ORDER BY created_at DESC`, [status])
    : await query(`SELECT * FROM advertisers ORDER BY created_at DESC`);
  return rows;
}

export async function getAdvertiserByEmail(email) {
  const { rows } = await query(`SELECT * FROM advertisers WHERE lower(contact_email) = lower($1)`, [email]);
  return rows[0] || null;
}

export async function setAdvertiserStatus(id, status) {
  await query(`UPDATE advertisers SET status = $1 WHERE id = $2`, [status, id]);
}

export async function addAdvertiserProduct(advertiserId, p) {
  const { rows } = await query(
    `INSERT INTO advertiser_products
       (advertiser_id, product_name, destination_url, price, category, image_url, description, tracking_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
    [advertiserId, p.productName, p.destinationUrl, p.price || null, p.category || null,
     p.imageUrl || null, p.description || null, newToken(8)]
  );
  return rows[0];
}

export async function getAdvertiserProducts(advertiserId) {
  const { rows } = await query(
    `SELECT * FROM advertiser_products WHERE advertiser_id = $1 ORDER BY created_at DESC`,
    [advertiserId]
  );
  return rows;
}

export async function getProductByTrackingId(trackingId) {
  const { rows } = await query(
    `SELECT p.*, a.status AS advertiser_status, a.id AS adv_id
     FROM advertiser_products p JOIN advertisers a ON a.id = p.advertiser_id
     WHERE p.tracking_id = $1`,
    [trackingId]
  );
  return rows[0] || null;
}

export async function recordAdvertiserClick({ clickId, advertiserId, productId, country }) {
  await query(
    `INSERT INTO advertiser_clicks (click_id, advertiser_id, product_id, country)
     VALUES ($1,$2,$3,$4) ON CONFLICT (click_id) DO NOTHING`,
    [clickId, advertiserId, productId || null, country || null]
  );
}

export async function getClick(clickId) {
  const { rows } = await query(
    `SELECT c.*, a.commission_model, a.commission_rate, a.postback_secret, a.cookie_days
     FROM advertiser_clicks c JOIN advertisers a ON a.id = c.advertiser_id
     WHERE c.click_id = $1`,
    [clickId]
  );
  return rows[0] || null;
}

export async function recordConversion({ clickId, advertiserId, orderId, orderValue, currency, commission }) {
  const { rows } = await query(
    `INSERT INTO advertiser_conversions
       (click_id, advertiser_id, order_id, order_value, currency, commission)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (advertiser_id, order_id) DO NOTHING
     RETURNING id`,
    [clickId, advertiserId, orderId || null, orderValue || null, currency || "INR", commission || null]
  );
  return rows[0] || null;   // null means it was a duplicate order
}

// Per-advertiser performance, used by both the advertiser's own dashboard and
// the admin billing view.
export async function getAdvertiserStats(advertiserId) {
  const { rows } = await query(
    `SELECT
       (SELECT COUNT(*) FROM advertiser_clicks WHERE advertiser_id = $1) AS clicks,
       (SELECT COUNT(*) FROM advertiser_conversions WHERE advertiser_id = $1) AS conversions,
       (SELECT COALESCE(SUM(order_value),0) FROM advertiser_conversions WHERE advertiser_id = $1 AND status <> 'rejected') AS sales_value,
       (SELECT COALESCE(SUM(commission),0) FROM advertiser_conversions WHERE advertiser_id = $1 AND status = 'pending') AS commission_due,
       (SELECT COALESCE(SUM(commission),0) FROM advertiser_conversions WHERE advertiser_id = $1 AND status = 'paid') AS commission_paid`,
    [advertiserId]
  );
  return rows[0];
}

export async function getAllAdvertiserBilling() {
  const { rows } = await query(
    `SELECT a.id, a.company_name, a.contact_email, a.commission_model, a.commission_rate, a.currency, a.status,
            (SELECT COUNT(*) FROM advertiser_clicks c WHERE c.advertiser_id = a.id) AS clicks,
            (SELECT COUNT(*) FROM advertiser_conversions v WHERE v.advertiser_id = a.id) AS conversions,
            (SELECT COALESCE(SUM(order_value),0) FROM advertiser_conversions v WHERE v.advertiser_id = a.id AND v.status <> 'rejected') AS sales_value,
            (SELECT COALESCE(SUM(commission),0) FROM advertiser_conversions v WHERE v.advertiser_id = a.id AND v.status = 'pending') AS commission_due
     FROM advertisers a ORDER BY commission_due DESC, a.created_at DESC`
  );
  return rows;
}

// --- Published answers (SEO) ------------------------------------------------

export async function getPublishedAnswer(slug) {
  const { rows } = await query(
    `SELECT m.*, l.brand, l.product, l.price, l.network, l.network_link AS "networkLink",
            l.image_url AS "imageUrl", l.merchant_domain AS "merchantDomain"
     FROM microsites m
     LEFT JOIN listings l ON l.id = m.listing_id AND l.status = 'approved'${GERMAN_ONLY_FILTER}${pausedCampaignFilterFor("l")}
     WHERE m.slug = $1 AND m.status = 'published'`,
    [slug]
  );
  return rows[0] || null;
}

export async function listPublishedAnswers({ limit = 50, offset = 0 } = {}) {
  const { rows } = await query(
    `SELECT slug, topic, headline, summary, published_at, country
     FROM microsites
     WHERE status = 'published' AND slug IS NOT NULL
     ORDER BY published_at DESC NULLS LAST
     LIMIT $1 OFFSET $2`,
    [limit, offset]
  );
  return rows;
}

export async function getAllPublishedSlugs() {
  const { rows } = await query(
    `SELECT slug, published_at FROM microsites
     WHERE status = 'published' AND slug IS NOT NULL
     ORDER BY published_at DESC LIMIT 5000`
  );
  return rows;
}

export async function incrementAnswerViews(slug) {
  await query(`UPDATE microsites SET views = views + 1 WHERE slug = $1`, [slug]);
}

// Admin: drafts awaiting review, newest first.
export async function getDraftAnswers(limit = 60) {
  await ensurePageNoteColumn();
  // The newest of EACH status: one shared limit let hundreds of drafts push
  // every published answer out of the admin list.
  const { rows } = await query(
    `SELECT id, slug, topic, headline, summary, body, who_for, who_skip,
            alternatives, status, created_at, country, page_note
     FROM (
       SELECT *, ROW_NUMBER() OVER (PARTITION BY status ORDER BY created_at DESC, id DESC) AS rn
       FROM microsites
       WHERE slug IS NOT NULL AND status IN ('draft','published','rejected')
     ) m
     WHERE rn <= $1
     ORDER BY created_at DESC, id DESC`,
    [limit]
  );
  return rows;
}

export async function getAnswerCounts() {
  const { rows } = await query(
    `SELECT status, COUNT(*)::int AS n FROM microsites WHERE slug IS NOT NULL GROUP BY status`
  );
  const counts = { draft: 0, published: 0, rejected: 0 };
  for (const r of rows) if (r.status in counts) counts[r.status] = r.n;
  return counts;
}

export async function setAnswerStatus(id, status) {
  if (!["draft", "published", "rejected"].includes(status)) throw new Error("Invalid status");
  await query(
    `UPDATE microsites
     SET status = $1, published_at = CASE WHEN $1 = 'published' THEN COALESCE(published_at, now()) ELSE published_at END
     WHERE id = $2`,
    [status, id]
  );
}

// Publishing is now GATED (2026-07-29). Previously this published every
// draft in one statement — the scaled-publishing pattern that gets domains
// sitewide-demoted when a large share of URLs read as unhelpful. Now each
// draft is evaluated, only passers are published, and gate_result is
// written for every draft either way so the thresholds can be tuned
// against real decisions rather than guesses.
//
// Set force=true to publish a specific draft despite the gate (human
// override for a page you've read and judged worth it).
export async function bulkPublishDrafts({ force = false } = {}) {
  const [drafts, published] = await Promise.all([
    query(
      `SELECT id, slug, task_type, headline, body, who_for, who_skip, alternatives, search_performed, popularity_level
       FROM microsites WHERE status = 'draft' AND slug IS NOT NULL LIMIT 500`
    ),
    query(
      `SELECT id, slug, content_hash,
              COALESCE(headline,'') || ' ' || COALESCE(body,'') || ' ' ||
              COALESCE(who_for,'') || ' ' || COALESCE(who_skip,'') AS text
       FROM microsites WHERE status = 'published' LIMIT 2000`
    ),
  ]);

  const pool = published.rows.map((p) => ({
    id: p.id, slug: p.slug, text: p.text, contentHash: p.content_hash,
  }));

  const failures = {};
  const toPublish = [];
  for (const row of drafts.rows) {
    const result = evaluateGate(
      {
        id: row.id,
        headline: row.headline,
        body: row.body,
        whoFor: row.who_for,
        whoSkip: row.who_skip,
        alternatives: row.alternatives || [],
        taskType: row.task_type,
        searchPerformed: row.search_performed === true,
        popularityLevel: row.popularity_level || null,
      },
      pool
    );
    await query(
      `UPDATE microsites SET gate_result = $2, content_hash = $3 WHERE id = $1`,
      [row.id, JSON.stringify(result), result.contentHash]
    );
    if (result.passed || force) {
      toPublish.push(row.id);
      // A newly published page joins the novelty pool immediately, so a
      // batch can't publish two near-identical drafts in the same run.
      pool.push({
        id: row.id, slug: row.slug, contentHash: result.contentHash,
        text: [row.headline, row.body, row.who_for, row.who_skip].filter(Boolean).join(" "),
      });
    } else {
      for (const reason of result.failedOn) failures[reason] = (failures[reason] || 0) + 1;
    }
  }

  let publishedCount = 0;
  if (toPublish.length) {
    const { rowCount } = await query(
      `UPDATE microsites
       SET status = 'published',
           published_at = COALESCE(published_at, now()),
           last_verified_at = now()
       WHERE id = ANY($1::int[])`,
      [toPublish]
    );
    publishedCount = rowCount;
  }
  return {
    published: publishedCount,
    evaluated: drafts.rows.length,
    blocked: drafts.rows.length - toPublish.length,
    failures,
  };
}

// Publication-health metrics for the Reports tab. Publication rate climbing
// above ~15% means the gate has gone soft.
export async function getPublicationStats() {
  const { rows } = await query(
    `SELECT
       COUNT(*) FILTER (WHERE status = 'published') AS published,
       COUNT(*) FILTER (WHERE status = 'draft') AS drafts,
       COUNT(*) FILTER (WHERE status = 'withdrawn') AS withdrawn,
       COUNT(*) AS total
     FROM microsites`
  );
  const failureRows = await query(
    `SELECT f AS reason, COUNT(*) AS count
     FROM microsites, LATERAL jsonb_array_elements_text(COALESCE(gate_result->'failedOn','[]'::jsonb)) f
     WHERE status = 'draft'
     GROUP BY f ORDER BY count DESC`
  );
  const r = rows[0];
  const total = Number(r.total);
  return {
    published: Number(r.published),
    drafts: Number(r.drafts),
    withdrawn: Number(r.withdrawn),
    total,
    publicationRate: total > 0 ? Math.round((Number(r.published) / total) * 1000) / 10 : 0,
    failures: failureRows.rows.map((x) => ({ reason: x.reason, count: Number(x.count) })),
  };
}

// Slugs must be unique. When the base slug is already taken, the topic has
// been answered before — return null so no page is created, rather than
// minting "-2"/"-3" near-duplicates that compete with the original page in
// search results (doorway-page risk). One canonical page per topic.
export async function reserveSlug(base) {
  if (!base) return null;
  const { rows } = await query(`SELECT 1 FROM microsites WHERE slug = $1 LIMIT 1`, [base]);
  return rows.length === 0 ? base : null;
}

// --- Payment documents (receipt / GST tax invoice) -------------------------
//
// One document per platform-fee payment, created from the Razorpay webhook
// AFTER the block is unlocked (a failure here must never block the unlock).
// Idempotent on razorpay_payment_id. The sequence number is chosen inside
// the INSERT itself and protected by UNIQUE (doc_type, fy, seq): a failed or
// duplicate attempt consumes no number, and a concurrent race loses with a
// unique violation that we retry once.
// --- Billing details --------------------------------------------------------
// Name, address and state for the GST invoice, encrypted as one blob. The
// table and the invoice's recipient column are created on first use, so no SQL
// has to be run by hand (schema.sql carries the same statements).
let billingSchemaReady = null;
function ensureBillingSchema() {
  if (!billingSchemaReady) {
    billingSchemaReady = query(
      `CREATE TABLE IF NOT EXISTS billing_details (
         user_id TEXT PRIMARY KEY,
         details_enc TEXT NOT NULL,
         updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
       );
       ALTER TABLE billing_details ENABLE ROW LEVEL SECURITY;
       CREATE TABLE IF NOT EXISTS payment_documents (
         id SERIAL PRIMARY KEY,
         user_id TEXT NOT NULL,
         razorpay_payment_id TEXT NOT NULL UNIQUE,
         razorpay_link_id TEXT,
         kind TEXT NOT NULL DEFAULT 'platform_fee',
         doc_type TEXT NOT NULL,
         fy TEXT NOT NULL,
         seq INTEGER NOT NULL,
         doc_number TEXT NOT NULL,
         amount_paise INTEGER NOT NULL,
         taxable_paise INTEGER,
         cgst_paise INTEGER,
         sgst_paise INTEGER,
         igst_paise INTEGER,
         gst_rate NUMERIC(5,2),
         supplier_gstin TEXT,
         sac TEXT,
         place_of_supply TEXT,
         description TEXT NOT NULL,
         paid_at TIMESTAMPTZ NOT NULL,
         issued_at TIMESTAMPTZ NOT NULL DEFAULT now(),
         UNIQUE (doc_type, fy, seq)
       );
       ALTER TABLE payment_documents ENABLE ROW LEVEL SECURITY;
       ALTER TABLE payment_documents ADD COLUMN IF NOT EXISTS recipient_enc TEXT;`
    ).catch((err) => {
      billingSchemaReady = null; // try again next time
      throw err;
    });
  }
  return billingSchemaReady;
}

function readEncryptedJson(value) {
  if (!value) return null;
  try {
    return JSON.parse(decryptPII(value));
  } catch {
    return null;
  }
}

// Replaces the recipient_enc column of a payment_documents row with the
// decrypted object the invoice renderers expect.
function withRecipient(row) {
  if (!row) return null;
  const { recipientEnc, ...doc } = row;
  return { ...doc, recipient: readEncryptedJson(recipientEnc) };
}

export async function saveBillingDetails(userId, details) {
  await ensureBillingSchema();
  await query(
    `INSERT INTO billing_details (user_id, details_enc) VALUES ($1, $2)
     ON CONFLICT (user_id) DO UPDATE SET details_enc = EXCLUDED.details_enc, updated_at = now()`,
    [userId, encryptPII(JSON.stringify(details))]
  );
}

export async function getBillingDetails(userId) {
  await ensureBillingSchema();
  const { rows } = await query(`SELECT details_enc FROM billing_details WHERE user_id = $1`, [userId]);
  return readEncryptedJson(rows[0]?.details_enc);
}

export async function recordPaymentDocument(doc) {
  await ensureBillingSchema();
  const attempt = async () => {
    const { rows } = await query(
      `INSERT INTO payment_documents
         (user_id, razorpay_payment_id, razorpay_link_id, kind, doc_type, fy, seq, doc_number,
          amount_paise, taxable_paise, cgst_paise, sgst_paise, igst_paise, gst_rate,
          supplier_gstin, sac, place_of_supply, description, paid_at, recipient_enc)
       SELECT $1, $2, $3, $4, $5, $6, n.seq,
              $7 || '/' || $6 || '/' || lpad(n.seq::text, 6, '0'),
              $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19
       FROM (SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM payment_documents WHERE doc_type = $5 AND fy = $6) n
       WHERE NOT EXISTS (SELECT 1 FROM payment_documents WHERE razorpay_payment_id = $2)
       RETURNING id, doc_number`,
      [
        doc.userId, doc.paymentId, doc.linkId || null, doc.kind || "platform_fee", doc.docType, doc.fy,
        doc.prefix, doc.amountPaise, doc.taxablePaise ?? null, doc.cgstPaise ?? null, doc.sgstPaise ?? null,
        doc.igstPaise ?? null, doc.gstRate ?? null, doc.supplierGstin || null, doc.sac || null,
        doc.placeOfSupply || null, doc.description, doc.paidAt,
        doc.recipient ? encryptPII(JSON.stringify(doc.recipient)) : null,
      ]
    );
    return rows[0] || null; // null => this payment already has a document
  };
  try {
    return await attempt();
  } catch (err) {
    if (err.code === "23505") return await attempt(); // lost a numbering race; retry once
    throw err;
  }
}

export async function listPaymentDocuments(userId, limit = 100) {
  const { rows } = await query(
    `SELECT id, doc_type AS "docType", doc_number AS "docNumber", amount_paise AS "amountPaise",
            description, paid_at AS "paidAt"
     FROM payment_documents WHERE user_id = $1 ORDER BY paid_at DESC LIMIT $2`,
    [userId, limit]
  );
  return rows;
}

export async function getPaymentDocument(userId, id) {
  await ensureBillingSchema();
  const { rows } = await query(
    `SELECT id, user_id AS "userId", razorpay_payment_id AS "paymentId", doc_type AS "docType",
            doc_number AS "docNumber", amount_paise AS "amountPaise", taxable_paise AS "taxablePaise",
            cgst_paise AS "cgstPaise", sgst_paise AS "sgstPaise", igst_paise AS "igstPaise",
            gst_rate AS "gstRate", supplier_gstin AS "supplierGstin", sac, place_of_supply AS "placeOfSupply",
            description, paid_at AS "paidAt", recipient_enc AS "recipientEnc", issued_at AS "issuedAt"
     FROM payment_documents WHERE id = $1 AND user_id = $2`,
    [id, userId]
  );
  return withRecipient(rows[0]);
}

// --- Admin: platform-fee payment documents ----------------------------------
// Every receipt/invoice across all members, for reconciling against
// Razorpay. `from`/`to` are YYYY-MM-DD (inclusive, India time). Payers are
// resolved to their mobile number (decrypted) the same way the other admin
// reports do, so a payment can be tied to a person.
export async function listAllPaymentDocuments({ from, to, limit = 1000 }) {
  await ensureBillingSchema();
  const { rows } = await query(
    `SELECT id, user_id AS "userId", razorpay_payment_id AS "paymentId", razorpay_link_id AS "linkId",
            doc_type AS "docType", doc_number AS "docNumber", amount_paise AS "amountPaise",
            taxable_paise AS "taxablePaise", cgst_paise AS "cgstPaise", sgst_paise AS "sgstPaise",
            igst_paise AS "igstPaise", gst_rate AS "gstRate", place_of_supply AS "placeOfSupply", description, paid_at AS "paidAt", recipient_enc AS "recipientEnc"
     FROM payment_documents
     WHERE paid_at >= ($1::date)::timestamp AT TIME ZONE 'Asia/Kolkata'
       AND paid_at <  (($2::date) + 1)::timestamp AT TIME ZONE 'Asia/Kolkata'
     ORDER BY paid_at DESC
     LIMIT $3`,
    [from, to, limit]
  );
  return rows.map(withRecipient);
}

export async function getPaymentDocumentById(id) {
  await ensureBillingSchema();
  const { rows } = await query(
    `SELECT id, user_id AS "userId", razorpay_payment_id AS "paymentId", doc_type AS "docType",
            doc_number AS "docNumber", amount_paise AS "amountPaise", taxable_paise AS "taxablePaise",
            cgst_paise AS "cgstPaise", sgst_paise AS "sgstPaise", igst_paise AS "igstPaise",
            gst_rate AS "gstRate", supplier_gstin AS "supplierGstin", sac, place_of_supply AS "placeOfSupply",
            description, paid_at AS "paidAt", recipient_enc AS "recipientEnc", issued_at AS "issuedAt"
     FROM payment_documents WHERE id = $1`,
    [id]
  );
  return withRecipient(rows[0]);
}

// userId -> decrypted mobile, for a set of users in one query.
export async function getDecryptedPhonesForUsers(userIds) {
  const ids = Array.from(new Set((userIds || []).filter(Boolean)));
  const out = new Map();
  if (!ids.length) return out;
  const { rows } = await query(
    `SELECT clerk_user_id, phone_encrypted FROM user_identities WHERE clerk_user_id = ANY($1::text[])`,
    [ids]
  );
  for (const r of rows) {
    try { out.set(r.clerk_user_id, decryptPII(r.phone_encrypted)); } catch { /* unreadable — leave unresolved */ }
  }
  return out;
}

// --- Testimonials -----------------------------------------------------------
// One per member; submitting again replaces it and returns it to review.

export async function upsertTestimonial({ userId, rating, comment, displayName }) {
  const { rows } = await query(
    `INSERT INTO testimonials (user_id, rating, comment, display_name, publishing_consent, status)
     VALUES ($1, $2, $3, $4, true, 'pending')
     ON CONFLICT (user_id) DO UPDATE SET
       rating = EXCLUDED.rating, comment = EXCLUDED.comment, display_name = EXCLUDED.display_name,
       publishing_consent = true, status = 'pending', approved_at = NULL, updated_at = now()
     RETURNING id, status`,
    [userId, rating, comment, displayName || null]
  );
  return rows[0];
}

export async function getTestimonialForUser(userId) {
  const { rows } = await query(
    `SELECT id, rating, comment, display_name AS "displayName", status, updated_at AS "updatedAt"
     FROM testimonials WHERE user_id = $1`,
    [userId]
  );
  return rows[0] || null;
}

// What the homepage shows: approved only, newest approval first, no identifiers.
export async function listApprovedTestimonials(limit = 6) {
  const { rows } = await query(
    `SELECT id, rating, comment, display_name AS "displayName", approved_at AS "approvedAt"
     FROM testimonials WHERE status = 'approved' ORDER BY approved_at DESC NULLS LAST LIMIT $1`,
    [limit]
  );
  return rows;
}

export async function listAllTestimonials() {
  const { rows } = await query(
    `SELECT id, user_id AS "userId", rating, comment, display_name AS "displayName", status,
            created_at AS "createdAt", updated_at AS "updatedAt", approved_at AS "approvedAt"
     FROM testimonials
     ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END, updated_at DESC
     LIMIT 500`
  );
  return rows;
}

// action: 'approve' | 'reject' | 'unpublish' (back to pending) | 'delete'
export async function moderateTestimonial(id, action) {
  if (action === "delete") {
    const r = await query(`DELETE FROM testimonials WHERE id = $1`, [id]);
    return r.rowCount > 0;
  }
  const next = { approve: "approved", reject: "rejected", unpublish: "pending" }[action];
  if (!next) return false;
  const r = await query(
    `UPDATE testimonials SET status = $2, approved_at = CASE WHEN $2 = 'approved' THEN now() ELSE NULL END
     WHERE id = $1`,
    [id, next]
  );
  return r.rowCount > 0;
}

// --- Shopping list ---------------------------------------------------------

export const SHOPPING_LIST_MAX = 50;

// Adds an item unless it is already there (same listing, or same generic term).
// Returns { added: boolean, full: boolean }.
export async function addShoppingListItem({ identity, listingId = null, qcTerm = null, title }) {
  const { rows: cnt } = await query(`SELECT COUNT(*)::int AS n FROM shopping_list_items WHERE identity = $1`, [identity]);
  if ((cnt[0]?.n || 0) >= SHOPPING_LIST_MAX) return { added: false, full: true };
  const r = await query(
    `INSERT INTO shopping_list_items (identity, listing_id, qc_term, title)
     VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
    [identity, listingId, qcTerm, title]
  );
  return { added: r.rowCount > 0, full: false };
}

// The list, newest first. Listing items carry the CURRENT price and image from
// the listing itself.
export async function getShoppingList(identity) {
  const { rows } = await query(
    `SELECT s.id, s.title, s.qc_term AS "qcTerm", s.bought, s.created_at AS "createdAt",
            s.listing_id AS "listingId", l.brand, l.product, l.price,
            l.image_url AS "imageUrl", l.merchant_domain AS "merchantDomain"
     FROM shopping_list_items s
     LEFT JOIN listings l ON l.id = s.listing_id AND l.status = 'approved'${pausedCampaignFilterFor("l")}
     WHERE s.identity = $1
     ORDER BY s.bought ASC, s.created_at DESC`,
    [identity]
  );
  return rows;
}

export async function setShoppingListItemBought(identity, id, bought) {
  const r = await query(`UPDATE shopping_list_items SET bought = $3 WHERE id = $1 AND identity = $2`, [id, identity, bought === true]);
  return r.rowCount > 0;
}

export async function removeShoppingListItem(identity, id) {
  const r = await query(`DELETE FROM shopping_list_items WHERE id = $1 AND identity = $2`, [id, identity]);
  return r.rowCount > 0;
}

// On sign-in: fold the guest cookie's items into the account's list.
// Duplicates are skipped by the unique indexes; the guest rows are then removed.
export async function mergeGuestShoppingList(guestId, userId) {
  if (!guestId || !userId || guestId === userId) return;
  await query(
    `INSERT INTO shopping_list_items (identity, listing_id, qc_term, title, bought, created_at)
     SELECT $2, listing_id, qc_term, title, bought, created_at FROM shopping_list_items WHERE identity = $1
     ON CONFLICT DO NOTHING`,
    [guestId, userId]
  );
  await query(`DELETE FROM shopping_list_items WHERE identity = $1`, [guestId]);
}

// --- DPDP consent record (2026-12-18) ---------------------------------------
//
// Registering is now required to search, with an explicit, unticked-by-default
// consent. One row per member per consent version (lib/consent.js), so a policy
// change that needs fresh consent asks once and keeps the earlier record.
let dpdpReady = null;
function ensureDpdpTable() {
  if (!dpdpReady) {
    dpdpReady = query(
      `CREATE TABLE IF NOT EXISTS dpdp_consents (
         id BIGSERIAL PRIMARY KEY,
         clerk_user_id TEXT NOT NULL,
         version TEXT NOT NULL,
         source TEXT NOT NULL,
         ip_hash TEXT,
         given_at TIMESTAMPTZ NOT NULL DEFAULT now(),
         withdrawn_at TIMESTAMPTZ,
         UNIQUE (clerk_user_id, version)
       );
       ALTER TABLE dpdp_consents ENABLE ROW LEVEL SECURITY;`
    ).catch((err) => {
      dpdpReady = null; // try again next time
      throw err;
    });
  }
  return dpdpReady;
}

export async function recordDpdpConsent(clerkUserId, { version, source, ipHash }) {
  await ensureDpdpTable();
  await query(
    `INSERT INTO dpdp_consents (clerk_user_id, version, source, ip_hash)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (clerk_user_id, version) DO NOTHING`,
    [clerkUserId, version, source, ipHash || null]
  );
}

export async function hasDpdpConsent(clerkUserId, version) {
  await ensureDpdpTable();
  const { rows } = await query(
    `SELECT 1 FROM dpdp_consents
     WHERE clerk_user_id = $1 AND version = $2 AND withdrawn_at IS NULL LIMIT 1`,
    [clerkUserId, version]
  );
  return rows.length > 0;
}

export async function getDpdpConsents(clerkUserId) {
  await ensureDpdpTable();
  const { rows } = await query(
    `SELECT version, source, given_at, withdrawn_at FROM dpdp_consents
     WHERE clerk_user_id = $1 ORDER BY given_at`,
    [clerkUserId]
  );
  return rows;
}

// True when this account was created through the phone sign-up, i.e. it has a
// verified mobile number on file (2026-12-19). Searching requires it, so an
// account made some other way cannot search until the number is registered.
export async function hasRegisteredNumber(clerkUserId) {
  const { rows } = await query(`SELECT 1 FROM user_identities WHERE clerk_user_id = $1 LIMIT 1`, [clerkUserId]);
  return rows.length > 0;
}
