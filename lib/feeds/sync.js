// lib/feeds/sync.js
//
// Orchestrates a sync run: calls each network's adapter SEQUENTIALLY (not
// in parallel — running all three feeds in memory at once was killing the
// serverless function with an out-of-memory error), upserts each network's
// normalized results as 'pending', and logs the run. A failure in one
// network doesn't stop the others.
//
// SYNC_LIMIT_PER_NETWORK is deliberately conservative so a single run
// stays well within the function's memory ceiling. Large catalogs are
// imported across several runs — dedup by (network, external_id) means
// re-running is safe and just fills in more each time. The 6-hourly cron
// also chips away at it automatically.

import { fetchAwinFeed } from "./awin";
import { fetchImpactFeed } from "./impact";
import { fetchVcommissionFeed } from "./vcommission";
import { fetchVcommissionProductFeed } from "./vcommissionProducts";
import { upsertFeedListing, bulkUpsertFeedListings, logSyncRun, getExistingExternalIds, getFeedCursor, setFeedCursor } from "@/lib/db";

const SYNC_LIMIT_PER_NETWORK = 150;

// Products taken per chunk. A 3MB slice holds roughly 2,800 rows, so this
// keeps most of what we parse instead of discarding it.
const PRODUCTS_PER_CHUNK = Number(process.env.PRODUCTS_PER_CHUNK || 1200);

// Shared upsert+log for adapters that return a plain array of listings.
async function syncNetwork(network, fetchFn) {
  let productsSeen = 0;
  let newListings = 0;
  let updatedListings = 0;
  try {
    const listings = await fetchFn();
    productsSeen = listings.length;
    for (const listing of listings) {
      if (!listing.externalId || !listing.networkLink) continue;
      const { isNew } = await upsertFeedListing(network, listing);
      if (isNew) newListings += 1;
      else updatedListings += 1;
    }
    await logSyncRun({ network, status: "success", productsSeen, newListings, updatedListings });
    return { network, status: "success", productsSeen, newListings, updatedListings };
  } catch (err) {
    console.error(`Feed sync failed for ${network}:`, err);
    await logSyncRun({ network, status: "error", productsSeen, newListings, updatedListings, errorMessage: err.message });
    return { network, status: "error", error: err.message };
  }
}

