-- schema.sql
-- Run this once against your Postgres database before first deploy:
--   psql $DATABASE_URL -f schema.sql
-- or paste into your hosting provider's SQL console (Vercel Postgres,
-- Supabase, Neon all have one in their dashboard).

CREATE TABLE IF NOT EXISTS listings (
  id SERIAL PRIMARY KEY,
  brand TEXT NOT NULL,
  product TEXT NOT NULL,
  price TEXT,
  category TEXT,
  keywords TEXT[] NOT NULL DEFAULT '{}',
  network TEXT NOT NULL,           -- 'Awin' | 'Impact' | 'vCommission'
  network_link TEXT NOT NULL,
  pitch TEXT,
  status TEXT NOT NULL DEFAULT 'pending',  -- 'pending' | 'approved' | 'rejected'
  -- Phase: feed ingestion. source distinguishes a manually typed-in
  -- submission from one pulled automatically from a network's product
  -- feed. external_id is that network's own product/SKU identifier —
  -- used to detect "this is the same product on a re-sync" so the sync
  -- job updates the existing row (price, availability) instead of
  -- creating a duplicate pending listing every time it runs.
  source TEXT NOT NULL DEFAULT 'manual',   -- 'manual' | 'feed'
  external_id TEXT,
  last_synced_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- A given network + external product ID should only ever correspond to
-- one row, regardless of how many times the sync job runs.
CREATE UNIQUE INDEX IF NOT EXISTS idx_listings_network_external_id
  ON listings (network, external_id) WHERE external_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_listings_status ON listings (status);
CREATE INDEX IF NOT EXISTS idx_listings_source ON listings (source);

-- Phase: feed ingestion. One row per sync attempt, so the admin UI can
-- show "Awin: last synced 2 hours ago, 340 products, 12 new" rather than
-- syncing being an invisible background process with no audit trail.
CREATE TABLE IF NOT EXISTS feed_sync_runs (
  id SERIAL PRIMARY KEY,
  network TEXT NOT NULL,
  status TEXT NOT NULL,            -- 'success' | 'error'
  products_seen INTEGER DEFAULT 0,
  new_listings INTEGER DEFAULT 0,
  updated_listings INTEGER DEFAULT 0,
  error_message TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS microsites (
  id SERIAL PRIMARY KEY,
  title TEXT NOT NULL,
  summary TEXT,
  task_type TEXT,                  -- research | creative | technical | predictive | analysis
  learnings JSONB DEFAULT '[]',
  listing_id INTEGER REFERENCES listings(id),
  query_hash TEXT,                 -- anonymized hash, never the raw query text
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_microsites_task_type ON microsites (task_type);

-- Phase 3: real per-user daily quota tracking, replacing the in-memory
-- placeholder counter from app/api/research/route.js in Phase 2.
-- One row per (identity, day). identity is either a Clerk user ID
-- ("user_xxx") or a guest session ID stored in a cookie ("guest_xxx").
CREATE TABLE IF NOT EXISTS usage_daily (
  identity TEXT NOT NULL,
  day DATE NOT NULL,
  search_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (identity, day)
);

-- Phase 3: tracks each user's plan tier, updated by the Razorpay webhook
-- on subscription activation/cancellation. Keyed by Clerk user ID.
-- (Originally built on Stripe; switched to Razorpay because Stripe is
-- invite-only for new Indian businesses. If you already ran the old
-- schema with stripe_* columns, run:
--   ALTER TABLE user_plans DROP COLUMN IF EXISTS stripe_customer_id;
--   ALTER TABLE user_plans DROP COLUMN IF EXISTS stripe_subscription_id;
--   ALTER TABLE user_plans ADD COLUMN IF NOT EXISTS subscription_id TEXT; )
CREATE TABLE IF NOT EXISTS user_plans (
  user_id TEXT PRIMARY KEY,
  plan TEXT NOT NULL DEFAULT 'free',          -- 'free' | 'plus'
  subscription_id TEXT,                       -- Razorpay subscription ID
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);


-- Seed data matching the original prototype, so the app isn't empty on
-- first run. IMPORTANT: all three seeds start as 'pending', not
-- 'approved' — their network_link values are placeholders (containing
-- "YOUR_ID" or "...") and must not go live as real, clickable affiliate
-- links before you've replaced them with real tracking links and
-- reviewed them in the admin queue. An earlier draft of this file marked
-- two of these 'approved' directly, which would have put broken
-- placeholder links in front of real users immediately on first deploy —
-- caught and fixed before this was meant to run against a real database.
INSERT INTO listings (brand, product, price, category, keywords, network, network_link, pitch, status)
VALUES
  ('Trailhead Gear Co.', 'WeatherShell 2.0 hiking jacket', '$189', 'outdoor',
   ARRAY['hiking','jacket','rain','waterproof','outdoor','trail','coat'],
   'Awin', 'https://www.awin1.com/cread.php?awinmid=0000&awinaffid=YOUR_ID&clickref=weathershell-2',
   'Fully seam-taped 3-layer shell, 20k/20k waterproof rating, packs to the size of a water bottle.',
   'pending'),
  ('Northbeam Audio', 'Northbeam Pro wireless headphones', '$129', 'electronics',
   ARRAY['headphones','audio','wireless','earbuds','music','noise cancelling'],
   'Impact', 'https://goto.impact.com/...northbeam-pro',
   '32-hour battery, active noise cancelling, the most-returned competitor at this price is usually the loudness, not these.',
   'pending'),
  ('Wildcraft', 'Wildcraft Trailblazer 40L rucksack', '₹4,499', 'outdoor',
   ARRAY['backpack','rucksack','hiking','trek','travel','bag'],
   'vCommission', 'https://vcommission.com/aff_c?offer_id=0000&aff_id=YOUR_ID',
   'Rain cover built in, COD available, the most common complaint with imported packs is no COD option.',
   'pending')
ON CONFLICT DO NOTHING;

-- Persistent cursor so the Awin sync downloads exactly ONE advertiser feed
-- per run and advances to the next on the following run. Prevents the
-- multi-download memory spike that was killing the function.
CREATE TABLE IF NOT EXISTS sync_state (
  key TEXT PRIMARY KEY,
  value BIGINT NOT NULL DEFAULT 0
);
-- BIGINT because the vCommission product sync stores BYTE offsets into feed
-- files; the Myntra file is multi-GB and INTEGER overflows at 2,147,483,647.
-- For an existing database run: ALTER TABLE sync_state ALTER COLUMN value TYPE BIGINT;

-- Geography: which countries a listing is valid for (ISO-2 codes, e.g.
-- {IN}, {GB}, {US}). Affiliate offers are almost always geo-restricted —
-- a UK Awin merchant priced in GBP is useless (and often non-shipping) to a
-- shopper in India, and vCommission campaigns carry an explicit countries
-- list. NULL/empty means "no restriction known", which we treat as global.
ALTER TABLE listings ADD COLUMN IF NOT EXISTS regions TEXT[];
CREATE INDEX IF NOT EXISTS idx_listings_regions ON listings USING GIN (regions);

-- Makes the keyword-overlap search in findCandidateListings fast enough to
-- run on every query once the listings table holds six figures of products.
CREATE INDEX IF NOT EXISTS idx_listings_keywords ON listings USING GIN (keywords);
CREATE INDEX IF NOT EXISTS idx_listings_status_approved ON listings (status) WHERE status = 'approved';

-- Product presentation fields. An image makes a shopping recommendation
-- concrete rather than abstract, and showing the destination domain lets a
-- shopper see where an affiliate link goes before they click it.
ALTER TABLE listings ADD COLUMN IF NOT EXISTS image_url TEXT;
ALTER TABLE listings ADD COLUMN IF NOT EXISTS merchant_domain TEXT;
ALTER TABLE listings ADD COLUMN IF NOT EXISTS discount TEXT;

-- Analytics events. Deliberately coarse: we record that something happened,
-- with a rotating identity for counting unique visitors, but never the query
-- text or anything that would build a shopping profile — consistent with the
-- Privacy Policy. Search counts already live in usage_daily; this table adds
-- the things that weren't recorded anywhere: visits, affiliate clicks, and
-- searches that found no relevant partner product.
CREATE TABLE IF NOT EXISTS events (
  id BIGSERIAL PRIMARY KEY,
  event_type TEXT NOT NULL,          -- visit | affiliate_click | no_match | limit_reached | qc_shown | qc_click
  identity TEXT,                     -- guest id or Clerk user id, for unique counts
  day DATE NOT NULL DEFAULT (now() AT TIME ZONE 'utc')::date,
  listing_id INTEGER,
  network TEXT,
  country TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_events_type_day ON events (event_type, day);
CREATE INDEX IF NOT EXISTS idx_events_day ON events (day);
CREATE INDEX IF NOT EXISTS idx_events_identity ON events (identity, day);

-- =========================================================================
-- DIRECT ADVERTISER PROGRAMME
-- Brands that work with us directly rather than through Awin/Impact/
-- vCommission. We issue the tracking links, record the clicks, receive a
-- conversion postback from the advertiser, and bill the commission.
-- =========================================================================

CREATE TABLE IF NOT EXISTS advertisers (
  id SERIAL PRIMARY KEY,
  company_name TEXT NOT NULL,
  website TEXT NOT NULL,
  contact_name TEXT,
  contact_email TEXT NOT NULL,
  phone TEXT,
  gst_number TEXT,
  billing_address TEXT,
  -- 'cps' = percent of sale value, 'cpa' = flat fee per conversion
  commission_model TEXT NOT NULL DEFAULT 'cps',
  commission_rate NUMERIC(10,2) NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'INR',
  cookie_days INTEGER NOT NULL DEFAULT 30,
  -- Shared secret the advertiser sends with each conversion postback, so a
  -- third party can't fabricate sales (or suppress them) on their behalf.
  postback_secret TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',   -- pending | approved | paused | rejected
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_advertisers_status ON advertisers (status);

-- Products an advertiser wants promoted. These become listings in the normal
-- review queue, so a direct advertiser gets no shortcut past human review.
CREATE TABLE IF NOT EXISTS advertiser_products (
  id SERIAL PRIMARY KEY,
  advertiser_id INTEGER NOT NULL REFERENCES advertisers(id) ON DELETE CASCADE,
  listing_id INTEGER REFERENCES listings(id) ON DELETE SET NULL,
  product_name TEXT NOT NULL,
  destination_url TEXT NOT NULL,     -- where the shopper should land
  price TEXT,
  category TEXT,
  image_url TEXT,
  description TEXT,
  tracking_id TEXT UNIQUE NOT NULL,  -- public id used in /go/{tracking_id}
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_adv_products_advertiser ON advertiser_products (advertiser_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_adv_products_tracking ON advertiser_products (tracking_id);

-- One row per outbound click. click_id is what the advertiser echoes back in
-- the conversion postback, which is how a sale gets attributed.
CREATE TABLE IF NOT EXISTS advertiser_clicks (
  click_id TEXT PRIMARY KEY,
  advertiser_id INTEGER NOT NULL REFERENCES advertisers(id) ON DELETE CASCADE,
  product_id INTEGER REFERENCES advertiser_products(id) ON DELETE SET NULL,
  country TEXT,
  clicked_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_adv_clicks_advertiser ON advertiser_clicks (advertiser_id, clicked_at);

CREATE TABLE IF NOT EXISTS advertiser_conversions (
  id SERIAL PRIMARY KEY,
  click_id TEXT REFERENCES advertiser_clicks(click_id) ON DELETE SET NULL,
  advertiser_id INTEGER NOT NULL REFERENCES advertisers(id) ON DELETE CASCADE,
  order_id TEXT,
  order_value NUMERIC(12,2),
  currency TEXT DEFAULT 'INR',
  commission NUMERIC(12,2),
  status TEXT NOT NULL DEFAULT 'pending',  -- pending | approved | rejected | paid
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- An advertiser must not be able to report the same order twice.
  UNIQUE (advertiser_id, order_id)
);
CREATE INDEX IF NOT EXISTS idx_adv_conv_advertiser ON advertiser_conversions (advertiser_id, status);

-- Campaign attribution. Captured first-party from the landing URL so paid
-- traffic can be measured without embedding third-party trackers, which the
-- Privacy Policy rules out.
ALTER TABLE events ADD COLUMN IF NOT EXISTS utm_source TEXT;
ALTER TABLE events ADD COLUMN IF NOT EXISTS utm_medium TEXT;
ALTER TABLE events ADD COLUMN IF NOT EXISTS utm_campaign TEXT;
ALTER TABLE events ADD COLUMN IF NOT EXISTS referrer_host TEXT;
CREATE INDEX IF NOT EXISTS idx_events_utm ON events (utm_source, day);

-- =========================================================================
-- PUBLISHED ANSWERS (SEO)
-- Every research answer is already stored as an anonymised microsite record.
-- These columns hold a publishable version: a generic topic and slug, the
-- answer body, and a status so nothing goes public without review — the same
-- gate every listing passes through.
-- =========================================================================
ALTER TABLE microsites ADD COLUMN IF NOT EXISTS slug TEXT;
ALTER TABLE microsites ADD COLUMN IF NOT EXISTS topic TEXT;
ALTER TABLE microsites ADD COLUMN IF NOT EXISTS headline TEXT;
ALTER TABLE microsites ADD COLUMN IF NOT EXISTS body TEXT;
ALTER TABLE microsites ADD COLUMN IF NOT EXISTS who_for TEXT;
ALTER TABLE microsites ADD COLUMN IF NOT EXISTS who_skip TEXT;
ALTER TABLE microsites ADD COLUMN IF NOT EXISTS alternatives JSONB DEFAULT '[]';
ALTER TABLE microsites ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'draft';
ALTER TABLE microsites ADD COLUMN IF NOT EXISTS country TEXT;
ALTER TABLE microsites ADD COLUMN IF NOT EXISTS views INTEGER NOT NULL DEFAULT 0;
ALTER TABLE microsites ADD COLUMN IF NOT EXISTS published_at TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS idx_microsites_slug ON microsites (slug) WHERE slug IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_microsites_status ON microsites (status, published_at DESC);

-- Shopper ratings from the product feed. A far better quality signal than
-- price: a 4.3-star product with 900 ratings is demonstrably good at its job,
-- whatever it costs. Used to break ties when several products match a query.
ALTER TABLE listings ADD COLUMN IF NOT EXISTS rating NUMERIC(3,2);
ALTER TABLE listings ADD COLUMN IF NOT EXISTS rating_count INTEGER;

-- Marks listings whose keywords have been rewritten by the AI enricher, so
-- repeated runs move through the backlog instead of reprocessing the newest
-- rows and burning API calls on work already done.
ALTER TABLE listings ADD COLUMN IF NOT EXISTS keywords_enriched_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_listings_needs_keywords
  ON listings (id DESC) WHERE keywords_enriched_at IS NULL;

-- =========================================================================
-- Network click tracking (sub-ID plumbing).
--
-- Every outbound click to an affiliate NETWORK link (vCommission, Awin) now
-- goes through /out/[listingId], which mints a click_id, records it here,
-- and appends it to the tracked link as the network's sub-ID parameter
-- (Awin: clickref; vCommission/Trackier: p1 — VERIFY against a live
-- conversion report before relying on it). The network echoes the sub-ID
-- back in its transaction reports, which is what makes per-click conversion
-- attribution possible — the foundation for the loyalty programme.
--
-- Privacy: identity here is the same rotating user/guest identity already
-- stored with affiliate_click events. The network never receives it — only
-- the opaque click_id crosses the wire. The conversion columns stay empty
-- until a future polling cron fills them; joining CONVERSIONS back to a
-- user identity is loyalty-programme territory and must not ship before
-- the programme's opt-in consent and the Privacy Policy amendment.
-- =========================================================================
CREATE TABLE IF NOT EXISTS network_clicks (
  id SERIAL PRIMARY KEY,
  click_id TEXT NOT NULL UNIQUE,
  listing_id INTEGER REFERENCES listings(id),
  network TEXT,
  identity TEXT,                     -- clerk user id or guest id
  context TEXT,                      -- 'research' | 'answer'
  country TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Conversion matching, filled by the (future) transaction-polling cron.
  conversion_status TEXT,            -- pending | approved | declined
  order_value NUMERIC(12,2),
  commission NUMERIC(12,2),
  currency TEXT,
  network_transaction_id TEXT,       -- the network's own id, for dedupe
  matched_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_network_clicks_identity ON network_clicks (identity, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_network_clicks_listing ON network_clicks (listing_id);
-- One row per network transaction: the poller upserts on this, so a re-run
-- can never credit the same sale twice.
CREATE UNIQUE INDEX IF NOT EXISTS idx_network_clicks_txn
  ON network_clicks (network, network_transaction_id)
  WHERE network_transaction_id IS NOT NULL;

-- =========================================================================
-- Full-text search over listings (zero-cost matching).
--
-- Candidate matching previously depended entirely on the keywords array,
-- which for feed products is derived mechanically from the title and for a
-- while was "improved" by AI enrichment — an unattended per-product model
-- spend that descriptive product titles never needed. This generated
-- tsvector matches directly against title + brand + category with English
-- stemming ("powders" finds "powder"), so un-enriched listings match well
-- and the AI enricher becomes a manual, deliberate tool for the few
-- affiliate-jargon campaign titles that genuinely need it.
-- NOTE: adding a STORED generated column rewrites the table — on ~200K+
-- rows expect the ALTER to take a little while. Run it once, off-peak.
-- =========================================================================
-- Weighted: title+brand rank highest (A), category next (B), and the
-- product description/pitch lowest (C) — a query word appearing only in a
-- description is a real but weak signal ("compatible with TV" in a cable's
-- blurb must never outrank an actual TV), and ts_rank respects the weights.
ALTER TABLE listings ADD COLUMN IF NOT EXISTS search_tsv tsvector
  GENERATED ALWAYS AS (
    setweight(to_tsvector('english', coalesce(product, '') || ' ' || coalesce(brand, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(category, '')), 'B') ||
    setweight(to_tsvector('english', coalesce(pitch, '')), 'C')
  ) STORED;

CREATE INDEX IF NOT EXISTS idx_listings_search_tsv ON listings USING GIN (search_tsv);

-- =========================================================================
-- Anonymous search-query log (demand signal for inventory).
--
-- Records WHAT is being searched — deliberately never WHO searched it.
-- There is no identity column by design: the live privacy posture promises
-- no per-user shopping history, and this table must never quietly become
-- one. What it gives us is the aggregate demand signal: the top unmatched
-- queries are precisely the feeds to request from the networks next.
-- Content-filtered (prohibited) queries are never recorded at all.
-- =========================================================================
CREATE TABLE IF NOT EXISTS search_queries (
  id SERIAL PRIMARY KEY,
  query TEXT NOT NULL,
  matched BOOLEAN NOT NULL DEFAULT false,
  listing_id INTEGER,
  network TEXT,
  country TEXT,
  -- The model's own normalized "core thing being shopped for" (lib/
  -- queryIntent.js's intent.productType — e.g. "smart tv", "maxi dress"),
  -- added 2026-09-29 so trend/gap analysis can group by CATEGORY instead
  -- of fragmenting across every raw phrasing of the same search. Still
  -- anonymous — no identity ever accompanies this row, same as `query`.
  product_type TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_search_queries_created ON search_queries (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_search_queries_product_type ON search_queries (lower(trim(product_type)));

-- =========================================================================
-- Loyalty programme (opt-in).
--
-- Members earn points on purchases made through our tracked links, computed
-- from the commission the network CONFIRMS — never a flat per-order amount,
-- so the programme mathematically cannot pay out more than it earns. The
-- ledger mirrors the network conversion lifecycle exactly: pending inside
-- the return window, confirmed when the commission is approved, reversed on
-- decline. Only clicks made AFTER the member consented ever accrue — the
-- consent boundary is enforced in the earning query itself, not by policy.
-- =========================================================================
CREATE TABLE IF NOT EXISTS loyalty_members (
  user_id TEXT PRIMARY KEY,               -- Clerk user id; accounts only, never guests
  consented_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS points_ledger (
  id SERIAL PRIMARY KEY,
  user_id TEXT NOT NULL,
  click_id TEXT UNIQUE,                   -- one entry per converted click; re-polls update in place
  points NUMERIC(12,2) NOT NULL,
  status TEXT NOT NULL,                   -- pending | confirmed | reversed
  commission NUMERIC(12,2),
  currency TEXT,
  network TEXT,
  listing_id INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_points_ledger_user ON points_ledger (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS redemptions (
  id SERIAL PRIMARY KEY,
  user_id TEXT NOT NULL,
  points INTEGER NOT NULL,
  voucher_type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'requested', -- requested | fulfilled | rejected
  voucher_code TEXT,                        -- filled by admin on manual fulfilment
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  fulfilled_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_redemptions_user ON redemptions (user_id, created_at DESC);

-- Loyalty v2 additions: points now come from two sources — 'purchase'
-- (commission-derived, self-funding) and 'search' (engagement credit,
-- capped in code). Guest day-points are never stored: they're computed
-- live from usage_daily and expire by simply being recomputed tomorrow.
ALTER TABLE points_ledger ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'purchase';
ALTER TABLE points_ledger ADD COLUMN IF NOT EXISTS note TEXT;

-- WhatsApp channel: webhook message dedupe. Meta retries webhooks it
-- believes unacknowledged; without this, a slow research call would produce
-- duplicate replies to the same question.
CREATE TABLE IF NOT EXISTS wa_processed (
  message_id TEXT PRIMARY KEY,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Lifecycle checkpoints: the engagement-without-conversion gates.
-- kind 'search': blocking — every 50 lifetime picks without a purchase, a
--   feedback form (or a ₹249 recharge) unlocks the next 50.
-- kind 'click': informational — every 25 affiliate clicks without a
--   conversion, a "you've clicked N links but not purchased" prompt with a
--   feedback form. Never blocks clicks: clicks are the revenue action.
-- One row per (user, kind, block); status 'feedback' or 'paid' records how
-- it was resolved. The feedback text is the real prize — engaged non-buyers
-- telling us exactly why they don't buy.
CREATE TABLE IF NOT EXISTS user_checkpoints (
  id SERIAL PRIMARY KEY,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  block_number INTEGER NOT NULL,
  status TEXT NOT NULL,               -- feedback | paid
  feedback TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, kind, block_number)
);

-- IP-level fair-use tracking (hashed — raw IPs are never stored). Catches
-- multi-account evasion of the usage gates: limits are enforced per network
-- address as well as per account, with anyone who has ever paid or
-- purchased exempt (shared/carrier IPs must never punish paying users).
CREATE TABLE IF NOT EXISTS ip_activity (
  ip_hash TEXT NOT NULL,
  day DATE NOT NULL,
  searches INTEGER NOT NULL DEFAULT 0,
  clicks INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (ip_hash, day)
);

-- Alternative-product clicks: the demand-measurement instrument. The
-- alternatives in an answer carry NO affiliate relationship (that's the
-- trust architecture) — they link to a neutral web search — but each click
-- is recorded here as evidence for brand conversations: "your product
-- pulled N clicks on our platform" is how the catalog grows.
CREATE TABLE IF NOT EXISTS alt_clicks (
  id SERIAL PRIMARY KEY,
  brand TEXT,
  product TEXT NOT NULL,
  identity TEXT,
  context TEXT,                -- research | answer
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Plain timestamp index: an expression index on created_at::date is
-- invalid (the cast is timezone-dependent, not IMMUTABLE) — learned in
-- production 2026-07-24.
CREATE INDEX IF NOT EXISTS idx_alt_clicks_created ON alt_clicks (created_at);

-- Publication gate (2026-07-29). Corpus membership and INDEX membership are
-- different things: every answer feeds the engine, only a qualifying
-- minority earns a URL Google is allowed to see. gate_result is written for
-- every draft including failures, so thresholds can be tuned against real
-- decisions instead of guessed at.
ALTER TABLE microsites ADD COLUMN IF NOT EXISTS search_performed BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE microsites ADD COLUMN IF NOT EXISTS content_hash TEXT;
ALTER TABLE microsites ADD COLUMN IF NOT EXISTS gate_result JSONB;
ALTER TABLE microsites ADD COLUMN IF NOT EXISTS last_verified_at TIMESTAMPTZ;
ALTER TABLE microsites ADD COLUMN IF NOT EXISTS withdrawn_at TIMESTAMPTZ;
ALTER TABLE microsites ADD COLUMN IF NOT EXISTS withdrawn_reason TEXT;
CREATE INDEX IF NOT EXISTS idx_microsites_hash ON microsites (content_hash);

-- Pre-research clarifying questions (2026-08-08). Records what lib/clarify.js
-- asked and what the shopper answered, if anything — [] when the step was
-- skipped or the model judged the query already complete. Kept alongside the
-- answer for the same reason gate_result is: so the questions/answers that
-- actually shaped a pick can be reviewed later, not just trusted blind.
ALTER TABLE microsites ADD COLUMN IF NOT EXISTS clarifications JSONB DEFAULT '[]';

-- Cosmic-layer popularity gate (2026-08-19). The synthesis model's own
-- calibrated judgment of demand for this product/category — 'high' |
-- 'medium' | 'low' | 'niche' | NULL. NULL means either the model didn't
-- return a valid value, or the row predates this column: lib/publicationGate.js
-- treats NULL as "unknown, don't block" on purpose, so this can never
-- retroactively fail an already-in-flight draft.
ALTER TABLE microsites ADD COLUMN IF NOT EXISTS popularity_level TEXT;

-- =========================================================================
-- Price-drop watchlist (originally shipped 2026-08-06 as a standalone
-- "price-alerts-patch" bundle rather than edits to this file — lib/priceAlerts.js,
-- app/api/watchlist/route.js and app/api/admin/pricecheck/route.js all made
-- it into the real codebase, but this migration was left inside that patch
-- folder and never folded in here. Found and fixed 2026-08-20 during a
-- pre-migration schema audit: every table/column referenced anywhere in
-- lib/db.js, lib/priceAlerts.js and app/api/whatsapp/webhook/route.js (the
-- only three files touching raw SQL in this codebase) was cross-checked
-- against this file — this was the only gap. If you're reading this while
-- setting up a fresh database, this IS load-bearing: without it, the
-- watchlist feature and price-drop cron fail outright with "relation does
-- not exist", not a silent degrade.
--
-- Design: this deliberately does NOT add a new price-fetching job. The
-- hourly Awin/Impact/vCommission sync (app/api/admin/sync, already
-- scheduled in vercel.json) already refreshes listings.price on every run
-- — that's the real-world price feed. This feature only watches for drops
-- in numbers that are already being kept fresh, on a cron that runs
-- shortly after sync. Manually-entered listings (source='manual') won't
-- see automatic price drops since nothing refreshes their price; that's
-- expected, not a bug.
-- =========================================================================

-- One row per (identity, listing) a shopper is tracking. identity is the
-- same value used everywhere else in the app: a Clerk user id, a guest
-- cookie id, or "wa:{phone}" for the WhatsApp channel.
CREATE TABLE IF NOT EXISTS price_watches (
  id SERIAL PRIMARY KEY,
  identity TEXT NOT NULL,
  listing_id INTEGER NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
  baseline_price NUMERIC(12,2),        -- numeric price at the moment the watch was created
  baseline_price_text TEXT,            -- raw display string at watch time (for the UI)
  target_price NUMERIC(12,2),          -- optional: shopper's own "tell me at ₹X or below"
  last_checked_price NUMERIC(12,2),    -- most recent price seen by the cron
  last_notified_price NUMERIC(12,2),   -- price at the last alert sent, so we never re-notify the same price
  last_notified_at TIMESTAMPTZ,
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (identity, listing_id)
);
CREATE INDEX IF NOT EXISTS idx_price_watches_listing ON price_watches (listing_id) WHERE active;
CREATE INDEX IF NOT EXISTS idx_price_watches_identity ON price_watches (identity) WHERE active;

-- Append-only price snapshots — bounded to listings someone is actually
-- watching (not every listing on every sync), so this stays small.
CREATE TABLE IF NOT EXISTS price_history (
  id BIGSERIAL PRIMARY KEY,
  listing_id INTEGER NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
  price NUMERIC(12,2),
  checked_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_price_history_listing ON price_history (listing_id, checked_at DESC);

-- One row per notification actually sent (or shown in-app), so the Alerts
-- panel has something durable to render and a re-run of the cron can't
-- double-notify for the same drop.
CREATE TABLE IF NOT EXISTS price_alerts (
  id SERIAL PRIMARY KEY,
  watch_id INTEGER NOT NULL REFERENCES price_watches(id) ON DELETE CASCADE,
  identity TEXT NOT NULL,
  listing_id INTEGER NOT NULL,
  old_price NUMERIC(12,2),
  new_price NUMERIC(12,2),
  channel TEXT NOT NULL DEFAULT 'inapp',   -- 'whatsapp' | 'inapp'
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  seen_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_price_alerts_identity ON price_alerts (identity, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_price_alerts_unseen ON price_alerts (identity) WHERE seen_at IS NULL;

-- =========================================================================
-- REWARDS ENGINE REDESIGN (2026-08-25): flat points, points-driven Plus
-- upgrade, and RBI-mandated KYC on gift voucher redemption.
-- =========================================================================

-- loyalty_members.kyc_* is the durable "on file" profile — collected once,
-- reused/prefilled on every later redemption per RBI rules for gift
-- vouchers issued in India, but always re-shown and re-confirmed there
-- (see requestRedemption in lib/db.js). Nullable/additive: existing members
-- have none until their first redemption under this policy.
ALTER TABLE loyalty_members ADD COLUMN IF NOT EXISTS kyc_name TEXT;
ALTER TABLE loyalty_members ADD COLUMN IF NOT EXISTS kyc_mobile TEXT;
ALTER TABLE loyalty_members ADD COLUMN IF NOT EXISTS kyc_email TEXT;
ALTER TABLE loyalty_members ADD COLUMN IF NOT EXISTS kyc_address TEXT;
ALTER TABLE loyalty_members ADD COLUMN IF NOT EXISTS kyc_updated_at TIMESTAMPTZ;

-- =========================================================================
-- ROW LEVEL SECURITY (2026-08-25) — closes a real hole flagged by Supabase's
-- security advisor: Supabase runs PostgREST (an auto-generated REST API)
-- against every table in the `public` schema by default, REGARDLESS of
-- whether the app uses it. This app never uses PostgREST or the Supabase
-- client — every query in lib/db.js goes over `pg` straight to Postgres —
-- but the anon/authenticated PostgREST roles could still read or write
-- every one of these tables directly over HTTP with the project's anon
-- key, completely bypassing every gate/cap/admin-check this app enforces
-- in application code, until RLS is turned on.
--
-- Enabling RLS with ZERO policies is the fix, not a half-measure: Postgres
-- then denies ALL access to anon/authenticated by default (no policy = no
-- rows), while this app is completely unaffected — DATABASE_URL connects
-- as the `postgres` role (see the pooler connection string in Vercel),
-- which has BYPASSRLS and always did, RLS or not. If a table genuinely
-- needs PostgREST/anon access later (none currently do), add an explicit
-- policy for it then — don't disable RLS to work around this.
-- =========================================================================
ALTER TABLE listings ENABLE ROW LEVEL SECURITY;
ALTER TABLE feed_sync_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE microsites ENABLE ROW LEVEL SECURITY;
ALTER TABLE usage_daily ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE sync_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE events ENABLE ROW LEVEL SECURITY;
ALTER TABLE advertisers ENABLE ROW LEVEL SECURITY;
ALTER TABLE advertiser_products ENABLE ROW LEVEL SECURITY;
ALTER TABLE advertiser_clicks ENABLE ROW LEVEL SECURITY;
ALTER TABLE advertiser_conversions ENABLE ROW LEVEL SECURITY;
ALTER TABLE network_clicks ENABLE ROW LEVEL SECURITY;
ALTER TABLE search_queries ENABLE ROW LEVEL SECURITY;
ALTER TABLE loyalty_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE points_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE redemptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE wa_processed ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_checkpoints ENABLE ROW LEVEL SECURITY;
ALTER TABLE ip_activity ENABLE ROW LEVEL SECURITY;
ALTER TABLE alt_clicks ENABLE ROW LEVEL SECURITY;
ALTER TABLE price_watches ENABLE ROW LEVEL SECURITY;
ALTER TABLE price_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE price_alerts ENABLE ROW LEVEL SECURITY;

-- redemptions.kyc_* is an immutable per-redemption SNAPSHOT of what was
-- shown and confirmed at that moment — the RBI-relevant audit record, kept
-- even if the member's on-file profile changes later.
ALTER TABLE redemptions ADD COLUMN IF NOT EXISTS kyc_name TEXT;
ALTER TABLE redemptions ADD COLUMN IF NOT EXISTS kyc_mobile TEXT;
ALTER TABLE redemptions ADD COLUMN IF NOT EXISTS kyc_email TEXT;
ALTER TABLE redemptions ADD COLUMN IF NOT EXISTS kyc_address TEXT;
ALTER TABLE redemptions ADD COLUMN IF NOT EXISTS kyc_confirmed_at TIMESTAMPTZ;
-- State for the redemption address, encrypted (2026-12-13).
ALTER TABLE redemptions ADD COLUMN IF NOT EXISTS kyc_state TEXT;
ALTER TABLE loyalty_members ADD COLUMN IF NOT EXISTS kyc_state TEXT;

-- KYC name split into first/last (2026-08-25) — the RBI KYC step now
-- collects these as two fields rather than one free-text name. kyc_name
-- above is superseded going forward but kept in place (nullable, unused by
-- new code) rather than dropped, since it's harmless and avoids any risk
-- to whatever the handful of pre-existing rows already hold.
ALTER TABLE loyalty_members ADD COLUMN IF NOT EXISTS kyc_first_name TEXT;
ALTER TABLE loyalty_members ADD COLUMN IF NOT EXISTS kyc_last_name TEXT;
ALTER TABLE redemptions ADD COLUMN IF NOT EXISTS kyc_first_name TEXT;
ALTER TABLE redemptions ADD COLUMN IF NOT EXISTS kyc_last_name TEXT;

-- Category/gap trend analysis (2026-09-29) — see search_queries' own
-- product_type comment above.
ALTER TABLE search_queries ADD COLUMN IF NOT EXISTS product_type TEXT;
CREATE INDEX IF NOT EXISTS idx_search_queries_product_type ON search_queries (lower(trim(product_type)));

-- =========================================================================
-- REFERRAL PROGRAMME (2026-09-12)
--
-- A registered user shares their own link via their own WhatsApp (a wa.me
-- deep link — we never send anything ourselves, never see the friend's
-- phone number; see app/api/referrals/route.js). Each confirmed NEW
-- registration earns the referrer a flat number of points (see
-- REFERRALS.POINTS_PER_REFERRAL in lib/constants.js), capped at
-- REFERRALS.MAX_REFERRALS successful referrals per referrer for life.
--
-- Deliberately no per-click tracking table here (unlike network_clicks) —
-- nothing here needs per-click revenue/analytics the way affiliate clicks
-- do. The /r/[code] landing route only sets a cookie; the only thing ever
-- written to the database is a CONFIRMED, credited referral.
-- =========================================================================
CREATE TABLE IF NOT EXISTS referral_codes (
  user_id TEXT PRIMARY KEY,          -- the referrer's Clerk user id
  code TEXT NOT NULL UNIQUE,         -- short shareable code (8 hex chars)
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- referred_user_id UNIQUE is the core anti-double-credit guard: a person
-- can complete exactly one successful referral, ever, no matter how many
-- times a confirm attempt fires (page reloads, retries, etc.).
CREATE TABLE IF NOT EXISTS referrals (
  id SERIAL PRIMARY KEY,
  referrer_user_id TEXT NOT NULL,
  referred_user_id TEXT NOT NULL UNIQUE,
  code TEXT NOT NULL,
  points INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_referrals_referrer ON referrals (referrer_user_id, created_at DESC);

ALTER TABLE referral_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE referrals ENABLE ROW LEVEL SECURITY;

-- =========================================================================
-- CUSTOMER IDENTITY — decoupled from Clerk (2026-09-22, RBI data
-- localization fix)
--
-- Clerk (US-hosted, no India data-residency option) previously held the
-- real sign-up phone number as the account identifier — flagged by Pine
-- Labs' compliance team as a violation of RBI's 2018 payment-data
-- localization circular ("customer data" tied to a payment system, which
-- this platform's Qwikcilver voucher issuance is). This table is the one
-- place the real phone number now lives: India-hosted, encrypted, same
-- pattern as the existing redemptions.kyc_* columns
-- (lib/piiCrypto.js's encryptPII/decryptPII). Clerk still issues the
-- session/JWT (clerk_user_id is still what every route's auth() call
-- returns) — it just never sees the real number. See lib/phoneAuth.js and
-- app/api/auth/*.
CREATE TABLE IF NOT EXISTS user_identities (
  clerk_user_id TEXT PRIMARY KEY,
  phone_encrypted TEXT NOT NULL,       -- encryptPII() — same as kyc_mobile
  phone_hash TEXT NOT NULL UNIQUE,     -- sha256(salt + phone), lookup only, never reversed
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_user_identities_phone_hash ON user_identities (phone_hash);

-- 2026-09-27: switched from self-issued OTPs to MSG91's own OTP
-- Verification API (control.msg91.com/api/v5/otp + /otp/verify) — MSG91
-- now generates, stores, and verifies the code itself; we never see or
-- hash it. This does NOT reopen the RBI compliance gap: that was about
-- the *persistent* phone+identity record living on non-India (Clerk)
-- infrastructure, which user_identities above still fixes. MSG91 is an
-- Indian SMS/OTP provider that necessarily sees the phone number to
-- deliver the text (true of any SMS gateway) and holds the OTP itself
-- only as a disposable few-minute challenge, not an identity record.
--
-- This table is now just a send-cooldown log — one row per OTP SEND
-- attempt, so a phone number (or a script hammering our endpoint) can't
-- be used to run up real MSG91 SMS charges, independent of whatever
-- retry limit MSG91 itself enforces. No OTP or its hash is stored here
-- at all anymore.
CREATE TABLE IF NOT EXISTS phone_otp_sends (
  id SERIAL PRIMARY KEY,
  phone_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_phone_otp_sends_phone_hash ON phone_otp_sends (phone_hash, created_at DESC);

ALTER TABLE user_identities ENABLE ROW LEVEL SECURITY;
ALTER TABLE phone_otp_sends ENABLE ROW LEVEL SECURITY;

-- DPDP Act, 2023 data-principal requests (access/correction/erasure),
-- added 2026-09-29. Privacy Policy section 8 already offered an
-- email-based path (deploy@pibitsai.com); this is the self-service,
-- TRACKED version of the same right — a real record of what was asked
-- and when it was resolved, not just an inbox. Fulfilment itself
-- (compiling an export, actually deleting rows) stays a manual admin
-- action for now — reasonable at this account scale, and DPDP requires
-- a working channel to submit/track requests, not full automation.
CREATE TABLE IF NOT EXISTS privacy_requests (
  id SERIAL PRIMARY KEY,
  clerk_user_id TEXT NOT NULL,
  request_type TEXT NOT NULL,           -- 'access' | 'delete'
  status TEXT NOT NULL DEFAULT 'pending', -- 'pending' | 'fulfilled' | 'rejected'
  note TEXT,                            -- admin note on resolution
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_privacy_requests_user ON privacy_requests (clerk_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_privacy_requests_status ON privacy_requests (status, created_at DESC);
ALTER TABLE privacy_requests ENABLE ROW LEVEL SECURITY;

-- Promotional/marketing consent (2026-09-29), tracked SEPARATELY from
-- the mandatory account/service consent gate — DPDP requires consent
-- for a new purpose like marketing to be its own specific, freely
-- given, unbundled choice, never folded into the checkbox that gates
-- using the service at all. SMS consent uses the phone already on file
-- (user_identities) — nothing extra to collect. Email consent is
-- opt-in only at redemption time (the one place an email is ever
-- collected — see redemptions.kyc_email) but can be turned off any
-- time from the account's Privacy tab.
--
-- IMPORTANT: consent being on here does NOT mean promotional SMS is
-- actually being sent. lib/constants.js's MARKETING_SMS_LIVE gates
-- that separately, and stays false until a PROMOTIONAL-category DLT
-- header/template is registered with MSG91 — the existing SLLMSH
-- header/template (lib/phoneAuth.js) is transactional-only (OTP), and
-- TRAI prohibits sending promotional content through a transactional
-- header. Consent is collected and tracked now so it's ready the
-- moment that registration is done.
CREATE TABLE IF NOT EXISTS marketing_consent (
  clerk_user_id TEXT PRIMARY KEY,
  sms_consent BOOLEAN NOT NULL DEFAULT false,
  sms_consent_at TIMESTAMPTZ,
  email_consent BOOLEAN NOT NULL DEFAULT false,
  email_consent_at TIMESTAMPTZ,
  marketing_email_encrypted TEXT,      -- encryptPII(), same pattern as redemptions.kyc_email
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE marketing_consent ENABLE ROW LEVEL SECURITY;
-- When the member was asked about SMS, whatever they answered (2026-12-14).
ALTER TABLE marketing_consent ADD COLUMN IF NOT EXISTS sms_asked_at TIMESTAMPTZ;
-- WhatsApp is a separate permission from SMS (2026-12-26).
ALTER TABLE marketing_consent ADD COLUMN IF NOT EXISTS whatsapp_consent BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE marketing_consent ADD COLUMN IF NOT EXISTS whatsapp_consent_at TIMESTAMPTZ;
ALTER TABLE marketing_consent ADD COLUMN IF NOT EXISTS whatsapp_asked_at TIMESTAMPTZ;
-- How many times someone who said no has been asked again (at most two).
ALTER TABLE marketing_consent ADD COLUMN IF NOT EXISTS marketing_reasks INT NOT NULL DEFAULT 0;

-- Qwikcilver's own UAT feedback (2026-09-30): manually re-checking Order
-- Status from the partner testing console (app/api/partner/qwikcilver-uat)
-- creates a real hit on their server every click, with no limit. Capped
-- per refno rather than globally — a tester legitimately needs to check
-- several DIFFERENT test orders, just not hammer the same one — enforced
-- server-side (not just a disabled button) since that's the only place
-- it can't be bypassed.
CREATE TABLE IF NOT EXISTS partner_order_status_checks (
  refno TEXT PRIMARY KEY,
  checks INTEGER NOT NULL DEFAULT 0,
  first_checked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_checked_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE partner_order_status_checks ENABLE ROW LEVEL SECURITY;

-- =========================================================================
-- Live price checks (2026-10-04). NOTE: the price-drop watchlist that first
-- motivated this was removed the same day; price_watches/price_alerts/
-- price_history above are now dormant (kept for the data export), and checks
-- run only for listings surfaced as a research pick (lib/livePrice.js).
-- The affiliate feeds don't keep prices
-- fresh (the vCommission feed is imported once; the hourly sync only adds
-- new products), so watched and picked listings are re-priced by reading the
-- merchant's own product page (lib/priceProbe.js). These two columns record
-- when that last happened and how it went, so it is rate-limited per listing
-- and so a blocked/unsupported merchant isn't retried every hour.
-- Nullable, no default: instant even on a very large listings table, and
-- the code works (less efficiently) until it is applied.
-- =========================================================================
ALTER TABLE listings ADD COLUMN IF NOT EXISTS price_checked_at TIMESTAMPTZ;
ALTER TABLE listings ADD COLUMN IF NOT EXISTS price_check_status TEXT;

-- =========================================================================
-- Payment documents (2026-10-14): a receipt or GST tax invoice per platform
-- fee payment. doc_type is 'tax_invoice' only when GST_GSTIN is configured
-- (lib/gst.js); otherwise 'receipt' with no tax shown. Numbers are
-- consecutive per financial year and doc_type, as GST requires: seq is
-- assigned in the same INSERT that creates the row, and UNIQUE (doc_type,
-- fy, seq) means a concurrent duplicate loses instead of reusing a number.
-- razorpay_payment_id is UNIQUE so a webhook retry can't issue a second
-- document for one payment. Amounts are in paise.
-- =========================================================================
CREATE TABLE IF NOT EXISTS payment_documents (
  id SERIAL PRIMARY KEY,
  user_id TEXT NOT NULL,
  razorpay_payment_id TEXT NOT NULL UNIQUE,
  razorpay_link_id TEXT,
  kind TEXT NOT NULL DEFAULT 'platform_fee',
  doc_type TEXT NOT NULL,               -- 'tax_invoice' | 'receipt'
  fy TEXT NOT NULL,                     -- '26-27'
  seq INTEGER NOT NULL,
  doc_number TEXT NOT NULL,             -- 'SLM/26-27/000001' (<= 16 chars)
  amount_paise INTEGER NOT NULL,        -- what the shopper paid (GST-inclusive)
  taxable_paise INTEGER,
  cgst_paise INTEGER,
  sgst_paise INTEGER,
  igst_paise INTEGER,
  gst_rate NUMERIC(5,2),
  supplier_gstin TEXT,
  sac TEXT,
  place_of_supply TEXT,                 -- GST state code
  description TEXT NOT NULL,
  paid_at TIMESTAMPTZ NOT NULL,
  issued_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (doc_type, fy, seq)
);
CREATE INDEX IF NOT EXISTS idx_payment_documents_user ON payment_documents (user_id, issued_at DESC);
ALTER TABLE payment_documents ENABLE ROW LEVEL SECURITY;
-- Customer name and address as printed on the invoice, encrypted (2026-12-13).
ALTER TABLE payment_documents ADD COLUMN IF NOT EXISTS recipient_enc TEXT;

-- Billing details collected before each platform-fee payment, encrypted.
CREATE TABLE IF NOT EXISTS billing_details (
  user_id TEXT PRIMARY KEY,
  details_enc TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE billing_details ENABLE ROW LEVEL SECURITY;

-- =========================================================================
-- Testimonials (2026-10-18): a signed-in member can leave ONE rating (1-5) and
-- a short comment about the platform. It is hidden until an admin approves
-- it; approved ones appear on the homepage for everyone. Editing a published
-- testimonial sends it back to 'pending'. display_name is whatever the member
-- chose to be shown as (never taken from their account), and publishing_consent
-- records their explicit agreement to public display.
-- =========================================================================
CREATE TABLE IF NOT EXISTS testimonials (
  id SERIAL PRIMARY KEY,
  user_id TEXT NOT NULL UNIQUE,
  rating SMALLINT NOT NULL CHECK (rating BETWEEN 1 AND 5),
  comment TEXT NOT NULL,
  display_name TEXT,
  publishing_consent BOOLEAN NOT NULL DEFAULT false,
  status TEXT NOT NULL DEFAULT 'pending',       -- 'pending' | 'approved' | 'rejected'
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  approved_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_testimonials_status ON testimonials (status, approved_at DESC);
ALTER TABLE testimonials ENABLE ROW LEVEL SECURITY;

-- =========================================================================
-- Shopping list (2026-10-22): items a shopper has decided to buy, collected
-- across searches. An item is either an affiliate listing (listing_id, bought
-- through the tracked /out link) and/or a generic product term (qc_term) that
-- the quick-commerce handoff links search for ("whey protein"). Keyed by
-- identity (Clerk user id, or the guest cookie id; a guest's items are merged
-- into the account on sign-in). Max 50 items per identity (enforced in code).
-- =========================================================================
CREATE TABLE IF NOT EXISTS shopping_list_items (
  id SERIAL PRIMARY KEY,
  identity TEXT NOT NULL,
  listing_id INTEGER REFERENCES listings(id) ON DELETE SET NULL,
  qc_term TEXT,
  title TEXT NOT NULL,
  bought BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (listing_id IS NOT NULL OR qc_term IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_shopping_list_listing ON shopping_list_items (identity, listing_id) WHERE listing_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_shopping_list_term ON shopping_list_items (identity, lower(qc_term)) WHERE listing_id IS NULL AND qc_term IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_shopping_list_identity ON shopping_list_items (identity, created_at DESC);
ALTER TABLE shopping_list_items ENABLE ROW LEVEL SECURITY;

-- SMS follow-ups to new members: one row per member per message (day2, day7).
CREATE TABLE IF NOT EXISTS sms_followups (
  clerk_user_id TEXT NOT NULL,
  stage TEXT NOT NULL,
  status TEXT NOT NULL,              -- sending | sent | failed | unknown
  detail TEXT,
  sent_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (clerk_user_id, stage)
);
ALTER TABLE sms_followups ENABLE ROW LEVEL SECURITY;

ALTER TABLE microsites ADD COLUMN IF NOT EXISTS page_note TEXT;  -- what happened when the long page text was attempted

-- =========================================================================
-- DPDP consent record (2026-12-18). One row per member per consent version,
-- written when they register (or, for older members, the first time they are
-- asked). It is the evidence of what was agreed to and when. Created lazily by
-- lib/db.js as well, so deploying the code is enough.
-- =========================================================================
CREATE TABLE IF NOT EXISTS dpdp_consents (
  id BIGSERIAL PRIMARY KEY,
  clerk_user_id TEXT NOT NULL,
  version TEXT NOT NULL,
  source TEXT NOT NULL,            -- 'signup' (ticked box) | 'signup_notice' (notice line) | 'existing_member'
  ip_hash TEXT,
  given_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  withdrawn_at TIMESTAMPTZ,
  UNIQUE (clerk_user_id, version)
);
ALTER TABLE dpdp_consents ENABLE ROW LEVEL SECURITY;

-- "Steal a Deal" offer claims (2026-12-30, lib/deal.js; also created on first use).
CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS deal_claims (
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
);
CREATE UNIQUE INDEX IF NOT EXISTS deal_claims_order ON deal_claims (lower(order_id)) WHERE status <> 'rejected';
CREATE TABLE IF NOT EXISTS deal_proofs (
  claim_id INTEGER NOT NULL REFERENCES deal_claims(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,                     -- order | delivered
  mime TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  data_encrypted TEXT NOT NULL,
  uploaded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (claim_id, kind)
);
ALTER TABLE app_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE deal_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE deal_proofs ENABLE ROW LEVEL SECURITY;
