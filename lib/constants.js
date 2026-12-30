// lib/constants.js — shared across server and client components.
// SEED_LISTINGS below is now superseded by the database (see schema.sql).
// ALTERNATIVES_POOL is still used client-side for the "we also considered"
// comparison until that logic is also moved server-side (a reasonable next
// iteration once real listing volume makes a static pool insufficient).

// REMOVED (2026-08-25): there is no more Plus plan, no upgrade button, and
// no subscription to switch on. Rewards now run on a single flat mechanic
// — see LOYALTY.PLATFORM_FEE_INR below — with no membership tier at all.
// Kept as `false` (rather than deleted) only because a couple of legacy
// UI branches still check it defensively; every one of them should read
// false here and render nothing.
export const SHOW_UPGRADE = false;

// The direct-advertiser programme is built but not launched. Focus for now is
// users and the established affiliate networks; this switches on the public
// application form and the advertiser dashboard when we're ready to sell.
export const SHOW_ADVERTISERS = false;

// The old "For Brands" form pointed at affiliate networks, which most direct
// brands aren't on. Superseded by the advertiser programme above.
export const SHOW_BRANDS_FORM = false;

// German-market support (UI translations, German AI answers, German legal
// pages, German keyword enrichment) is built but PAUSED until the German
// legal work is validated — the Impressum is missing (§5 TMG) and the legal
// translations are unreviewed, both of which carry Abmahnung risk if the site
// is directed at the German market. While false, every visitor gets English.
// The translations and legalDe.js are kept intact so this is a one-line
// re-enable once a German-qualified review has happened.
export const ENABLE_GERMAN = false;

// AI keyword enrichment burned real money rewriting keywords for hundreds of
// thousands of feed products whose titles are already descriptive — the
// mechanical deriveKeywords() plus Postgres full-text search (search_tsv in
// findCandidateListings) match those fine at zero marginal cost. While this
// is false the hourly enrichment cron is a no-op (its vercel.json entry is
// also removed); the MANUAL "Generate keywords" admin button still works, so
// a deliberate, bounded run over the handful of listings that genuinely need
// it — affiliate-jargon campaign titles like "Trunativ.co Ecommerce CPS" —
// is one click and roughly one API call, not an unattended standing spend.
export const ENABLE_AI_KEYWORDS = false;

// vCommission campaigns whose products must NOT be recommended, shown or
// linked (the programme is paused on the network's side, so a click earns
// nothing). Matched on the campaign_id inside each listing's tracking link.
// 11008 = Shopsy and 10882 = Myntra, both paused 2026-12-09 (Tata CLiQ, 10240,
// replaces them). Rows stay in the database untouched, so
// resuming is removing the id here (or setting PAUSED_VCOMMISSION_CAMPAIGNS in
// the environment to a comma list, which overrides this default; empty string
// means nothing is paused).
export const PAUSED_VCOMMISSION_CAMPAIGNS = (
  process.env.PAUSED_VCOMMISSION_CAMPAIGNS !== undefined
    ? process.env.PAUSED_VCOMMISSION_CAMPAIGNS
    : "11008,10882"
)
  .split(",")
  .map((s) => s.trim())
  .filter((s) => /^\d+$/.test(s));