export async function runFullSync() {
  const results = [];

  const productFeedUrls = (process.env.VCOMMISSION_PRODUCT_FEED_URLS || "")
    .split(",").map((u) => u.trim()).filter(Boolean);
  // Parallel to productFeedUrls by index (2026-09-09, added for Myntra
  // alongside the existing Shopsy feed) — one vCommission publisher account
  // runs a separate campaign_id per merchant, and campaign_id has to travel
  // with its own feed URL, not be a single global value every feed shares.
  // A shorter list than productFeedUrls (or unset entirely) falls back to
  // fetchVcommissionProductFeed's own DEFAULT_CAMPAIGN_ID for the missing
  // entries — existing single-feed setups keep working unchanged.
  const productCampaignIds = (process.env.VCOMMISSION_CAMPAIGN_IDS || "")
    .split(",").map((c) => c.trim()).filter(Boolean);

  // PAUSED (2026-10-04): the hourly product-feed sync was failing every run —
  // it began by loading EVERY existing vCommission external_id into memory
  // (millions of Myntra rows: a statement timeout, and once an out-of-memory
  // kill) so it never reached the actual import. That load is removed below,
  // but the sync stays off until someone has watched a run complete: set
  // VCOMMISSION_PRODUCT_SYNC=on to resume it.
  const productSyncOn = process.env.VCOMMISSION_PRODUCT_SYNC === "on";
  if (productFeedUrls.length && !productSyncOn) {
    console.log("vCommission product feed sync is paused (set VCOMMISSION_PRODUCT_SYNC=on to run it).");
  }

  if (productFeedUrls.length && productSyncOn) {
    // Pull repeatedly within a time budget rather than a single 150-product
    // chunk. One chunk per run meant a large catalogue would take months to
    // import, and made bulk approval pointless — you'd approve 150, sync, and
    // approve 150 again.
    const PRODUCT_TIME_BUDGET_MS = Number(process.env.SYNC_TIME_BUDGET_MS || 180000);
    const startedAt = Date.now();
    let totalSeen = 0, totalNew = 0, totalUpdated = 0, chunks = 0, lastFeed = 0, lastOffset = 0;
    let failure = null;

    try {
      // In-run dedupe only. The old version pre-loaded every id already in the
      // table so each chunk could skip existing products; at millions of rows
      // that timed out / ran out of memory. Progress comes from the byte-offset
      // cursor instead, and re-seen products are simply upserted in place by
      // (network, external_id) — which also refreshes their price, status and
      // AI-enriched keywords being preserved.
      const skipIds = new Set();

      while (Date.now() - startedAt < PRODUCT_TIME_BUDGET_MS) {
        const feedIdx = (await getFeedCursor("vcommission_feed_index")) % productFeedUrls.length;
        const byteOffset = await getFeedCursor(`vcommission_offset_${feedIdx}`);

        const { listings, nextOffset, done, rangeSupported } = await fetchVcommissionProductFeed(
          productFeedUrls[feedIdx],
          {
            limit: PRODUCTS_PER_CHUNK,
            skipIds,
            minPrice: Number(process.env.MIN_PRODUCT_PRICE || 0),
            offset: byteOffset,
            campaignId: productCampaignIds[feedIdx],
          }
        );

        const valid = listings.filter((l) => l.externalId && l.networkLink);
        if (valid.length) {
          const res = await bulkUpsertFeedListings("vCommission", valid);
          totalNew += res.inserted;
          totalUpdated += res.updated;
          // Remember what we just imported so later chunks in this same run
          // don't re-add them.
          for (const l of valid) skipIds.add(l.externalId);
        }
        totalSeen += listings.length;
        chunks += 1;
        lastFeed = feedIdx;
        lastOffset = nextOffset;

        await setFeedCursor(`vcommission_offset_${feedIdx}`, nextOffset);
        // A host that ignores Range requests can't resume mid-file, so every
        // chunk would be the same first rows: take one chunk per run and stop.
        if (rangeSupported === false) {
          console.warn("vCommission feed does not honour Range requests — one chunk per run.");
          break;
        }
        if (done) {
          await setFeedCursor("vcommission_feed_index", (feedIdx + 1) % productFeedUrls.length);
          // Every feed exhausted — nothing further to pull this run.
          if ((feedIdx + 1) % productFeedUrls.length === 0 && listings.length === 0) break;
        }
        if (listings.length === 0 && !done) break; // nothing new in this slice
      }
    } catch (err) {
      console.error("vCommission product feed failed:", err);
      failure = String(err?.message || err);
    }

    await logSyncRun({
      network: "vCommission Products",
      status: failure ? "error" : "success",
      productsSeen: totalSeen,
      newListings: totalNew,
      updatedListings: totalUpdated,
      errorMessage: failure,
    });
    results.push({
      network: "vCommission Products",
      status: failure ? "error" : "success",
      productsSeen: totalSeen,
      newListings: totalNew,
      updatedListings: totalUpdated,
      error: failure || undefined,
      feed: `${chunks} chunks · file ${lastFeed + 1}/${productFeedUrls.length} @ ${(lastOffset / 1048576).toFixed(1)}MB`,
    });
  }

  // --- Awin: download ONE feed per run, advancing a persistent cursor ---
  // Awin retired 2026-12-09 (its listings were removed to free database space).
  // Set AWIN_SYNC=on as well as the key to run it again.
  if (process.env.AWIN_DATAFEED_API_KEY && process.env.AWIN_SYNC === "on") {
    let stage = "start";
    try {
      stage = "getExistingExternalIds";
      const skipIds = await getExistingExternalIds("Awin");

      stage = "getFeedCursor";
      const cursor = await getFeedCursor("awin_feed_cursor");

      stage = "fetchAwinFeed";
      const { listings, feedCount, downloadedIndex } = await fetchAwinFeed(
        process.env.AWIN_DATAFEED_API_KEY,
        { limit: SYNC_LIMIT_PER_NETWORK, skipIds, cursor }
      );

      stage = `bulkUpsert(${listings.length})`;
      let newListings = 0;
      let updatedListings = 0;
      const valid = listings.filter((l) => l.externalId && l.networkLink);
      if (valid.length) {
        const res = await bulkUpsertFeedListings("Awin", valid);
        newListings = res.inserted;
        updatedListings = res.updated;
      }

      stage = "setFeedCursor";
      if (feedCount > 0) {
        await setFeedCursor("awin_feed_cursor", (downloadedIndex + 1) % feedCount);
      }

      stage = "logSyncRun";
      await logSyncRun({ network: "Awin", status: "success", productsSeen: listings.length, newListings, updatedListings });
      results.push({ network: "Awin", status: "success", productsSeen: listings.length, newListings, updatedListings, feed: `${downloadedIndex + 1}/${feedCount}` });
    } catch (err) {
      // Include the stage AND memory usage in the error so we can see
      // exactly where and why it failed instead of guessing.
      const mem = typeof process !== "undefined" && process.memoryUsage
        ? Math.round(process.memoryUsage().rss / 1048576) + "MB"
        : "?";
      const detail = `Awin failed at stage [${stage}] (rss ${mem}): ${err.message}`;
      console.error(detail, err);
      try { await logSyncRun({ network: "Awin", status: "error", errorMessage: detail }); } catch {}
      results.push({ network: "Awin", status: "error", error: detail });
    }
  }

  if (process.env.IMPACT_ACCOUNT_SID && process.env.IMPACT_AUTH_TOKEN) {
    results.push(await syncNetwork("Impact", () => fetchImpactFeed(process.env.IMPACT_ACCOUNT_SID, process.env.IMPACT_AUTH_TOKEN, { limit: SYNC_LIMIT_PER_NETWORK })));
  }

  // vCommission PRODUCT feeds (e.g. Shopsy, Myntra) are hosted CSV files,
  // not part of the Publisher API. Set VCOMMISSION_PRODUCT_FEED_URLS to a
  // comma-separated list of feed URLs; each sync run pulls one, advancing
  // by cursor so a large catalogue imports across runs instead of blowing
  // memory in one go. VCOMMISSION_CAMPAIGN_IDS is the parallel comma-
  // separated list of that feed's own vCommission campaign_id (each
  // merchant is its own campaign under the one publisher account) — see
  // lib/feeds/vcommissionProducts.js's multi-campaign note.
  if (process.env.VCOMMISSION_API_KEY) {
    results.push(await syncNetwork("vCommission", () => fetchVcommissionFeed(process.env.VCOMMISSION_API_KEY, { limit: SYNC_LIMIT_PER_NETWORK })));
  }

  return results;
}

// NOTE (2026-10-04): the hourly cron that called runFullSync (vercel.json,
// /api/admin/sync) was REMOVED, stopping every affiliate feed sync — Awin,
// Impact, the vCommission API and the vCommission product feed. The admin
// "Sync now" button (POST /api/admin/sync) still works and runs whichever
// networks have credentials set. To resume automatic syncing, re-add to
// vercel.json "crons": { "path": "/api/admin/sync", "schedule": "0 * * * *" }
// (and set VCOMMISSION_PRODUCT_SYNC=on for the product feed).