// Loyalty programme economics — flat platform-fee model (2026-08-25,
// explicit direction, replacing BOTH the earlier Plus-subscription design
// AND the Increase-Usage design that preceded it). No membership tier.
// Points mostly come from search and click activity, with one deliberate
// exception below.
//
// Why purchases mostly don't count: never honestly verifiable at scale.
// Only Awin's conversion feed is confirmed working; vCommission's own
// conversions endpoint was never verified; Amazon Associates has no
// self-serve conversion API at all. Rather than gate anything on a signal
// we usually don't have yet when the decision needs to be made, purchases
// played no role in rewards at all — until 2026-09, when vCommission
// started sending piBits a periodic report of actual confirmed purchases
// with commission paid. That's a human-verified signal, not an unverified
// automated one — the exact problem this comment describes — so it gets
// its own narrow exception: an admin reads that report and manually
// confirms each purchase (see VCOMMISSION_PURCHASE_POINTS_RATE below and
// lib/db.js's creditVcommissionPurchasePoints), rather than trusting an
// automated feed. Awin/Impact/Amazon purchases still earn nothing — this
// is vCommission (Shopsy/Myntra) only, and stays that way until another
// network's confirmation can be similarly trusted.
//
// Why no membership tier: earning was the free part all along; nothing
// ever cost the business anything until a block was actually paid for, so
// there was nothing left for a separate subscription to unlock. Removing
// it removed the Increase-Usage machinery with it — see lib/db.js's
// creditSearchPoints/creditClickPoints for the single mechanism that
// replaced both: points accumulate freely up to the next unpaid 250-point
// boundary, then pause — for every account, no exceptions — until the
// platform fee for that block is paid. A completed, paid block never
// re-locks; it's a one-way ratchet per user, not a subscription.
export const LOYALTY = {
  POINT_VALUE_INR: 1,        // 1 point = ₹1 of voucher value

  // Flat points, identical rate for every account — no plan, no
  // multiplier. Guest points are a day-expiring teaser (never stored —
  // computed live, vanish at midnight unless the person registers). Click
  // points are still credited once per product per day, because uncapped
  // identical clicks would be a self-service points mint.
  POINTS: {
    GUEST_PER_PICK: 10,      // shown as "expiring today" — converts on signup
    SEARCH: 5,                // every research pick, registered users
    CLICK: 10,                // per affiliate-link click, once per product/day
  },

  // vCommission (Shopsy/Myntra) purchase points, admin-attested (2026-09).
  // NOT flat like the above — 25% of whatever commission the admin entered
  // for that specific confirmed purchase, per creditVcommissionPurchasePoints
  // in lib/db.js. INTERNAL ONLY: this rate is never disclosed in the Terms
  // of Use or anywhere user-facing (explicit instruction) — the public copy
  // only ever says "you may earn points," never the percentage.
  VCOMMISSION_PURCHASE_POINTS_RATE: 0.25,

  // The block size. Earning pauses at every multiple of this (250, 500,
  // 750, ...) until that specific block's platform fee is paid — see
  // creditSearchPoints/creditClickPoints in lib/db.js for the ceiling
  // formula. Also the smallest voucher denomination, deliberately the same
  // number: the fee gate and the first real reward land at the same total
  // on purpose.
  POINTS_BLOCK_SIZE: 250,

  // The one price in the whole system. Charged once per 250-point block,
  // every time, for every account — no discount for being a long-time
  // member, no exemption for any usage pattern. Sized against realistic
  // usage (see the rewards pricing matrix): comfortably covers a mixed
  // search+click pattern and anything more click-heavy than that, with a
  // small known shortfall only against pure, click-free searching, which
  // is also the least likely pattern to be anything other than a genuine
  // shopper who hasn't found something to click yet.
  // ₹399 INCLUSIVE of GST (was ₹349, 2026-10-14). This is the amount charged
  // and shown everywhere; the invoice decomposes it (lib/gst.js) — GST is
  // never added on top.
  PLATFORM_FEE_INR: 399,

  // Network-level fair use, rolling 30 days, hashed IPs. Deliberately more
  // generous than a single account's pace would ever need (shared carrier
  // IPs), and unrelated to the platform-fee mechanic above — this is a
  // pure anti-automation backstop, not a monetisation lever.
  IP_GATE: { windowDays: 30, searches: 120, clicks: 60 },

  // --- Redemption ---
  // Available to any account with a sufficient PAID (unlocked) balance —
  // see requestRedemption in lib/db.js. Because earning itself can never
  // cross an unpaid block boundary, any balance that exists was, by
  // construction, already paid for; redemption needs no separate gate.
  // The higher tiers (2000/5000) exist for the travel brands — a ₹5,000
  // MakeMyTrip voucher is a real aspiration target, which is exactly what a
  // visible-to-everyone prize wall needs at the top. All brands technically
  // accept all denominations under manual fulfilment.
  DENOMINATIONS: [250, 500, 1000, 2000, 5000],
  VOUCHER_CATALOG: [
    // Only brands that exist on the PRODUCTION Qwikcilver account and have an
    // SKU in lib/vouchers/qwikcilver.js (checked 2026-12-10). Add more here
    // only once they are provisioned and mapped there.
    { brand: "Amazon Pay", category: "Shopping" },
    { brand: "Nykaa", category: "Beauty & Fashion" },
    { brand: "BigBasket", category: "Groceries" },
    { brand: "MakeMyTrip", category: "Travel" },
    { brand: "BookMyShow", category: "Entertainment" },
  ],
};

// Referral programme (2026-09-12) — a registered user shares their own
// link via their own WhatsApp; each CONFIRMED new registration (a
// genuinely new account, not an existing user clicking the link later —
// see app/api/referrals/route.js's freshness check) earns the referrer a
// flat number of points, capped for life. Points still respect the same
// 250-point block ceiling as every other source, for consistency with how
// the rest of the rewards model works.
export const REFERRALS = {
  POINTS_PER_REFERRAL: 25,
  MAX_REFERRALS: 10,
};

// THE DAILY PICK RULE (simplified 2026-08-25 — there is no plan tier left
// to branch on):
//
//   guest        → 8 a day. Web search now requires an account (2026-12-18), so
//                  this only matters for any channel that still allows guests.
//   signed in    → no daily cap, ever. Research is never limited, at any
//                  point, for any registered account — the only lever
//                  left in the whole rewards system is whether NEW POINTS
//                  keep accumulating (LOYALTY.PLATFORM_FEE_INR, enforced
//                  in creditSearchPoints/creditClickPoints), which never
//                  touches search access itself.
//   admin        → no daily cap.
export function dailyPickLimit({ signedIn, isAdmin = false }) {
  if (isAdmin) return -1;
  if (!signedIn) return PLANS.free.searches;
  return -1;
}

export const PLANS = {
  free: {
    name: "Free",
    searches: 8,
    savedPicks: 20,
    price: 0,
    features: ["Unlimited picks a day once registered", "Top pick + alternatives", "Save up to 20 picks"],
  },
};

export const ALTERNATIVES_POOL = [
  { name: "REI Co-op Rainier rain jacket", price: "$110", note: "cheaper, heavier fabric, no pit zips", sponsored: false },
  { name: "Patagonia Torrentshell 3L", price: "$179", note: "similar weight, better known brand, less packable", sponsored: false },
  { name: "Arc'teryx Beta LT", price: "$400", note: "best-in-class but more than double the price for most hikers' needs", sponsored: false },
  { name: "Sony WH-CH720N", price: "$99", note: "cheaper, noticeably weaker ANC", sponsored: false },
  { name: "Sennheiser Accentum", price: "$179", note: "better mic quality, $50 more", sponsored: false },
  { name: "La Roche-Posay Anthelios", price: "$36", note: "stronger SPF formula, more expensive, slight white cast", sponsored: false },
  { name: "Osprey Talon 33", price: "$150", note: "more durable build, heavier, costs more", sponsored: false },
];

export const PRIVACY_POLICY = `Privacy Policy — SearchLLM.shop
Operated by piBits AI Solutions Pvt Ltd, Noida, India
Last updated: December 2026

1. WHO WE ARE
SearchLLM.shop is operated by piBits AI Solutions Pvt Ltd, Noida, India. Contact us at deploy@pibitsai.com for any question about this policy, your data, or your account — this address also serves as our Grievance Officer contact under India's Digital Personal Data Protection Act, 2023 (see section 8).

2. WHAT THIS SITE DOES
We research a shopping question, give you one clear pick with the reasoning behind it, and show the alternatives we did not pick and why. Some results include a brand we have an affiliate relationship with, tracked through a third-party network (Awin, Impact, or vCommission). We label every one of those clearly. Payment never changes which option we rank as the best pick — an affiliate relationship only determines whether a tracked link may appear beneath a recommendation that exists independently of it.

3. WHAT WE COLLECT
Your searches: your query text is processed to answer your question. We also keep the text of search queries in a strictly anonymous log — never linked to you, your account, your session, or your device — so we can see which products people are looking for and add coverage for them. The only context stored with a logged query is your approximate country and whether we had a relevant product to show. Queries blocked by our content filter are never stored at all — see the Terms of Use, section 6, for the full list of what we refuse to research or recommend (including, among others, medicines, weapons, adult content, and contraband, terrorism-related, or unlawful propaganda material).
Registered users: you register with your mobile number only — registration itself does not collect your name — plus a daily count of how many searches you have run. Authentication is handled by our identity provider, including sending an SMS verification code to confirm you own the mobile number you registered with; we never see or store your password (where one is used as part of that verification, it is set and checked entirely by our identity provider, never visible to us). Registering is required to search. The registration window tells you, with links to both, that by creating an account you agree to the Terms of Use and this Privacy Policy. By creating an account you agree that we may use your mobile number and your activity on the site to create your account, answer your searches, run the rewards programme and offers, keep the service safe, and text you about your account (sign-in codes, your points, and when a gift voucher is ready). We keep a record of when you did so and which version of this policy it was, so we can show it if asked. You can withdraw it at any time through the "Privacy" section of your account or by emailing deploy@pibitsai.com; without it we cannot provide the service, so withdrawing means your account is deleted as described in section 7.
Your mobile number is collected solely to administer your account and the rewards programme described in section 6A — most importantly, to have your mobile already on file before you ever try to redeem a gift voucher (section 6AC), which legally requires it. Your first and last name are collected separately, fresh at the moment of every redemption, for the same reason your email is (section 6AC) — not stored as an ordinary account profile field. None of this is shared with any advertiser, affiliate partner or brand, or used for any purpose outside this platform, with one narrow, opt-in exception: if you separately and explicitly turn on promotional messages (section 6D), we may text your registered mobile number with offers or updates. This never happens unless you switch it on yourself, and you can switch it back off at any time. Your mobile number is fixed to the one you signed in with and cannot be changed within the app.
We do not collect an email address at registration. We ask for one in two places: before a platform-fee payment, for your tax invoice (section 6), and at the moment you redeem a gift voucher (section 6AC). Neither is part of your everyday account profile.
We do not build a profile of your shopping history, and we do not track you across other websites.

4. WE DO NOT SHARE YOUR DATA — WITH ANYONE
We do not sell, rent, licence or trade your personal data. We do not share it with brands, advertisers, affiliate networks, data brokers, or any other third party for their own purposes.
This includes our affiliate partners. A brand listed on this site never receives your identity, your email address, your query text, or any means of identifying you individually. When you click an affiliate link, the destination retailer and the affiliate network see that a click occurred from our site — they do not receive anything from us about who you are or what you searched for.
The only parties who process data on our behalf are the infrastructure providers strictly required to run the service (hosting, database, authentication, payment processing, and the AI model that generates recommendations). They act on our instructions and may not use your data for their own purposes.

5. WHAT WE STORE ABOUT YOUR SEARCHES
Two things, both designed so they cannot be traced back to you:
An anonymised knowledge record of questions asked, to improve future answers. Your raw question is not stored against it — only a one-way hash, which cannot be reversed to recover what you typed or linked back to you.
An anonymous log of search query text, used solely to understand which products to add to the site. No user, account, session or device identifier is ever attached to it — the log is built without one, so it cannot become a history of anyone's searches.
Separately, and never sent to us at all: while you're actively researching, your own browser briefly remembers the picks from earlier in the same visit, so we can suggest genuinely complementary follow-up searches (a bag after a laptop, for instance). This lives only in your browser's memory for that visit — it disappears the moment you reload the page or navigate away, and it is never transmitted to our servers or saved against your account.

6. PAYMENTS
The platform fee is processed by Razorpay, one payment at a time, per points block (see 6A). We never see or store your card, UPI or bank details at any point. Razorpay handles that under its own privacy policy.
Before each platform-fee payment we ask for your billing details — first name, last name, email address, postal address, PIN code and state — to issue your tax invoice and apply the correct GST. They are stored encrypted, printed on your invoice together with your account mobile number, and kept with our invoice records as tax law requires. They are not used for marketing, not shared with advertisers or affiliate partners, and not sent to Razorpay; they are disclosed only where tax or other law requires it.

6A. REWARDS PROGRAMME (OPT-IN ONLY)
Everything above describes the default: no purchase history, ever. The rewards programme is the single, explicit exception, and it exists only for members who join it — and even then, purchases are mostly not part of it (the one exception is section 6AD below). Points mostly come from two things: a research pick and a recommended-product link click, both computed from the same anonymous-at-rest usage counters described above, at a flat rate that is the same for every member. Guest points are never stored at all — they are calculated live from the day's activity and cease to exist at midnight. What we store for members is simply a points balance, a record of which points blocks have been paid for, and history — nothing about what you bought, because purchases mostly earn nothing and are mostly not linked to your rewards account (again, 6AD is the one exception). Points accrue freely up to each successive block boundary and pause there until that block's platform fee is paid — see the Terms of Use for how that works; the payment record we keep is just which blocks are paid, not anything about the card or bank account used. When a voucher redemption is fulfilled through a gift-card provider, we share with that provider only what issuance requires (see 6AC). Non-members and guests are completely unaffected. You can stop at any time by contacting us: accrual stops immediately; the existing ledger is retained as accounting records. This section only applies if you have explicitly joined the programme from the Rewards page.

6AD. PURCHASE CONFIRMATION (SHOPSY AND MYNTRA)
For the two platforms named in the Terms of Use section 6AB, when our affiliate partner confirms a purchase you made through a link on this site, we store the purchase's commission value against your account (linked via the click that led to it) solely to calculate and credit reward points. This is the one exception to "purchases earn nothing and are not linked to your rewards account" above. Nothing about what you bought is stored — only that a confirmed purchase occurred and its commission value. This is never shared with anyone beyond the affiliate partner already involved in facilitating the purchase itself.

6AC. GIFT VOUCHER KYC (RBI MANDATE)
Redeeming points for a gift voucher requires five details: first name, last name, mobile number, email address and postal address (including the state) — the name, email and address of whoever the voucher is for (you, or someone you are gifting it to), and the mobile number on your account. If you enter another person's details, make sure you have their permission. This is not a choice we made — it follows Reserve Bank of India requirements for the issuance of prepaid instruments (gift vouchers) in India, and a voucher cannot legally be issued to you without it. Your mobile is collected at registration (section 3) and shown at redemption exactly as it appears on your account — read-only on the redemption screen itself, since it's your verified sign-in identifier and can't be changed within the app. Your first name, last name, email address and postal address are not collected at registration — most visitors never redeem a voucher — so you provide all four, and reconfirm all four, at the moment of every redemption, even when they're the same as last time (prefilled from your last redemption for convenience, but always editable and always reconfirmed), because a fresh, dated confirmation record is kept with each redemption. Whichever mobile number was on your account at the moment of that redemption, and the name/email/address you gave then, are all stored as a permanent snapshot against that redemption, separately from your current account details, since RBI recordkeeping requires the details as they stood at the time, not as they may read later. This information is used solely to fulfil your voucher order (and, where the issuing gift-card provider requires it, passed to them for that purpose) — never shared with any advertiser or affiliate partner, and never used outside the redemption it was collected for, with one narrow, opt-in exception: the redemption screen offers a separate, unchecked-by-default box to also use this email for promotional messages (section 6D). Leaving it unchecked has no effect whatsoever on your redemption. You can review or correct what's on file, or ask what's been kept against past redemptions, the same way as any other data request in section 8.

6AA. LIVE WEB LOOKUPS
To answer with current prices and current reviews rather than an AI model's stale recollection, we look your question up on the live web before answering. This means the text of your question — and sometimes a product name from our catalogue — is sent to a third-party search provider, which processes it under its own terms. We send nothing else: not your account, your email, your identity, or anything about your other queries. Nothing about you is retained by us as a result of this lookup beyond what is described elsewhere in this policy.

6AB. TRAFFIC AND ADVERTISING MEASUREMENT
We use industry-standard tag tooling (Google Tag Manager) for two narrow purposes. First, traffic measurement via Google Analytics: aggregate counts of visits, pages viewed, and on-site actions such as "a search completed" or "a product link was clicked" — configured with Google's advertising features (Google Signals, ads personalisation, demographic reporting) disabled, and never including your query text or personal identifiers in events. Second, when we run advertising campaigns, measurement of whether our own ads led to visits and searches — for example a Meta (Facebook/Instagram) pixel that tells Meta "this ad click resulted in a visit", "a search was made" and "an account was created" (never the words searched for, and never your mobile number), which Meta may also use to decide who to show our ads to. Neither is used to build profiles of your browsing on other websites, and we do not load cross-site remarketing or third-party advertising audiences. These tools may set cookies from the respective provider; you can block them with standard browser controls without affecting the service.

6B. FAIR-USE ENFORCEMENT DATA
To enforce the usage limits in our Terms and to prevent abuse through multiple accounts, we process your network (IP) address in one-way hashed form: the hash lets us count recent usage per network address, but the raw address is not stored with this data and the hash cannot be reversed into it. These counters are kept for the rolling enforcement window plus a short margin and are used for no other purpose — not for advertising, not for profiling, and never shared. Accounts with a completed purchase or a paid points block are exempt from network-level limits.

6C. REFERRAL PROGRAMME
If you share your personal referral link, visiting it sets a short-lived cookie on your friend's device (30 days) so that, if they go on to register, we can credit you — this cookie holds only your referral code, nothing that identifies your friend. We never see, store, or send anything to your friend's phone number or any other contact detail as part of this: sharing happens entirely through your own means (for example, your own WhatsApp), never ours. What we store is that a referral occurred — linking the two registered accounts involved and when — not any message content, and nothing about your friend beyond their own registration, which is covered by this policy the same as any other account.

6CA. OFFER CLAIMS (SCREENSHOTS)
If you claim an offer such as "Steal a Deal", you give us the order ID, amount and date, and screenshots of the order and delivery. These may show your name, address and part of your payment details; hide card numbers and OTPs before uploading. We use them only to check your claim. They are stored encrypted, seen only by our administrators, never shared or used for advertising, and deleted 90 days after the claim is decided (unfinished claims: 90 days after they were started). A record of the claim and its outcome is kept with your account.

6D. PROMOTIONAL MESSAGES (OPT-IN, OFF BY DEFAULT)
Everything above describes the default: your registered mobile number and any email you give us are never used to contact you with offers or promotions unless you separately switch that on. Three independent, optional permissions (SMS, WhatsApp, email), each off until you turn it on yourself:
SMS (deal alerts, offers and reminders): alerts about new deals such as "Steal a Deal", occasional offers and reminders to come back. Optional, and switched on by ticking the separate unticked box on the registration window, by answering yes when the app asks you, or from the "Privacy" section of your account. Separately, and not optional because it is part of running your account, we text your registered number about the account itself: sign-in codes, your points, and when a gift voucher is ready; you agree to this by creating your account, and these texts never contain offers. Uses the mobile number already on your account — nothing further to provide. We record when you said yes.
WhatsApp (deal alerts, offers and reminders): messages on your registered number, including deal alerts and invitations to use SearchLLM.shop on WhatsApp. Optional and separate from SMS: switched on by the unticked box when you register (it names both SMS and WhatsApp), by answering yes when the app asks you, or from the "Privacy" section, where either can be switched off on its own. A yes given earlier for SMS alone does not cover WhatsApp.
Asking again: if you have not agreed, the app may ask again while you are signed in, no more than two further times and at least 30 days apart. If you switch a permission off after having it on, we do not ask about it again.
Email: the redemption screen (section 6AC) offers a separate, unchecked box to also use that email for promotional messages; turning it on or off there, or from the Privacy section afterwards, never affects a redemption itself.
Any of these can be switched off at any time from the Privacy section of your account, and doing so takes effect immediately. Promotional SMS go out under a sender registered with the telecom operators for promotions, separate from the one used for verification codes, and only between 10am and 9pm India time. If you have opted in and do not return after signing up, we may send you a reminder about 2 days and about 7 days later; we keep a record of each one sent and whether you came back afterwards. We do not sell, share, or otherwise use your contact details for anyone else's promotional purposes — only our own.

6E. TESTIMONIALS
If you choose to leave a rating and review, we store it with your account. It stays private until we approve it; if approved, we show your rating, your review text and the name you typed (or "A SearchLLM member") publicly on our homepage. We never show your mobile number or any other detail. You agree to this publication when you submit the review, and you can ask us to remove it at any time by writing to the contact address above.

6F. QUICK-DELIVERY LINKS
For everyday items, we may show links to the search pages of quick-delivery apps such as Blinkit, Zepto and Swiggy Instamart. They are plain links that we do not earn from. Tapping one sends only a generic product term (for example "whey protein") to that app's own site — never your name, mobile number, account or the full question you asked — and we record only which app was tapped. What that app then does is governed by its own privacy policy.

6G. SHOPPING LIST
If you add items to your shopping list, we store the product (or generic item name, such as "dish wash liquid"), whether you've ticked it as bought, and when you added it. It is tied to your account, or to an anonymous browser token if you aren't signed in, and merged into your account when you sign in. Only you can see it; we use only counts of list additions (never the contents tied to you) to understand what is useful. You can remove any item at any time, and the list is included in your data export.

7. DATA RETENTION
Session data is deleted when your session ends. Account data is kept while your account is active and deleted within 30 days of a deletion request. Anonymously logged query text (section 5) is retained as aggregate product-demand data; because it carries no identifier, it is not linked to any person and cannot be selectively deleted per person — there is nothing connecting it to you to delete.

8. YOUR RIGHTS (DPDP ACT, 2023)
Under India's Digital Personal Data Protection Act, 2023, you have the right to access, correct, or request erasure of your personal data at any time, and to have any grievance about how we handle it addressed. You can exercise this two ways: self-service, through the "Privacy" section of your account (request a copy of your data, or request deletion of your account and its data — each request is tracked so you can see its status), or by emailing our Grievance Officer at deploy@pibitsai.com. Either way, we will respond within 30 days. Deleting your account removes your account data as described in section 7; anonymous, non-identifying records (like the search-demand log in section 5) have nothing linking them to you and so are not something a deletion request can act on.

9. SECURITY
Data is encrypted in transit and at rest. No system is perfectly secure, and we do not claim otherwise, but we do not retain the kinds of data that would make a breach materially damaging to you.

10. CHANGES
Registered users receive 30 days' notice by email before any material change to this policy.

11. GOVERNING LAW AND DISPUTES
This policy is governed by the laws of India. Courts at Noida, Uttar Pradesh have exclusive jurisdiction over any dispute arising from it. In case of any discrepancy or ambiguity in how this policy applies to a particular situation, our decision on interpretation is final, without prejudice to your statutory rights under Indian law.`;

export const TERMS = `Terms of Use — SearchLLM.shop
Operated by piBits AI Solutions Pvt Ltd, Noida, India
Last updated: December 2026

1. WHAT YOU ARE AGREEING TO
Searching on SearchLLM.shop needs a registered account. By creating an account, and by using the service, you agree to these Terms and to our Privacy Policy, including how it says your data is used. Published answer pages can be read without registering. If you do not agree, please do not use the service. The service is operated by piBits AI Solutions Pvt Ltd, Noida, India ("we", "us").

1A. REGISTRATION
You register with your mobile number as your sole sign-in method — registration itself does not collect your name. We do not collect an email address at registration either. Your mobile number is used only to administer your account and the rewards programme on this platform (see the Privacy Policy, section 3) — never for any external purpose, and never for marketing unless you separately opt in (see the Privacy Policy, section 6D). Your first name, last name, email address and postal address are collected separately, fresh at the moment you redeem a gift voucher, for the reason explained in 6BC.

1B. DEAL ALERTS, OFFERS AND REMINDERS (OPTIONAL)
The registration window has a separate box, never ticked for you. By ticking it you agree that we may send deal alerts (such as new "Steal a Deal" offers), other offers and reminders to your registered mobile number by SMS and WhatsApp. It is not needed to register or search, and leaving it unticked has no effect on your account, your rewards or any offer claim; you will simply not be told about new deals this way. You can switch SMS or WhatsApp off at any time from the Privacy section of your account, or by writing to deploy@pibitsai.com. How we send these, and when we may ask again, is set out in the Privacy Policy, section 6D.

2. WHAT THIS SERVICE IS — AND IS NOT
We provide AI-generated shopping research and product comparisons.
We are NOT a retailer, seller, distributor, importer, or agent of any brand. We do not sell, stock, ship, or handle any product. We do not process product orders. Every purchase takes place directly between you and the retailer, on the retailer's own website, under the retailer's own terms and conditions.

3. AI-GENERATED CONTENT — VERIFY BEFORE YOU BUY
Recommendations on this site are generated by an artificial intelligence model. AI CAN AND DOES MAKE MISTAKES. Answers may be incomplete, out of date, or simply wrong — including product specifications, prices, availability, compatibility, safety information, and whether a product exists at all.
You must independently verify anything that matters to you — particularly price, availability, specifications, warranty, and suitability for your needs — on the retailer's own page before purchasing. Do not rely on this service as your only source for any decision involving health, safety, legal, financial or medical consequences. Where such matters are involved, consult a qualified professional.

4. NO LIABILITY FOR PRODUCTS, RETAILERS, OR DELIVERY
We show and refer to products sold by third parties. We do not control, inspect, test, endorse, or guarantee any of them.
To the fullest extent permitted by law, we accept no liability whatsoever for:
(a) any product shown, referred to, recommended, linked, or advertised on this site;
(b) the quality, safety, authenticity, legality, condition, or fitness for purpose of any product;
(c) whether a product is delivered at all, when it is delivered, what is actually delivered, or the condition it arrives in;
(d) any counterfeit, defective, damaged, expired, recalled, or misdescribed goods;
(e) pricing errors, stock errors, or changes made by the retailer after our recommendation was generated;
(f) any act, omission, or failure of any retailer, brand, marketplace, courier, or payment provider;
(g) any loss, injury, illness, damage, or expense arising from the purchase or use of any product;
(h) refunds, returns, replacements, warranty claims, or after-sales service of any kind.
All of the above are matters between you and the retailer, governed by that retailer's terms. Any dispute about a product or an order must be raised with the retailer directly.

5. HONEST RECOMMENDATION COMMITMENT
This is an AI shopping answer engine, and the integrity of the answer is the product. Our recommendations are not confined to the products, brands, or affiliate partners listed on this platform: where the honest answer is a product we do not carry and earn nothing from, that is the answer you get, and where no product we carry genuinely fits your question, we say so rather than offering one. The AI that writes your answer is never told what we earn on anything.
We commit to never ranking a sponsored product above an unsponsored one because of payment. A sponsored listing must be genuinely relevant to your query to appear at all, and is always labelled. If you believe we have failed this, write to deploy@pibitsai.com and we will investigate and respond within 5 business days.

6. ACCEPTABLE USE — PROHIBITED CONTENT AND CONDUCT
This is a general-audience shopping research service. You may not use it to search for, request, or attempt to obtain:
(a) medicines of any kind, over-the-counter or prescription — health decisions belong with a doctor or a licensed pharmacist, and we do not research, recommend, or link to medicines. Non-medicinal wellness products (vitamins, supplements, personal care) are supported;
(b) sexual or adult products, pornography, sexual services, escort services, dating or companionship services, or any sexually explicit material. Sexual-wellness health products (condoms, lubricants, intimate hygiene) are ordinary purchases and are permitted;
(c) any sexual content involving or referencing minors — such attempts are refused outright, access is terminated, and where the law requires we report;
(d) obscene, indecent, or vulgar content of any kind;
(e) profanity, slurs, hate speech, harassment, or abusive language;
(f) illegal drugs, controlled substances, or drug paraphernalia;
(g) tobacco, vaping and nicotine products, gambling or betting services, or the purchase of alcohol;
(h) weapons, ammunition, explosives, or items designed to cause harm;
(i) counterfeit, stolen, or illegally traded goods;
(j) contraband, smuggled, or illegally imported goods; terrorism-related items, materials, or merchandise, including anything associated with any organisation banned or proscribed under Indian law or international sanctions; or propaganda material promoting terrorism, extremism, or hatred, or otherwise unlawful to possess, sell, or distribute;
(k) anything unlawful under Indian law or the law applying where you are.
We do not support or facilitate any of the above. Queries in these categories are refused with an explanation, and we may suspend or terminate access for repeated attempts, without refund.

6A. REWARDS PROGRAMME
The rewards programme is optional and free to join for registered users. There is no membership tier: points accrue at a flat rate, identical for every member — a fixed number of points per research pick, and a fixed number of points per recommended-product link click (subject to the once-per-product-per-day rule we set; guest points expire the same day unless you register and claim them). Points carry no cash value and are not transferable. Purchases do not earn points automatically, and are not tracked or linked to your rewards balance by default — the one exception is described in section 6AB below.
Points accrue freely from zero, but pause at every ${LOYALTY.POINTS_BLOCK_SIZE}-point boundary (${LOYALTY.POINTS_BLOCK_SIZE}, ${LOYALTY.POINTS_BLOCK_SIZE * 2}, and so on) until the platform fee for that specific block — currently ₹${LOYALTY.PLATFORM_FEE_INR}, charged once per block, the same amount every time, for every account — is paid. Paying a block's fee both unlocks that block's points for redemption and lets earning resume toward the next boundary; once paid, a block never re-locks. Researching itself is never limited by this — only the accrual of new points pauses at an unpaid boundary. REDEEMING already-unlocked points into a voucher needs no separate payment or plan beyond the block's platform fee already being paid: it is available whenever your available balance covers a voucher denomination, in the fixed denominations we list, at 1 point = ₹1 of voucher value. We may adjust earning rates, the block size, the platform fee, denominations and voucher options prospectively (never removing already-confirmed points or already-paid blocks), and may withhold or void points obtained through fraud, automated or manipulative searching, self-dealing, or abuse. The programme may be modified or discontinued with reasonable notice; confirmed points will remain redeemable for a wind-down period in that event.
Separately, and unrelated to how rewards work: brands do not pay to be featured or clicked, and we do not earn anything at all ourselves unless a purchase is actually completed through one of our links — that revenue has zero influence on which product is recommended to you.

6AB. PURCHASE-BASED REWARD POINTS (SHOPSY AND MYNTRA)
For purchases made on Myntra or another partner store through a link on this platform, we may separately award reward points once we receive confirmation of that purchase from our affiliate partner. This is not automatic and does not happen for every purchase or every platform — only where we actually receive purchase confirmation, which is limited to certain partner stores and may change. Because confirmation arrives from a third party on its own schedule, these points typically appear in your account within 30-60 days of the purchase, not immediately. We do not guarantee that every qualifying purchase will be confirmed or credited, and may correct, withhold, or reverse points credited in error. These points are otherwise governed by section 6A in every other respect — same block-ceiling rule, same anti-fraud reservations, same lack of cash value.
Crediting these points depends entirely on our affiliate partner's own reporting of your purchase to us, reviewed manually rather than through any automated or guaranteed feed. We accept no liability for a purchase that qualifies but is never reported to us, reported late, reported incompletely, or reported with an incorrect commission amount — in any such case, no points, or the wrong number of points, may result, through no fault of ours, and we are not liable for that outcome. If you believe a qualifying purchase was not credited, you may write to us with details and we will look into it, but crediting a missed purchase after the fact is at our discretion, not an entitlement.

6B. POINTS AND VOUCHERS — WHAT WE ARE AND ARE NOT RESPONSIBLE FOR
Points are promotional credits within this service only. They are not money, a deposit, a wallet balance, or a prepaid payment instrument of any kind; they cannot be withdrawn, transferred, or converted to cash, and "1 point = ₹1" expresses only the exchange rate at which points convert into voucher denominations — nothing more.
Gift vouchers are products of their respective issuing brands. When you redeem points, our responsibility is to deliver you a genuine, unused voucher code of the denomination requested. If a code is invalid at the moment of delivery, report it within 7 days and we will replace it or re-credit your points — that is the full extent of our voucher obligation. From delivery onward, everything about the voucher — activation, validity period, expiry, usage conditions, balance, partial redemption, and any dispute — is governed by the issuing brand's own terms and is a matter between you and that brand (and its issuer). We are not the issuer of any voucher and accept no liability for a brand's refusal to honour, changes to its voucher terms, or the closure of its voucher programme.
Brand names shown in the voucher catalogue are trademarks of their respective owners; their appearance means only that vouchers for those brands are available for redemption, not that any brand sponsors, endorses, or is affiliated with this service.

6BB. AMAZON ASSOCIATES
SearchLLM.shop is a participant in the Amazon Associates Program. As an Amazon Associate, we earn from qualifying purchases made through clearly-labelled Amazon links on this site. Such links lead directly to Amazon; purchases, pricing, delivery and returns are governed by Amazon's own terms.

6BC. GIFT VOUCHER KYC (RBI MANDATE)
Redeeming points for a gift voucher requires five details: first name, last name, mobile number, email address and postal address (including the state) (the name, email and address may be those of a person you are gifting the voucher to, with their permission) — a requirement of Reserve Bank of India rules for the issuance of gift vouchers in India, not a policy we have discretion over. Your mobile is the one on your account (collected at registration, section 1A) and is shown, locked, exactly as it reads on your account at the moment you redeem — you cannot edit it on the redemption screen, since it's your verified sign-in identifier. Your first name, last name, email address and postal address are not collected at registration at all — so all four must be provided, and reconfirmed, at the time of every redemption (prefilled from your last redemption for convenience, but always editable), even when unchanged from last time. Providing inaccurate details — in the name, email or address you confirm — is your responsibility: we are not liable for a voucher misdelivered or misissued because the information confirmed was wrong. See the Privacy Policy for how this information is stored and used.

6BD. "STEAL A DEAL" OFFER
While the offer is shown as open, a registered member who places an order of ₹3,000 or more with a merchant through one of our partner links may claim a gift voucher. No platform fee applies to that voucher.
(a) Qualifying orders: the link must be opened from this site while you are signed in (the "View on …" button on an answer), and the order placed after that, on or after 30 December 2026. Amazon links qualify only while the offer page says they do; other links showing where else to find a product never qualify. No reward points are needed.
(b) Proof: upload a screenshot of the order or payment and a screenshot showing it delivered, with the order ID, amount and date.
(c) Checking: we approve claims after checking the screenshots and, usually, after the merchant's return period has passed and our partner network has recorded the sale. Cancelled, returned, refunded or unrecorded orders do not qualify.
(d) The voucher: its value (₹250 or more) is decided on approval. It is added to your account for redemption through Rewards, with the details the law requires for gift vouchers (section 6BC).
(e) One voucher per order. Altered, reused or false proofs lead to rejection and may lead to the account being closed. We may change or end the offer for new claims at any time; claims already submitted are decided on the terms shown when they were submitted.

6C. FAIR USE AND USAGE LIMITS
Every research pick runs paid AI computation. Registered users have no daily limit on picks at all; researching is never gated by the platform fee or by the rewards programme in any way — the only thing that pauses at an unpaid points-block boundary is the accrual of new points (see 6A), never your ability to keep researching.
To keep the service sustainable against automated or excessive use, usage is also monitored per network address in privacy-preserving hashed form (see the Privacy Policy) — a fair-use backstop unrelated to points or payment, sized generously enough not to affect ordinary use, including shared-connection households. Creating multiple accounts, rotating identities, or otherwise circumventing usage limits is prohibited; limits may be enforced at the network level, and circumvention may lead to suspension without refund. Network-level limits do not apply to any account that has completed a purchase or paid for a points block.

6D. REFERRAL PROGRAMME
Registered users may share a personal link with friends. When someone registers using your link for the first time, and only then, you earn a flat number of points — see the Rewards page for the current amount. This is capped at a fixed maximum number of successful referrals per person, for life; further registrations through your link beyond that cap earn nothing further. A "successful referral" means a genuinely new registration — an existing user clicking your link does not count, whether or not they had seen it before. Points earned through referrals are governed by section 6A in every other respect: no cash value, the same points-block ceiling, and the same right we reserve to correct, withhold, or reverse points obtained through fraud, self-referral, fake accounts, or any other form of abuse. We are not responsible for whether a friend chooses to register, how long they take to do so, or for any message you send them — sharing your link happens entirely through your own means (for example, your own WhatsApp), and we never send anything to your friend ourselves.

7. THE PLATFORM FEE
There is no subscription plan of any kind — researching is free and unlimited for every registered account, always. The platform fee is a one-off payment, currently ₹${LOYALTY.PLATFORM_FEE_INR}, charged per ${LOYALTY.POINTS_BLOCK_SIZE}-point rewards block as described in section 6A. It does not recur automatically, does not auto-renew, and is unrelated to your ability to use the research service, which is never metered by it. See our Pricing page for the current amount. If you are charged twice, or charged in error, contact us at deploy@pibitsai.com and we will refund any duplicate or erroneous charge to your original payment method.

8. BRAND LISTINGS
Brands may submit products for affiliate placement, subject to human review before going live. Acceptance is not a guarantee of a recommendation, and payment does not buy one. We are not a party to any transaction between you and a brand.

9. DISCLAIMER OF WARRANTIES
The service is provided "as is" and "as available", without warranty of any kind, express or implied, including any warranty of accuracy, merchantability, or fitness for a particular purpose. We do not warrant that the service will be uninterrupted, error-free, or that any recommendation will be accurate or suitable for you.

10. LIMITATION OF LIABILITY
To the fullest extent permitted by law, our total aggregate liability to you for any claim arising out of or relating to the service is limited to the amount you paid us in the twelve months preceding the claim, or INR 1,000, whichever is lower. We are not liable for any indirect, incidental, special, consequential, punitive, or exemplary damages, or for any loss of profit, revenue, data, or goodwill, however arising.
Nothing in these terms excludes any liability that cannot lawfully be excluded.

11. INDEMNITY
You agree to indemnify and hold harmless piBits AI Solutions Pvt Ltd, its directors, employees and agents against any claim, loss, or expense arising from your misuse of the service or your breach of these terms.

12. GOVERNING LAW
These terms are governed by the laws of India. The courts at Noida, Uttar Pradesh have exclusive jurisdiction over any dispute. In case of any discrepancy or ambiguity in how these terms apply to a particular situation, our decision on interpretation is final, without prejudice to your statutory rights under Indian law.

13. CONTACT
piBits AI Solutions Pvt Ltd, Noida, India — deploy@pibitsai.com`;

