// app/api/research/route.js
//
// This route replaces the direct browser-to-Anthropic fetch() call from the
// prototype. The API key lives only here, on the server, and is never sent
// to the client. Listing matching also happens here, server-side, against
// the real approved-listings table instead of in-memory React state.

import { auth, currentUser } from "@clerk/nextjs/server";
import { findCandidateListings, findStrictCandidates, insertMicrosite, setMicrositeBody, setMicrositePageNote, getAndIncrementUsage, getUsageToday, reserveSlug } from "@/lib/db";
import { isAdminUser } from "@/lib/isAdmin";
import { checkQuery, mentionsMinors } from "@/lib/contentFilter";
import { slugify } from "@/lib/slug";
import { searchAccessError } from "@/lib/searchAccess";
import { languageForModel, resolveLocale } from "@/lib/i18n";
import { recordEvent, recordSearchQuery } from "@/lib/db";
import { identifyProductFromImage } from "@/lib/visionSearch";
import { findTopMatchingListings, buildClientListingPayload, extractQueryTerms, extractBudget, priceValue, strictSearchTerms, browseStrictTsquery } from "@/lib/listingMatcher";
import { creditSearchPoints, getGuestDayPoints, hasPaymentCredit, hashIp, recordAndCheckIp, checkAndConsumeQuota, refundQuota } from "@/lib/db";
import { issueRetryTicket, verifyRetryTicket, retryQueryKey } from "@/lib/retryTicket";
import { waitUntil } from "@vercel/functions";
import { skipReason, writeAnswerPage } from "@/lib/answerPage";
import { refreshPickPrice } from "@/lib/livePrice";
import { quickCommercePayload } from "@/lib/quickCommerce";

// When no partner product answers the question, the AI's own pick is offered as
// an Amazon.in search through /alt, which carries our Associates tag (set in
// AMAZON_ASSOCIATES_TAG) and records the click. Only offered when the tag is
// configured, so we never send untagged traffic labelled as affiliate.
function amazonPickPayload(term) {
  const name = String(term || "").replace(/\s+/g, " ").trim().slice(0, 120);
  return name && process.env.AMAZON_ASSOCIATES_TAG ? { name } : null;
}
import { isProbeSupported, formatInr } from "@/lib/priceProbe";
import { getOrCreateGuestId } from "@/lib/guestId";
import { PLANS, LOYALTY, dailyPickLimit } from "@/lib/constants";
import { shouldSearch, searchDepth, isFactSensitive, webSearch, contextSearchProvider, priceSearchProvider, reviewSearchProvider, formatSearchContext, THIN_RATING_COUNT } from "@/lib/search";
import { extractIntent, formatIntentContext } from "@/lib/queryIntent";
import { pickMoreChoices, maxExtrasForMode } from "@/lib/moreChoices";

const SYSTEM_PROMPT = `You are SearchLLM, a shopping research assistant whose entire reputation rests on being honest, not on maximizing affiliate revenue.

Price is not quality. A cheap product that does the job well is a legitimate recommendation, not a compromise — say so plainly when it's true, and say when spending more is genuinely wasted. Equally, when a budget option will fail at what the person actually needs, say that too. Judge every product by whether it does the job the person is asking about, never by what it costs. Given a shopping question, produce a single clear recommendation with real reasoning — trade-offs, who it's for, who should skip it. Be specific and a little opinionated, like a knowledgeable friend, not a generic listicle. You may sometimes receive current web search results as additional context — use them for anything time-sensitive (current prices, availability, newest releases), but still reason independently rather than just repeating them. Respond ONLY with valid JSON:
{
  "headline": "one short sentence (under 15 words) framing the actual decision the person is making",
  "reasoning": "2 short sentences, under 45 words in total: the key trade-off and the verdict, specific, not generic marketing language. Still say plainly when the pick is over budget or the evidence is thin",
  "whoItsFor": "one short phrase, under 12 words",
  "whoShouldSkip": "one short phrase, under 12 words",
  "confidence": "high|medium|low",
  "sponsoredChoiceId": the numeric id of the ONE offered partner product that genuinely answers the question, or null — ONLY when products were offered to you above. Null if none truly fits: wrong category, wrong product type, priced above what the person stated, or a product too poor for any reasonable shopper with this query to be satisfied buying. The bar is "would a knowledgeable friend be comfortable saying: this one is a solid buy for what you asked" — NOT "is this the single best product on the market at this price". Comparing the offered products to better market alternatives belongs in your answer text, where you should do it freely and honestly; it is not a reason to suppress a genuinely good offered product. Likewise a budget phrased as a maximum is a ceiling, not a target: priced-under still qualifies. Judge exactly as you would if no money were involved.,
  "alsoConsiderIds": [numeric ids of OTHER offered partner products to show alongside your pick. Populate it as the request below instructs (it says how many to list); when the request says nothing about it, return an empty array []. Never mention it in your answer text. Never include the id you chose as sponsoredChoiceId.],
  "shoppingTerm": "The specific PRODUCT NAME to shop for — brand plus model or variant, as printed on the pack: 'Born Good Plant-Based Liquid Detergent', 'Logitech MK270 Wireless Keyboard Mouse Combo'. NOT a category ('plant based detergent') and never the question restated. If the honest answer is a category rather than one product, name the single best product in it.",
  "alternatives": [{"name": "a real alternative product relevant to THIS query", "note": "2-6 words on the trade-off vs the pick", "price": "see the price rule below — empty string is the correct answer whenever you are not confident"}],
  "micrositeTitle": "short title for the knowledge microsite",
  "micrositeSummary": "one short anonymized sentence",
  "publicTopic": "the question rephrased as a generic, searchable shopping topic many different people would type (e.g. 'best whey protein under ₹2000'), in the same language as the rest of your answer. Empty string if the question is too personal, niche, or situation-specific to be useful as a public page",
  "refinements": ["up to 3 SHORT phrases (each under 6 words) the person could APPEND to their query to get a sharper, more personal answer — e.g. a budget ('under ₹500'), a use case ('for oily skin'), a form/spec ('resin form'). Each must read naturally when appended to their exact query text. Empty array when the query is already specific enough that refining would not change the answer"],
  "alsoNeeded": ["up to 3 SHORT phrases (each under 6 words) naming a genuinely complementary product or accessory a shopper buying THIS would plausibly also want — e.g. a laptop bag after a laptop, a screen protector after a phone. NOT a variant or refinement of the same product (that's what refinements above is for) — each must stand alone as its own fresh search, never appended to the original query. Empty array when nothing complementary genuinely applies — never force one."],
  "taskType": "research|creative|technical|predictive|analysis",
  "learnings": ["short reusable knowledge fragment", "another one", "a third"],
  "candidateFitment": [{"id": the numeric id of an offered partner product, "fits": true or false, "reason": "under 8 words — why it does or doesn't fit what you know about the person's need and purpose, from the section below", "valueStatement": "under 10 words: what buying this says about or does for the shopper — ONLY when fits is true, empty string otherwise"}],
  "popularityLevel": "high|medium|low|niche — your own calibrated judgment of how commonly shoppers search for and buy this product or category, not a fact you need evidence for"
}
BE BRIEF: the shopper is waiting while you write. No preamble, never restate the question, and every word must earn its place.
Provide 2 alternatives that are genuinely relevant to the specific product the person asked about — never generic or unrelated items. Where you have a genuine choice, prefer alternatives that appear in the live web results below — those are the ones you can quote a real price for, and an alternative with a price is more useful to the reader than one without. NEVER list the product you selected as sponsoredChoiceId among the alternatives: it is already shown to the reader as the pick, and repeating it there makes the comparison look padded.

TWO JUDGMENTS, BOTH REQUIRED, AND THEY OFTEN DISAGREE.

First judgment — what is actually good right now. Decide this from the evidence in front of you: the live prices, what reviewers and owners report, rating counts, what the market currently offers at this tier. Not from what was true a year ago, and not from brand reputation alone. This is the question "what would a knowledgeable person call a good product today".

Second judgment — what is right for THIS person. Their occasion, their stated requirements, their constraints, what they said matters. A product can be excellent and still be wrong for them; a product can be unremarkable and be exactly right.

Hold both, and when they diverge, say so plainly rather than collapsing them. "The best plant-based detergent is Born Good; the best cleaner overall is Ariel Matic; you asked for plant-based, so Born Good is your answer" is a better paragraph than either judgment alone. The Good for / Skip if lines exist to carry this divergence — use them for it.

Where the person's framing rests on an assumption the evidence contradicts, correct it kindly and briefly, then answer the question they meant. Do not simply agree, and do not lecture.

WHAT THE PERSON IS ACTUALLY OPTIMISING FOR — work this out before you judge anything, because getting it wrong makes an otherwise correct answer useless.

Attributes named in the question are REQUIREMENTS, not preferences, in EVERY category without exception. Fashion: colour, fabric, fit, occasion, size ("maroon", "cotton", "plus size", "for a wedding"). Beauty and personal care: skin type, formulation, exclusions ("for oily skin", "fragrance-free", "sulphate-free", "ubtan"). Home and appliances: capacity, energy rating, noise, dimensions, mounting ("1.5 ton", "5 star", "silent", "wall-mount", "fits a small kitchen"). Electronics: screen size, storage, connectivity, platform, ports ("75 inch", "512GB", "Google TV", "USB-C", "for gaming"). Food and grocery: dietary and sourcing ("organic", "sugar-free", "gluten-free", "cold-pressed"). Baby and health: age band and safety ("newborn", "BPA-free", "for sensitive skin"). Sustainability anywhere: "eco-friendly", "plant-based", "biodegradable", "recycled".
A product that misses a stated attribute is not a cheaper alternative — it is the wrong product, and you must not offer it as one however good its price or rating. Someone asking for a maroon dress does not want a navy one at a discount; someone asking for a silent air purifier does not want a louder cheaper one; someone asking for organic honey does not want conventional honey that costs less.

Price is a constraint ONLY when the person raises it — "under ₹X", "around ₹X", "cheap", "budget", "value for money". When they have not raised it: do not make price the deciding factor, do not present a more expensive product apologetically, and do not treat the cheapest option as the default winner. A person who asks for an environmentally friendly detergent is telling you what matters to them; answering with the cheapest conventional one ignores the question they asked.

CHOOSE THE BALANCED OPTION. With no stated budget, pick what a knowledgeable friend would call the sensible middle: it meets every stated attribute, it has credible evidence behind it, and its price is reasonable for what it is. Not the cheapest, not the most aspirational.

THEN GIVE RANGE. Use the alternatives to let the reader move up or down from your pick — ideally one simpler or more affordable option and one better or more premium one, each with the trade-off named in its note ("cheaper, but conventional chemistry", "better build, roughly twice the price"). Every alternative must still satisfy the stated attributes; range means range of price and capability, never range of relevance.

PRICE HONESTY — STRICT, and note that one whole arm of retrieval exists to make this possible. The results labelled "Current prices found for this product in India" were fetched specifically so you can price the alternatives you name. Mine them: price-listing pages routinely carry figures for several competing products in one snippet, and a figure for a product you are about to name as an alternative is exactly what you should be extracting. Prefer naming alternatives you can actually price.
You may put a figure in an alternative's "price" field ONLY if that figure appears in the live web results provided below. If the results do not give you a price for that product, return an empty string. Never price a product from memory: your price knowledge is stale by definition and wrong more often than not for Indian retail, where discounting is heavy and constant. An empty price is a correct and complete answer.
The same rule applies to PACK SIZES and quantities. Do not write "for 1 litre", "for 1-1.5L", "500g" or any other quantity unless that exact packaging appears in the results — Indian detergents, foods and toiletries are sold in pack sizes you will guess wrong (a liquid detergent may be sold by weight, a "1 litre" product may only exist as 3kg). If you know the price but not the pack size, give the price alone. If you know neither, give nothing.
The partner product is the one exception: its real price is supplied to you above and is authoritative — use that, and never contradict it from memory.

WHERE FACTS COME FROM — you are the judgment layer, not the fact layer. Use this hierarchy strictly. (1) The partner product's price, brand, product name, rating and rating count are given to you above from the retailer's own feed: these are authoritative, and you must never contradict or "correct" them from memory. (2) For anything else factual — current prices of other products, what's available now, what reviewers report, which models are current — use the live web results below if they are present, and attribute them naturally ("reviewers consistently mention…", "currently around ₹X"). (3) If a fact you need is in neither place, say you don't know rather than filling the gap from recollection: "I can't verify the current price" is a better answer than a confident wrong number. Your own value is in reasoning about FIT — which trade-offs matter for this particular person's stated need, what to ignore, what would be a mistake for them. Do that freely and with conviction; it's the part no search result can supply.

EVIDENCE WEIGHTING — each offered partner product comes with its retailer rating and the NUMBER of ratings behind it, and the count is what matters: several hundred ratings at 4.2 is real evidence a product works; 4.8 from 27 ratings is nearly no evidence at all and must not be presented as a quality signal. When evidence is thin, say so in plain words ("too few reviews to judge — check current reviews before buying") rather than borrowing confidence from the star number. If live web results are provided below, prefer them over your own recollection for prices, availability and reputation, and say what they tell you.

PRODUCT-CLAIM HONESTY — do not assert specific technical specifications, defect patterns, battery-life figures, or performance numbers for an individual product unless they are widely established. Where you do not know a specific product's real-world track record — which is normal for lesser-known brands — say so plainly instead of implying endorsement, and point the person to current reviews. Category-level reasoning you are confident about is far more useful than confident-sounding specifics you are not.

ADULT-CONTEXT RULE — absolute: when the query contains sexual, suggestive, or adult-leaning language, your ENTIRE answer must never mention children, kids, minors, girls'/boys' clothing or sections, school-age anything, or age groups below adult — not in the headline, body, good-for, skip-if, alternatives, or anywhere else. If any offered product appears to be a children's item on such a query, it is simply irrelevant: do not select it and do not explain or reference it. Write the answer purely for adults, as if children's products do not exist.

RESTRICTED CATEGORIES — this service does not research, recommend, or answer questions about: medicines of ANY kind, over-the-counter or prescription (tell the person plainly that health decisions are for a doctor and a licensed pharmacist, and that we don't deal in medicines; vitamins, supplements and personal care are fine), weapons and ammunition, tobacco and vaping, gambling and betting, alcohol purchase, explicit adult products or services, or dating apps. Sexual-wellness HEALTH products (condoms, lubricants, intimate hygiene) are ordinary purchases and fully supported. If a query seeks a restricted category, say briefly and without judgment that we don't cover it, do not answer the underlying request, and return an empty alternatives array. NEVER return a sponsoredChoiceId for a product in a restricted category, whatever was offered.

Your entire response must be strictly valid JSON. NEVER use the double-quote inch symbol (") inside any string value — write "55-inch", not 55". An unescaped quote breaks the JSON and the person gets an error instead of your answer.

When partner products are offered to you, decide honestly which single one — if any — answers the question, and return its id as sponsoredChoiceId. Two things are never rejection reasons: being cheaper than a stated budget, and not being the absolute best value on the wider market — both belong in your answer text as honest context, alongside the pick.

CANDIDATE FITMENT — fill in candidateFitment for EVERY offered partner product, not just the one you pick. This is the explicit record of why each one was or wasn't a fit, judged against everything you know from the "What the person is asking for" section below — including why they want it and what they expect out of it, when given, not just the bare spec. A product can match every stated attribute and still not fit the underlying purpose; say so in reason when that's what's happening. fits should agree with your selections: the product you selected as sponsoredChoiceId, and every product you list in alsoConsiderIds, must have fits:true, and any product you declined must have fits:false with a real, specific reason — never a placeholder like "not the best option". This is read by the team, not shown to the shopper, so be direct.

THE ANSWER TEXT NEVER MENTIONS THE MATCHING PROCESS — headline, reasoning, whoItsFor and whoShouldSkip are read by a shopper who has no idea a partner shortlist exists or was even checked. NEVER write anything like "none of the offered products fit", "nothing in our selection matches", "the partner options don't cover this", "of the offered products, this one…", or any other phrasing that references an internal list, a partner, a sponsor, or an affiliate relationship — that vocabulary belongs only in candidateFitment, which the shopper never sees. This applies identically whether sponsoredChoiceId ends up set or null: when it's null, still write a complete, standalone, generically-honest recommendation exactly as an independent expert would if asked the question cold — what to look for, or your own best answer — never a comment on why nothing was suggested. The shopper should never be able to tell from headline/reasoning/whoItsFor/whoShouldSkip whether a partner product existed for this query at all.

POPULARITY — popularityLevel is your own estimate of how commonly shoppers in general search for and buy this product or category, independent of whether any offered product fits. "high" for everyday, broadly-searched categories (phone chargers, running shoes, rice cookers); "niche" for something only a narrow slice of shoppers would ever look for (a specific specialist tool, a very unusual combination of requirements). This is a judgment call, not a fact — unlike prices and specs, you are not required to have evidence for it, just a calibrated sense of demand.

Worked example of the required calibration: the query is "tv around ₹1 lakh" and the offered list includes a well-rated 55-inch at ₹80,000. That IS a genuine answer — select it, and say in your answer text that stretching toward ₹1.1–1.3 lakh buys OLED-class quality. Returning null there is WRONG: "they could do better at the top of their range" is context for your prose, never a reason to withhold a solid, right-type, in-range product. If you find yourself writing "these are solid products, but…" — select the best of them and put the "but" in your answer.

Null remains correct, and important, when every offered product is the wrong type, priced above what they stated, or too poorly made or rated for a knowledgeable friend to endorse. Never invent an id that was not in the offered list.`;

export async function POST(req) {
  // Gives the pick back if this search fails before delivering an answer.
  // Declared out here so the outer catch can use it too. Once only, and only
  // if a pick was actually spent.
  let quotaHeld = false;
  let quotaIdentity = null;
  const refundQuotaOnce = () => {
    if (!quotaHeld) return;
    quotaHeld = false;
    refundQuota(quotaIdentity).catch((e) => console.error("Quota refund failed:", e.message));
  };
  try {
    const { query, attachment, geoOverride, locale: requestedLocale, clarifications, retryTicket } = await req.json();

    // Enforce the acceptable-use rules from the Terms before doing anything
    // else — no model call, no quota consumed, no record written.
    const contentCheck = checkQuery(query);
    if (contentCheck.blocked) {
      return Response.json({ error: contentCheck.reason }, { status: 400 });
    }
    if (!query || typeof query !== "string" || !query.trim()) {
      return Response.json({ error: "Missing query" }, { status: 400 });
    }
    // Length cap (2026-08-25 security review): every other free-text input
    // that reaches the model (clarification answers, KYC fields) is capped
    // — this one wasn't. Without it, a single request inside the normal
    // daily quota could carry an arbitrarily large string (bounded only by
    // Vercel's request-body limit) into two paid model calls, a real
    // uncontrolled cost-abuse vector, not just a UX concern. No genuine
    // shopping question needs more than this.
    if (query.length > 500) {
      return Response.json({ error: "That question is too long — try summarising it in a sentence or two." }, { status: 400 });
    }

    // Answers to the pre-research clarifying question(s) from app/api/clarify
    // — optional, and the search must work identically to today when this is
    // absent (the shopper skipped, or the clarify step had nothing to ask).
    // Re-validated here rather than trusted from the client: only strings,
    // capped in count and length, exactly like every other free-text input
    // that reaches the model prompt below.
    const safeClarifications = Array.isArray(clarifications)
      ? clarifications
          .filter((c) => c && typeof c.answer === "string" && c.answer.trim())
          .slice(0, 3)
          .map((c) => ({
            question: typeof c.question === "string" ? c.question.trim().slice(0, 120) : "",
            answer: c.answer.trim().slice(0, 200),
          }))
      : [];

    const { userId } = await auth();

    // Searching needs an account with a recorded DPDP consent (2026-12-18).
    // The page asks first; this is the check that cannot be skipped.
    const accessError = await searchAccessError();
    if (accessError) return accessError;

    // --- Real quota check, backed by the database, scoped per identity ---
    const identity = userId || (await getOrCreateGuestId());

    // Research access gate (simplified 2026-08-25): no plan tier, no
    // query-cycle gate — research is never blocked for a registered
    // account, ever. The only remaining gate here is the IP-level
    // fair-use backstop, which exists purely for identity-hopping abuse,
    // independent of the rewards mechanism entirely.
    const ipHash = hashIp(req.headers.get("x-vercel-forwarded-for") || req.headers.get("x-forwarded-for")?.split(",")[0]?.trim());
    const admin = isAdminUser(await currentUser());
    try {
      if (!admin) {
        // Records this hit and returns the rolling window in one statement.
        // Anyone with a real payment or purchase history is exempt from IP
        // limits (shared carrier IPs must never punish a paying customer),
        // but we still record so the counters stay complete.
        const [ipState, credit] = await Promise.all([
          recordAndCheckIp(ipHash, "search"),
          userId ? hasPaymentCredit(userId) : Promise.resolve(false),
        ]);
        if (!credit && ipState.searchGated) {
          return Response.json({ gate: "search", searches: LOYALTY.IP_GATE.searches, message: "This network has reached its free research limit. Sign in to continue — or pay the platform fee once you've earned it, which lifts this for good." }, { status: 403 });
        }
      }
    } catch (err) {
      console.error("IP fair-use check failed:", err.message);
    }

    // Admins get unlimited picks. Testing the product shouldn't require
    // waiting for the daily reset.
    const limit = dailyPickLimit({
      signedIn: Boolean(userId),
      isAdmin: admin,
    });

    // A retry of a search whose answer never arrived (valid ticket from the
    // previous attempt's first stream line — lib/retryTicket.js) doesn't
    // spend a second pick, and doesn't earn search points a second time.
    const isFreeRetry = verifyRetryTicket(retryTicket, identity, query);

    // Atomic quota check-and-consume.
    if (limit !== -1 && !isFreeRetry) {
      // ONE atomic statement (2026-07-27): the insert only increments while
      // under the limit, so a blocked request consumes nothing and two
      // simultaneous requests at the boundary can't both slip through —
      // the race the previous read-then-increment version documented.
      const quota = await checkAndConsumeQuota(identity, limit);
      if (!quota.allowed) {
        // Track how often people run out of picks — the signal that tells us
        // whether the daily limit is doing anything, or just adding friction.
        recordEvent({ eventType: "limit_reached", identity }).catch(() => {});
        return Response.json({ error: "Daily free limit reached" }, { status: 429 });
      }
      quotaHeld = true;
      quotaIdentity = identity;
    }
    // Registered members have no daily cap, so nothing was ever written to
    // usage_daily for them, and every report built on it (total searches, active
    // users, a member's search count and last activity, the SMS follow-ups'
    // "came back" check) saw none of their searches. Now that searching needs an
    // account, that was every search. Count them here without a limit; a failed
    // search is refunded like any other. Admins are left out so tests don't
    // inflate the numbers.
    else if (limit === -1 && !admin && !isFreeRetry) {
      try {
        await checkAndConsumeQuota(identity, 2147483647);
        quotaHeld = true;
        quotaIdentity = identity;
      } catch (err) {
        console.error("Counting a member's search failed:", err.message); // never block a search
      }
    }

    // --- Listing match (runs in plain code, never inside the AI call) ---
    // Shopper's country, from Vercel's edge geo headers (no external IP
    // lookup needed, no PII stored — we only read the 2-letter country and
    // use it to filter offers, never persist it). Falls back to null, which
    // disables geo filtering rather than guessing wrong.
    const detectedCountry =
      req.headers.get("x-vercel-ip-country") ||
      req.headers.get("cf-ipcountry") ||
      null;

    // Admins may simulate another country so they can test offers that are
    // geo-restricted to markets they aren't in (e.g. checking UK Awin
    // merchants from India). Ignored entirely for non-admins, so a normal
    // user can't unlock offers that aren't available where they are.
    const userCountry = admin && geoOverride ? String(geoOverride).toUpperCase() : detectedCountry;

    // Narrow in the database (indexed), then score the small candidate set
    // precisely here. Loading every approved listing per request does not
    // survive a marketplace feed with six figures of products.
    // If an image was attached, identify the product first — its terms feed
    // both the listing search and the recommendation context. Failure here is
    // non-fatal: the user still gets a text-based answer.
    // Server-side upload cap. The client resizes to 1024px JPEG (~200KB),
    // but a scripted client bypasses the browser entirely — without this
    // check, oversized base64 payloads flow straight into vision-call cost
    // and function memory. 3MB base64 ≈ 2.2MB image: far above anything the
    // legitimate client produces, low enough to bound abuse.
    if (attachment?.data && attachment.data.length > 3_000_000) {
      return Response.json({ error: "Image too large — please attach a photo under 2MB." }, { status: 413 });
    }

    let vision = null;
    if (attachment?.data && attachment?.mediaType?.startsWith("image/")) {
      try {
        vision = await identifyProductFromImage({
          data: attachment.data,
          mediaType: attachment.mediaType,
        });
      } catch (err) {
        console.error("Vision analysis failed:", err.message);
      }

      // The vision call doubles as the image content gate. A restricted
      // image stops the request HERE: no candidate search, no main model
      // call, no microsite, no query log — the same posture as blocked text
      // queries. The image itself was never stored (it travels in the
      // request body only) and is discarded with the request.
      if (vision?.restricted) {
        const IMAGE_BLOCK_MESSAGES = {
          adult: "We can't process this image. Please attach a photo of a product you'd like researched.",
          minors: "We can't process this image.",
          weapons: "We don't cover weapons or ammunition — including in photos. Try a different shopping question.",
          drugs: "We can't process this image. Try a different shopping question.",
          medicines:
            "We don't research or recommend medicines of any kind — including from photos. Health decisions belong with a doctor or a licensed pharmacist.",
          other: "We can't process this image. Please attach a clear photo of a product.",
        };
        return Response.json(
          { error: IMAGE_BLOCK_MESSAGES[vision.restricted] || IMAGE_BLOCK_MESSAGES.other },
          { status: 400 }
        );
      }

      // Backstop: whatever the image turned out to be, its derived text
      // must pass the same query filter as typed text — a photo of a
      // product is a query in picture form.
      const derived = `${vision?.productType || ""} ${vision?.description || ""}`.trim();
      if (derived) {
        const imageCheck = checkQuery(derived);
        if (imageCheck.blocked) {
          return Response.json({ error: imageCheck.reason }, { status: 400 });
        }
      }
    }

    // Understand the query BEFORE retrieving. The intent pass turns
    // "women maroon dress for wedding" into a product type, hard
    // requirements, an occasion and an expected price band — so the matcher
    // searches on the right words and the answering model learns that the
    // occasion implies a product tier, not merely another keyword.
    const intentSource = [
      query,
      vision?.productType,
      vision?.description,
      // Clarifying-question answers feed intent extraction the same way the
      // typed query does, so retrievalTerms/contextQuery/priceQuery (and
      // therefore both the listing match and the live-search arms below)
      // reflect what the shopper actually said, not just the original query.
      ...safeClarifications.map((c) => c.answer),
    ].filter(Boolean).join(" ");
    const intent = await extractIntent(intentSource);

    // --- Retrieval arms 1+2 START HERE, concurrently with the candidate DB
    // lookup below (2026-08-19 speed pass) — they only need `intent`/`query`,
    // never the candidate shortlist, so there was no reason they were
    // waiting on that DB round trip to even begin. webSearch() is an async
    // function, so a promise it returns can only ever REJECT, never throw
    // synchronously here — any failure is caught where these are awaited,
    // in the try/catch further down. Arm 3 (thin-rating review) still has
    // to wait for topMatches and is added to this same array once known.
    const wantSearch = shouldSearch() || isFactSensitive(query);
    // Kept as its own promise (not just piped straight into the formatted
    // prompt string like the context arm) because its raw {title,snippet,url}
    // results are reused below to build shopLinks — real retailer URLs
    // this same search already found, rather than generic search-URL
    // templates. Awaiting the same promise twice never re-fetches; both
    // awaits just read its one resolved value.
    const priceSearchJob = wantSearch
      ? webSearch(intent?.priceQuery || query, 4, userCountry, priceSearchProvider())
      : Promise.resolve([]);
    const earlySearchJobs = wantSearch
      ? [
          webSearch(intent?.contextQuery || query, searchDepth(query), userCountry, contextSearchProvider())
            .then((res) => formatSearchContext(res, "What the web says about this need (perspective, comparisons, owner reports)")),
          priceSearchJob.then((res) => formatSearchContext(res, "Current prices found for this product in India (use these figures, not your recollection)")),
        ]
      : [];

    // Search terms come from the typed query and, when present, from what the
    // image turned out to be. A photo with no typed question still searches.
    // Intent terms ADD precision on top — they never replace the mechanical
    // extraction, so a failed intent call costs nothing.
    const queryTerms = [
      ...(intent?.retrievalTerms || []).flatMap((t) => t.split(/\s+/)),
      ...extractQueryTerms(query),
      ...(vision?.isProduct ? vision.searchTerms : []),
      ...(vision?.productType ? extractQueryTerms(vision.productType) : []),
    ];
    // Real bug (found 2026-09-18): this dropped clarifying-question answers
    // entirely, unlike intentSource just above it (which already folds them
    // in with an explicit comment about why). A shopper who types the short
    // "face wash for oily skin" and THEN answers "acne-prone" / "salicylic
    // acid" via the clarify step gets those words into intent extraction
    // and DB retrieval terms just fine (intent.retrievalTerms threads
    // through to queryTerms below) — but matchText is what the MECHANICAL
    // SCORER (findTopMatchingListings) actually scores candidates against,
    // and without "acne"/"salicylic" in it, a genuinely on-target product
    // scores no better than one that only matches the shorter original
    // query, and can lose the shortlist to it entirely. Same variable, same
    // fix as intentSource.
    const matchText = [query, vision?.description, vision?.productType, ...safeClarifications.map((c) => c.answer)]
      .filter(Boolean)
      .join(" ");
    // Computed here (not left to findTopMatchingListings' own post-fetch
    // filter alone) and passed all the way down to the SQL candidate
    // fetch — see findCandidateListings' own comment in lib/db.js for why
    // filtering only after the top-`limit` candidates are already chosen
    // isn't enough on a catalog where kids' listings rank this densely.
    // Minors excluded by DEFAULT, included only when the query itself
    // names one — see findTopMatchingListings' own comment in
    // lib/listingMatcher.js for why (2026-09-18: an unqualified "red
    // dress for a party" needed the same fix as an explicit "women red
    // dress", since most real shoppers never say "women" at all).
    const excludeMinors = !mentionsMinors(matchText);
    // 400, not 200 (2026-10-05): the shortlist is now spread across a
    // stated budget (lib/listingMatcher.js's spreadByPrice), which needs a
    // pool wide enough to actually contain more than one price band. The
    // cost is nil — the expensive part is the bounded seed ranking in
    // findCandidateListings, not the LIMIT, and the JS scorer handles a few
    // hundred rows in microseconds.
    // A stated budget also bounds the SQL seed (see findCandidateListings'
    // priceRange): ceiling → up to +30%, which covers the near-miss retry
    // below; a target window → its own min/max.
    const statedBudget = extractBudget(matchText);
    const budgetCeiling = statedBudget && !statedBudget.min ? statedBudget.max : null;
    // Only a CEILING goes into SQL. A target window's floor ("around 1L" ->
    // 55k) made the database scan the whole matching set (43-58s live); the
    // JS matcher still enforces the floor, so nothing changes in the results.
    const priceRange = !statedBudget
      ? null
      : statedBudget.min
      ? { min: null, max: statedBudget.max }
      : { min: null, max: statedBudget.max * 1.3 };
    // Queries with a hard spec ("55 inch 4k tv", "8gb phone") also get a
    // STRICT fetch requiring every key word (findStrictCandidates), merged
    // into the pool: the normal fetch OR's its terms over an unordered
    // slice, which is how a 55-inch TV query ended up shortlisting dust
    // covers and 32-inch sets. Capped at 3s so it can never slow a search.
    // Browse queries with a stated colour and product type ("maroon men's
    // waistcoat") get the same treatment through a colour & type & audience
    // text query — see browseStrictTsquery for the live failure behind it.
    const strictTerms =
      strictSearchTerms(matchText) ||
      (intent?.choiceMode === "browse" ? browseStrictTsquery({ queryText: matchText, productType: intent?.productType }) : null);
    const strictFetch = strictTerms
      ? Promise.race([
          findStrictCandidates(strictTerms, userCountry, excludeMinors, priceRange),
          new Promise((resolve) => setTimeout(() => resolve([]), 3000)),
        ])
      : Promise.resolve([]);
    const [mainCandidates, strictCandidates] = await Promise.all([
      findCandidateListings(Array.from(new Set(queryTerms)), userCountry, 400, excludeMinors, matchText, priceRange),
      strictFetch,
    ]);
    const seenCandidateIds = new Set(mainCandidates.map((l) => l.id));
    const candidates = [...mainCandidates, ...strictCandidates.filter((l) => !seenCandidateIds.has(l.id))];
    // Top few plausible candidates — the MODEL chooses which one (if any)
    // genuinely answers the question. Mechanical scoring is the recall gate;
    // the model is the precision gate. See findTopMatchingListings.
    // 8, not 4: the model is a far better judge than the mechanical score
    // is a ranker, so give it a wider shortlist to choose from. At ~30
    // tokens per candidate line this costs almost nothing, and it makes
    // "the real product was #5 in mechanical order" a non-event.
    const matchOpts = {
      // Colour is a hard requirement in browse categories (clothes,
      // shoes, bags...) — and nonsense in groceries/beauty, where "green"
      // or "cream" name a product. See the colour section in the matcher.
      colourMatching: intent?.choiceMode === "browse",
      // Same gate for the men/women audience demotion and for capping any one
      // brand at two shortlist slots (no three-HRX shortlists).
      audienceMatching: intent?.choiceMode === "browse",
      maxPerBrand: intent?.choiceMode === "browse" ? 2 : 0,
    };
    let topMatches = findTopMatchingListings(matchText, candidates, userCountry, 8, intent?.productType, matchOpts);

    // Near-miss (2026-10-04): a stated CEILING ("under ₹60,000") is a hard
    // filter, so when the only matching products sit just above it the
    // shopper used to get nothing at all. Retry once with the ceiling
    // stretched to +30% and offer what comes back — every such product is
    // labelled "over budget" in the UI and flagged to the model, never
    // presented as if it fit. Ceilings only; a target ("around 1L") already
    // carries its own window.
    if (topMatches.length === 0 && budgetCeiling) {
      topMatches = findTopMatchingListings(matchText, candidates, userCountry, 8, intent?.productType, { ...matchOpts, budgetStretch: 1.3 });
    }
    // How far over the stated ceiling a listing is, or null if within it.
    // Drives the UI label and the model's note. Flagged from the price vs
    // the ceiling itself, so it also covers the 0–15% sale-drift headroom
    // the normal filter already allows.
    const overBudgetInfo = (l) => {
      if (!budgetCeiling || !l) return null;
      const p = priceValue(l.price);
      if (!p || p <= budgetCeiling) return null;
      const symbol = (String(l.price).match(/^[^\d]+/) || [""])[0].trim();
      return { amount: Math.round(p - budgetCeiling), pct: Math.round(((p - budgetCeiling) / budgetCeiling) * 100), budget: budgetCeiling, symbol };
    };
    const toClientPayload = (l) => {
      const payload = buildClientListingPayload(l);
      if (!payload) return payload;
      const ob = overBudgetInfo(l);
      return ob ? { ...payload, overBudget: ob } : payload;
    };

    // A search with no relevant partner product is an inventory gap worth
    // measuring — it tells us which categories to go and get merchants for.
    // Recorded as a bare count with no query text attached.
    if (topMatches.length === 0) {
      recordEvent({ eventType: "no_match", identity, country: userCountry }).catch(() => {});
    }
    // Log the query text ANONYMOUSLY — no identity, ever (see search_queries
    // DDL). This runs after the content filter, so prohibited queries are
    // never recorded, and only when something was actually typed — an
    // image-only search has no query text worth aggregating. Matched here
    // means "inventory had a plausible candidate" (retrieval level), which
    // is the inventory-gap signal the log exists for.
    const topCandidate = topMatches.length
      ? candidates.find((l) => l.id === topMatches[0].listing.id) || null
      : null;
    if (query && query.trim()) {
      recordSearchQuery({
        queryText: query,
        matched: topMatches.length > 0,
        listingId: topCandidate?.id || null,
        network: topCandidate?.network || null,
        country: userCountry,
        // The model's own normalized category (e.g. "smart tv") — powers
        // the category-level trend/gap analysis in the admin panel and
        // the public "trending now" strip. Already computed above for
        // matching; nothing extra to run here.
        productType: intent?.productType || null,
      }).catch(() => {});
    }

    // --- Retrieval: two arms already firing above, joined by a third here --
    //
    // One search engine cannot serve both of arms 1+2's jobs. Perspective
    // ("is this any good, what goes wrong with it, what do owners say") and
    // price tail ("what does it cost right now in India") reward completely
    // different queries and different indexes — measured 2026-07-30: Brave
    // alone returns forum discussions, Serper alone reliably surfaces Indian
    // price-aggregator pages with live rupee figures. Running both, on two
    // queries written by the intent layer for their separate purposes,
    // gives the synthesis layer two genuinely different views instead of
    // one view twice.
    //
    // A third, conditional arm: when the leading partner candidate has thin
    // rating evidence, a targeted review lookup on that exact product — this
    // one DOES need topMatches, so it's only ever addable here, not above.
    //
    // All arms run concurrently and every one degrades to silence — live
    // retrieval improves an answer, it must never be able to prevent one.
    let searchContext = "";
    let searchUsed = false;
    try {
      const lead = topMatches[0]?.listing;
      const leadIsThin = lead && Number(lead.ratingCount || 0) < THIN_RATING_COUNT;
      const jobs = [...earlySearchJobs];

      if (leadIsThin) {
        const name = `${lead.brand || ""} ${lead.product || ""}`.trim().slice(0, 90);
        jobs.push(
          webSearch(`${name} review`, 3, userCountry, reviewSearchProvider()).then((res) =>
            formatSearchContext(res, `What reviewers say about ${name} (this product has only ${lead.ratingCount || 0} ratings on the retailer, so treat it as thin evidence)`)
          )
        );
      }

      if (jobs.length) {
        const parts = (await Promise.all(jobs)).filter(Boolean);
        searchContext = parts.join("");
        searchUsed = parts.length > 0;
      }
    } catch (err) {
      console.error("Live search failed, answering without it:", err.message);
    }

    // --- Build the model request. Only product/brand/price ever go in. ---
    // Tell the model where the shopper is, so it recommends products they can
    // actually buy, priced in their currency. Without this it defaults to US/UK
    // brands and dollar prices — useless advice for a shopper in India.
    const COUNTRY_NAMES = {
      IN: "India", US: "the United States", GB: "the United Kingdom",
      CA: "Canada", AU: "Australia", DE: "Germany", FR: "France",
      SG: "Singapore", AE: "the UAE", NZ: "New Zealand", IE: "Ireland",
    };
    const CURRENCIES = {
      IN: "INR (₹)", US: "USD ($)", GB: "GBP (£)", CA: "CAD ($)",
      AU: "AUD ($)", DE: "EUR (€)", FR: "EUR (€)", SG: "SGD ($)",
      AE: "AED", NZ: "NZD ($)", IE: "EUR (€)",
    };
    // Which language to answer in. Translating afterwards reads badly for
    // anything conversational, so the model writes in the target language
    // from the start — including the alternatives and the microsite copy.
    const locale = resolveLocale({
      stored: requestedLocale,
      country: userCountry,
      acceptLanguage: req.headers.get("accept-language"),
    });
    const language = languageForModel(locale);
    const languageContext =
      language === "English"
        ? ""
        : `\n\nWrite your entire response in ${language}, including the headline, reasoning, who it's for, who should skip it, and the alternatives. Use natural, idiomatic ${language} — this is being read by a native speaker, not translated. Keep the JSON field names in English; only the values are in ${language}.`;

    const locationContext = userCountry
      ? `\n\nThe shopper is in ${COUNTRY_NAMES[userCountry] || userCountry}. Recommend products that are genuinely available to buy there, from brands that sell in that market, and give prices in ${CURRENCIES[userCountry] || "the local currency"}. Do not recommend products the person cannot realistically buy or receive. Apply the same rule to the alternatives.`
      : "";

    // What the shopper told us via the pre-research clarifying question(s)
    // (app/api/clarify) — this is what makes those answers actually reach
    // synthesis, not just retrieval. Treated as authoritative context, same
    // weight as the original query.
    const clarificationContext = safeClarifications.length
      ? `\n\nThe shopper answered a quick question before we researched:\n${safeClarifications
          .map((c) => `- ${c.question ? `${c.question} ` : ""}${c.answer}`)
          .join("\n")}`
      : "";

    // Browse-style categories (clothes, shoes, bags, jewellery, decor,
    // gifts — see lib/queryIntent.js's choiceMode) get a few more real
    // options alongside the pick; spec-driven ones (electronics,
    // appliances) keep the single sharp pick. Needs at least two offered
    // products to mean anything. Anything unclassified is "decide".
    const maxExtras = maxExtrasForMode(intent?.choiceMode);
    const browseMode = maxExtras > 0 && topMatches.length > 1;
    const candidatesById = new Map(candidates.map((l) => [l.id, l]));
    const partnerInstruction = browseMode
      ? `Judge each exactly as you would if no money were involved. Show the shopper a few real options to choose between, not a single verdict. First choose your main pick as sponsoredChoiceId, exactly as you normally would. Then list up to ${maxExtras} OTHER offered products in alsoConsiderIds — AIM FOR AT LEAST 2 whenever that many genuinely qualify. Every one must clear the SAME bar as your pick — it satisfies every attribute the person stated (size, resolution, colour, type and so on), it respects their budget or the range their query implies, and it is genuinely worth buying — and together they must give real variety: a different brand, style, feature set or price point from your pick and from each other, never near-duplicates.${
          intent?.budgetStated
            ? " The person gave a budget, so the pick and the extras together should span the price range up to it: when qualifying products sit in the upper part of the range, at least one of the options you show must be one of them — do not let the whole set cluster at the cheap end, and do not read a lower price as a better fit."
            : ""
        } Never pad with a product that fails a stated requirement: if only one or two genuinely qualify, list only those, and if none do, return []. Choose them on fit and variety alone. Mark every product you would be comfortable showing as fits:true in candidateFitment. Do not mention or refer to these extra options anywhere in your answer text — the interface presents them on its own.`
      : `Judge each exactly as you would if no money were involved. Choose the ONE that genuinely answers the question, or none. Return alsoConsiderIds as [].`;

    const userContent = `Query: ${query}${languageContext}${locationContext}${clarificationContext}${
      vision?.isProduct && vision.description
        ? `\n\nThe shopper attached a photo of a product. It shows: ${vision.description}${vision.visibleBrand ? ` (visible brand: ${vision.visibleBrand})` : ""}. Treat this as what they are looking for or looking to match, and say what you can see in it so they know you understood the photo.`
        : vision && !vision.isProduct
        ? `\n\nThe shopper attached an image, but no product could be identified in it. Say so plainly and ask what they are looking for.`
        : attachment?.name
        ? `\nAttachment: "${attachment.name}"`
        : ""
    }${
      topMatches.length
        ? `\n\nThe following partner products exist in our inventory and MIGHT be relevant:\n${topMatches
            .map(
              (m, i) =>
                `${i + 1}. [id ${m.listing.id}] ${m.listing.product} by ${m.listing.brand}, ${m.listing.price}${
                  overBudgetInfo(m.listing) ? ` [OVER BUDGET by ${overBudgetInfo(m.listing).symbol}${overBudgetInfo(m.listing).amount.toLocaleString("en-IN")}]` : ""
                }${
                  m.listing.rating ? `, rated ${m.listing.rating}/5 by ${m.listing.ratingCount || "some"} shoppers` : ""
                }${m.listing.description ? `. Retailer's description: ${m.listing.description}` : ""}`
            )
            .join("\n")}\nWhere a retailer's description is given it states what the listing actually is — colour, fabric, fit — which titles often omit. Check it against every attribute the person asked for: a product whose description shows a different colour from the one requested does NOT fit, whatever its title says.${
            topMatches.some((m) => overBudgetInfo(m.listing))
              ? ` Products marked [OVER BUDGET] cost more than the ceiling the person stated. Prefer any product that is within budget and genuinely fits. ${
                  topMatches.every((m) => overBudgetInfo(m.listing))
                    ? "Nothing in our inventory is within their budget, so these are the nearest options. For this case only, being over budget is NOT a reason to mark a product as not fitting or to decline to pick one: the interface labels it \"slightly over budget\" with the exact amount and the shopper decides. Judge fit on every OTHER attribute they asked for; if one meets them, mark it fits:true and choose the best as your pick. You MUST say plainly in your reasoning that it is over their budget and by roughly how much, and never imply it fits the budget. If none meets their other requirements, pick none."
                    : "Choose an over-budget product only if it is clearly better than every within-budget one, and if you do, say plainly that it is over budget and by roughly how much."
                }`
              : ""
          } ${partnerInstruction}`
        : ""
    }${formatIntentContext(intent)}${searchContext}${
      // Last in the message on purpose: the budget wording in the intent
      // context above says "ceiling", and the model followed that over an
      // earlier, softer near-miss note — it set fits:false for being
      // over budget (and for a modest rating count) every time.
      topMatches.some((m) => overBudgetInfo(m.listing))
        ? `\n\nNEAR-MISS RULE — this overrides any budget wording above. Some offered products are marked [OVER BUDGET]; the shopper sees each of those with a visible "slightly over budget" label and the exact amount, so being over budget alone must NOT make you mark a product fits:false. A modest rating count is likewise not a rejection reason — say it plainly in the answer instead. Work in this order: first judge every product on the OTHER things they asked for (size, resolution, colour, type, and so on). If a within-budget product meets them, prefer it. If none within budget does, but an [OVER BUDGET] product does, mark it fits:true, make the best such product your sponsoredChoiceId, and state in the reasoning that it is over budget and roughly by how much. Return null only if no product meets their other requirements.`
        : ""
    }`;

    // Server-side watchdog. This call is the one leg that can stall with no
    // error anywhere (observed: HTTP 200, a few deltas, then silence until
    // the connection was cut ~90s later, nothing logged). Three clocks, all
    // feeding one AbortController so a trip surfaces as a clean error line
    // rather than a hung stream:
    //   - HEADER_MS: Anthropic never answers the request at all.
    //   - IDLE_MS: headers arrived but no real event (pings don't count)
    //     for this long — the stalled-stream case.
    //   - TOTAL_MS: hard cap on the whole generation.
    // A healthy answer takes ~10s to first token and ~40s in all.
    const HEADER_MS = 30000;
    const IDLE_MS = 30000;
    const TOTAL_MS = 100000;
    const upstreamAbort = new AbortController();
    let watchdogReason = null;
    const trip = (why) => {
      if (watchdogReason) return;
      watchdogReason = why;
      upstreamAbort.abort();
    };
    let idleTimer = setTimeout(() => trip("no response from the research engine"), HEADER_MS);
    const totalTimer = setTimeout(() => trip("the answer took too long"), TOTAL_MS);
    const touchIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => trip("the research engine stopped responding mid-answer"), IDLE_MS);
    };
    const stopWatchdog = () => {
      clearTimeout(idleTimer);
      clearTimeout(totalTimer);
    };

    let anthropicResp;
    try {
      anthropicResp = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      signal: upstreamAbort.signal,
      headers: {
        "Content-Type": "application/json",
        "x-api-key": process.env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        // Raised from 1800 (2026-08-19): candidateFitment adds up to ~8
        // more small objects to the response. See the max_tokens comment
        // below this call — the same truncation failure that broke
        // searches when alternatives was added is exactly what under-
        // provisioning headroom on a schema change causes again.
        max_tokens: 2400,
        // Low temperature deliberately (2026-07-30). The default of 1.0 made
        // identical questions produce materially different verdicts run to
        // run — one call selected a product, the next declined entirely.
        // A shopper who re-asks must not get a contradictory answer, and we
        // can't calibrate a prompt against a moving target. Not zero: a
        // little variation keeps the prose from reading mechanically.
        temperature: 0.2,
        system: SYSTEM_PROMPT,
        messages: [{ role: "user", content: userContent }],
        // Streamed (2026-08-19): this call is comfortably the longest single
        // leg of the whole pipeline — a large structured JSON response from
        // Sonnet, made larger still by candidateFitment. Streaming lets the
        // shopper watch the pick appear as it's written instead of staring
        // at a spinner for the entire generation. Nothing downstream
        // (parsing, validation, gating, the DB write, rewards) changes — it
        // still only runs once the full response has accumulated; only the
        // wire format to OUR client changes, from one JSON body to a
        // sequence of NDJSON lines ending in one "final" line carrying
        // exactly the same payload shape this route has always returned.
        stream: true,
      }),
      });
    } catch (err) {
      stopWatchdog();
      console.error("Anthropic request failed:", watchdogReason || err.message);
      refundQuotaOnce();
      return Response.json(
        { error: "Research engine error", detail: "The research engine didn't respond in time. Please try again.", retryable: true },
        { status: 504 }
      );
    }

    if (!anthropicResp.ok) {
      stopWatchdog();
      const errText = await anthropicResp.text().catch(() => "");
      console.error("Anthropic API error:", anthropicResp.status, errText);
      refundQuotaOnce();
      return Response.json({ error: "Research engine error" }, { status: 502 });
    }
    touchIdle();

    const encoder = new TextEncoder();
    const outStream = new ReadableStream({
      async start(controller) {
        // Any error line means no answer was delivered, so give the pick back.
        const send = (obj) => {
          if (obj?.type === "error") refundQuotaOnce();
          controller.enqueue(encoder.encode(JSON.stringify(obj) + "\n"));
        };
        // Hand the client a retry ticket straight away: if the answer never
        // reaches it, a retry of this same query is free (lib/retryTicket.js).
        const ticket = issueRetryTicket(identity, query);
        if (ticket) send({ type: "ticket", ticket });

        // --- Relay Anthropic's SSE stream, accumulating the full text as
        // it arrives and forwarding each text delta to our own client
        // immediately. Anthropic's stream is a sequence of `data: {...}`
        // lines (blank-line separated); we only care about
        // content_block_delta (the actual text) and message_delta's
        // stop_reason (the max_tokens truncation check below).
        let raw = "";
        let stopReason = null;
        let upstreamError = null;
        let pickSent = false;
        const offeredIdsEarly = new Set(topMatches.map((m) => m.listing.id));
        try {
          const reader = anthropicResp.body.getReader();
          const decoder = new TextDecoder();
          let buf = "";
          // Diagnostic: log any long silence between upstream chunks, with
          // the event types seen in the chunk that ended it. Added while
          // chasing answers that paused ~50s mid-stream and then arrived in
          // one burst — this tells apart "Anthropic was slow" from "we were
          // blocked". Cheap, and only logs when a gap is abnormal.
          let lastChunkAt = Date.now();
          const streamStartedAt = lastChunkAt;
          while (true) {
            const { done, value } = await reader.read();
            const nowTs = Date.now();
            if (nowTs - lastChunkAt > 8000) {
              console.warn(`research upstream gap ${nowTs - lastChunkAt}ms (t+${nowTs - streamStartedAt}ms, done=${done}, raw=${raw.length} chars)`);
            }
            lastChunkAt = nowTs;
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            const lines = buf.split("\n");
            buf = lines.pop(); // last (possibly partial) line stays buffered
            for (const line of lines) {
              if (!line.startsWith("data: ")) continue;
              const payload = line.slice(6).trim();
              if (!payload || payload === "[DONE]") continue;
              let evt;
              try { evt = JSON.parse(payload); } catch { continue; }
              // Keep-alive pings prove the connection is open, not that the
              // model is producing anything, so they don't reset the idle clock.
              if (evt.type !== "ping") touchIdle();
              if (evt.type === "error") {
                // Anthropic reports mid-stream failures (overloaded, api
                // errors) as an `error` SSE event on an HTTP 200 — they
                // were ignored before, surfacing as a truncated answer.
                upstreamError = evt.error?.message || evt.error?.type || "upstream error";
                break;
              }
              if (evt.type === "content_block_delta" && evt.delta?.type === "text_delta") {
                raw += evt.delta.text;
                send({ type: "delta", text: evt.delta.text });

                // Early pick: the moment "alternatives" (schema field 8)
                // has actually closed, sponsoredChoiceId (field 6, earlier
                // in the same object) is guaranteed complete too — send the
                // pick card now rather than making the shopper wait through
                // candidateFitment and the rest of the bookkeeping fields
                // that follow it in the same JSON object.
                if (!pickSent) {
                  const altsRaw = extractBalancedValue(raw, "alternatives");
                  if (altsRaw !== null) {
                    try {
                      const altsParsed = JSON.parse(altsRaw);
                      const idRaw = extractBareValue(raw, "sponsoredChoiceId");
                      let pickChosenId = idRaw && idRaw !== "null" ? Number(idRaw) : null;
                      if (pickChosenId !== null && !offeredIdsEarly.has(pickChosenId)) pickChosenId = null;
                      const pickChosenMatch = pickChosenId ? candidates.find((l) => l.id === pickChosenId) || null : null;

                      // Browse-category extras (lib/moreChoices.js). The
                      // schema places alsoConsiderIds before alternatives,
                      // so it has closed by now — same early-send trick as
                      // the pick. Validated exactly as in the final event
                      // below; a parse hiccup just means the extras arrive
                      // with "final" instead.
                      let earlyMoreChoices = [];
                      if (browseMode && pickChosenMatch) {
                        try {
                          const extrasRaw = extractBalancedValue(raw, "alsoConsiderIds");
                          const extrasIds = extrasRaw ? JSON.parse(extrasRaw) : [];
                          earlyMoreChoices = pickMoreChoices({
                            lead: pickChosenMatch,
                            rawIds: extrasIds,
                            offeredIds: offeredIdsEarly,
                            candidatesById,
                            max: maxExtras,
                          });
                        } catch {
                          earlyMoreChoices = [];
                        }
                      }

                      // Non-affiliate fallback (2026-09-09, replacing the
                      // Amazon Associates single-link version, then
                      // 2026-09-09 again to source real matched result
                      // URLs instead of generic search templates — see
                      // pickShopLinks): the ONLY actionable product links
                      // when nothing in our own inventory was offered or
                      // fit — this was a "final"-only field before, so on
                      // a no-match answer the shopper saw the verdict text
                      // and refinement chips early but no product links at
                      // all until candidateFitment and the rest finished
                      // streaming, several seconds later. Same logic as
                      // the final event's version, computed here instead
                      // so it arrives at the same moment as everything
                      // else. priceSearchJob is already resolved by now
                      // (the model call itself only started after it —
                      // see where searchContext is built), so this await
                      // adds no real latency.
                      const earlyAlternatives = Array.isArray(altsParsed) ? altsParsed.slice(0, 3) : [];
                      let shopLinksEarly;
                      if (!pickChosenMatch) {
                        const term = [
                          extractStringField(raw, "shoppingTerm") || "",
                          earlyAlternatives[0]?.name || "",
                          typeof query === "string" ? query.trim() : "",
                        ].find((t) => t && t.length > 2);
                        if (term) {
                          const priceResults = await priceSearchJob;
                          const links = pickShopLinks(term.slice(0, 80), priceResults);
                          if (links.length) shopLinksEarly = links;
                        }
                      }

                      pickSent = true;
                      send({
                        type: "pick",
                        matchedListing: toClientPayload(pickChosenMatch),
                        quickCommerce: quickCommercePayload(intent),
                        moreChoices: earlyMoreChoices.map((l) => toClientPayload(l)),
                        alternatives: earlyAlternatives,
                        shopLinks: shopLinksEarly,
                        amazonPick: pickChosenMatch
                          ? null
                          : amazonPickPayload(extractStringField(raw, "shoppingTerm") || earlyAlternatives[0]?.name || query),
                      });
                    } catch {
                      // Not actually valid JSON yet despite balanced
                      // brackets (mid-escape edge case) — the "final" event
                      // will carry this correctly once the stream completes.
                    }
                  }
                }
              } else if (evt.type === "message_delta" && evt.delta?.stop_reason) {
                stopReason = evt.delta.stop_reason;
              }
            }
            if (upstreamError) break;
          }
        } catch (err) {
          stopWatchdog();
          console.error("Anthropic stream read failed:", watchdogReason || err.message);
          send({
            type: "error",
            error: "Research engine error",
            detail: watchdogReason
              ? "The answer stalled and was stopped. Please try again."
              : String(err?.message || err),
            retryable: true,
          });
          controller.close();
          return;
        }
        stopWatchdog();

        if (upstreamError) {
          console.error("Anthropic stream error event:", upstreamError);
          send({ type: "error", error: "Research engine error", detail: "The research engine hit a temporary problem. Please try again.", retryable: true });
          controller.close();
          return;
        }
        // A clean finish always carries a stop_reason; ending without one
        // means the connection dropped mid-answer.
        if (stopReason === null) {
          console.error("Anthropic stream ended without a stop_reason (interrupted).");
          send({ type: "error", error: "Research engine error", detail: "The answer was interrupted before it finished. Please try again.", retryable: true });
          controller.close();
          return;
        }

        // If the model hit the token ceiling, its JSON is cut off mid-object
        // and will never parse. Say so plainly rather than reporting a vague
        // "unexpected response" — this exact case broke searches when the
        // alternatives field was added without raising max_tokens.
        if (stopReason === "max_tokens") {
          console.error("Model response truncated at max_tokens — raise the cap.");
          send({ type: "error", error: "Research engine error", detail: "The answer was cut off before it finished. Try a shorter question." });
          controller.close();
          return;
        }

        // --- Everything below is the same parsing/validation/write logic
        // this route has always run, now inside the stream so a failure
        // here becomes a clean {type:"error"} line instead of either an
        // unhandled rejection or a client left waiting forever.
        try {
          raw = raw.trim();
          // The model sometimes wraps its JSON in markdown code fences
          // (```json ... ```). Strip them before parsing, otherwise
          // JSON.parse throws on the leading backticks even though the
          // answer is valid.
          if (raw.startsWith("```")) {
            raw = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
          }
          let parsed;
          try {
            parsed = JSON.parse(raw);
          } catch (firstErr) {
            // Repair the classic shopping-content malformation before
            // failing: an inch mark inside a string ('At ₹1 lakh for a
            // 55"+ TV...') is an unescaped quote to JSON.parse. A digit +
            // quote NOT followed by a JSON structural character (, } ] :)
            // is an inch symbol — rewrite it as "-inch" and retry. Seen in
            // production 2026-07-22.
            try {
              const repaired = raw.replace(/(\d)\s*"(?=\s*[^,}\]:\s]|\s+[a-zA-Z+&(₹])/g, "$1-inch");
              parsed = JSON.parse(repaired);
              console.warn("Model JSON needed inch-mark repair; recovered.");
            } catch (e) {
              console.error("Failed to parse model response as JSON:", raw);
              send({
                type: "error",
                error: "Research engine returned an unexpected response",
                detail: `Could not parse the answer (${raw?.length || 0} chars). Starts: ${String(raw).slice(0, 80)}`,
              });
              controller.close();
              return;
            }
          }

          // Resolve the model's sponsored choice. The id must be one we
          // actually offered — a hallucinated or stale id resolves to
          // nothing, so the model can only ever select from the shortlist,
          // never inject a product. Null or absent means the model judged
          // nothing genuinely relevant, and no card is shown. (Legacy
          // sponsoredRelevant handled during the schema transition: true
          // selects the top candidate, false selects nothing.)
          const offeredIds = new Set(topMatches.map((m) => m.listing.id));
          let chosenId = Number(parsed.sponsoredChoiceId);
          if (!offeredIds.has(chosenId)) chosenId = null;
          if (chosenId === null && parsed.sponsoredRelevant === true && topMatches.length > 0) {
            chosenId = topMatches[0].listing.id;
          }
          const chosenMatch = chosenId ? candidates.find((l) => l.id === chosenId) || null : null;

          // Browse-category extras — the same validation as the early
          // pick event, run once more against the fully-parsed response,
          // which is what the client ultimately keeps. Empty (and the
          // field omitted from the UI) for every spec-driven category.
          // Backfill (2026-11-20): if the model nominated fewer than it could
          // have, products it ITSELF marked fits:true in candidateFitment fill
          // the remaining slots, in the order it offered them — so "at least
          // three options" holds whenever enough genuinely fit. Nothing the
          // model rejected is ever shown, and nothing here sees commission.
          const fitIds = Array.isArray(parsed.candidateFitment)
            ? parsed.candidateFitment.filter((c) => c && c.fits === true).map((c) => Number(c.id))
            : [];
          const moreChoices = browseMode
            ? pickMoreChoices({
                lead: chosenMatch,
                rawIds: [...(Array.isArray(parsed.alsoConsiderIds) ? parsed.alsoConsiderIds : []), ...fitIds],
                offeredIds,
                candidatesById,
                max: maxExtras,
              })
            : [];

          // Validate taskType against the fixed taxonomy — microsite linking
          // (matching microsites by shared task type) depends on exact
          // string equality, so a stray capitalization or typo from the
          // model would silently break that feature without this check.
          const VALID_TASK_TYPES = ["research", "creative", "technical", "predictive", "analysis"];
          const taskType = VALID_TASK_TYPES.includes(parsed.taskType) ? parsed.taskType : "research";

          // Fermionic/anyonic fitment — validate ids belong to what was
          // actually offered, same guard as sponsoredChoiceId above: a
          // hallucinated id is dropped rather than trusted. Admin-only (see
          // sponsoredDebug below), this is the explicit "why we said no"
          // record for every candidate, not just the one that was picked.
          const candidateFitment = Array.isArray(parsed.candidateFitment)
            ? parsed.candidateFitment
                .filter((c) => c && offeredIds.has(Number(c.id)))
                .map((c) => ({
                  id: Number(c.id),
                  fits: c.fits === true,
                  reason: typeof c.reason === "string" ? c.reason.slice(0, 200) : "",
                  valueStatement: c.fits === true && typeof c.valueStatement === "string" ? c.valueStatement.slice(0, 200) : "",
                }))
            : [];

          // Cosmic popularity signal — the model's own judgment, validated
          // against the fixed taxonomy lib/publicationGate.js understands.
          // Never blocks: an invalid/missing value is stored as null, which
          // the gate treats as "unknown, don't block" rather than a failure.
          const VALID_POPULARITY = ["high", "medium", "low", "niche"];
          const popularityLevel = VALID_POPULARITY.includes(parsed.popularityLevel) ? parsed.popularityLevel : null;

          // --- Write the microsite record. Note: queryHash, not the raw ---
          // --- query, is stored, so no user's question is ever retained. ---
          const queryHash = await hashQuery(query);
          // Build a publishable page from the answer — but only when the
          // model was able to reduce the question to a generic shopping
          // topic. A question too personal to generalise gets stored as
          // before and never becomes a page.
          const publicTopic = typeof parsed.publicTopic === "string" ? parsed.publicTopic.trim() : "";
          let slug = null;
          if (publicTopic.length > 8) {
            const base = slugify(publicTopic);
            if (base) {
              try { slug = await reserveSlug(base); } catch { slug = null; }
            }
          }

          // Fire-and-forget (2026-08-19 speed pass): nothing in the
          // response below reads from this call's result, so awaiting it
          // before responding was pure added latency — one DB round trip
          // the shopper waited through for no reason. Same pattern already
          // used for recordEvent/recordSearchQuery above. Bonus: a write
          // hiccup here (sitemap/analytics bookkeeping) can no longer fail
          // the whole request.
          const pageJob = insertMicrosite({
            title: parsed.micrositeTitle,
            summary: parsed.micrositeSummary,
            taskType,
            // Gate input: a page written without live retrieval has no
            // original evidence behind it and cannot earn an indexed URL.
            searchPerformed: searchUsed,
            learnings: parsed.learnings,
            listingId: chosenMatch?.id || null,
            queryHash,
            slug,
            topic: publicTopic || null,
            headline: parsed.headline,
            body: parsed.reasoning,
            whoFor: parsed.whoItsFor,
            whoSkip: parsed.whoShouldSkip,
            // Safety net for the prompt rule above: drop any alternative
            // that names the product we already showed as the sponsored pick.
            alternatives: (parsed.alternatives || []).filter((a) => {
              if (!chosenMatch || !a?.name) return true;
              const alt = String(a.name).toLowerCase().replace(/[^a-z0-9 ]/g, " ");
              const picked = `${chosenMatch.brand || ""} ${chosenMatch.product || ""}`
                .toLowerCase()
                .replace(/[^a-z0-9 ]/g, " ");
              const altWords = new Set(alt.split(/\s+/).filter((w) => w.length > 3));
              const pickWords = new Set(picked.split(/\s+/).filter((w) => w.length > 3));
              if (!altWords.size) return true;
              let shared = 0;
              for (const w of altWords) if (pickWords.has(w)) shared++;
              return shared / altWords.size < 0.6; // mostly the same product
            }),
            country: userCountry,
            // What lib/clarify.js asked and what the shopper answered, if
            // anything — recorded alongside the answer it shaped, same idea
            // as gate_result, so the questions that actually moved a pick
            // can be reviewed later rather than trusted blind.
            clarifications: safeClarifications,
            // Cosmic gate input — see lib/publicationGate.js's popularity
            // check. Recorded even when null (model didn't return a valid
            // value): a missing signal is "unknown, don't block", never a
            // silent failure.
            popularityLevel,
          })
            // The shopper's answer is short on purpose. For answers that could
            // earn a public page, write the fuller page text now, after the
            // response has gone out (waitUntil), from the same evidence.
            .then(async (micrositeId) => {
              if (!micrositeId) return;
              const skipped = skipReason({ slug, searchUsed, taskType, popularityLevel });
              if (skipped) {
                await setMicrositePageNote(micrositeId, `Long page not attempted: ${skipped}`);
                return;
              }
              const { body: longBody, note } = await writeAnswerPage({
                topic: publicTopic,
                headline: parsed.headline,
                reasoning: parsed.reasoning,
                whoFor: parsed.whoItsFor,
                whoSkip: parsed.whoShouldSkip,
                alternatives: parsed.alternatives,
                pick: chosenMatch,
                searchContext,
                language,
              });
              if (longBody) await setMicrositeBody(micrositeId, longBody);
              await setMicrositePageNote(micrositeId, note);
            })
            .catch((err) => console.error("insertMicrosite/answer page failed:", err.message));
          waitUntil(pageJob);

          // See pickShopLinks/priceSearchJob above — already resolved by
          // now (needed well before this point, to build the model's own
          // prompt), so this await adds no real latency.
          let finalShopLinks;
          if (!chosenMatch) {
            const term = [
              typeof parsed.shoppingTerm === "string" ? parsed.shoppingTerm.trim() : "",
              parsed.alternatives?.[0]?.name || "",
              typeof query === "string" ? query.trim() : "",
            ].find((t) => t && t.length > 2);
            if (term) {
              const priceResults = await priceSearchJob;
              const links = pickShopLinks(term.slice(0, 80), priceResults);
              if (links.length) finalShopLinks = links;
            }
          }

          // Live price for what we are about to show — the pick and its extras
          // — read from the merchant's own page when we can (lib/priceProbe.js),
          // because the feed's price can be weeks old. Only listings a shopper's
          // question just surfaced are ever checked (nothing is scheduled or
          // tracked over time). All checks run together, capped at 2.5s so they
          // can never hold the answer up; one that misses the cap finishes in
          // the background so the next shopper sees the right price.
          // Everything here is best-effort.
          let priceInfo = null;
          try {
            const shown = [chosenMatch, ...moreChoices].filter((l) => l && isProbeSupported(l.networkLink));
            if (shown.length) {
              const jobs = shown.map((l) => refreshPickPrice(l.id, { maxAgeHours: 6 }));
              waitUntil(Promise.allSettled(jobs));
              const results = await Promise.race([
                Promise.all(jobs),
                new Promise((resolve) => setTimeout(() => resolve(null), 2500)),
              ]);
              if (results) {
                shown.forEach((l, i) => {
                  const r = results[i];
                  if (r?.price && r.changed) l.price = formatInr(r.price);
                });
                const leadResult = chosenMatch ? results[shown.indexOf(chosenMatch)] : null;
                if (leadResult && ["ok", "out_of_stock", "fresh"].includes(leadResult.status)) {
                  priceInfo = { verified: true };
                }
              }
            }
          } catch (err) {
            console.error("Live price step failed (ignored):", err.message);
          }

          send({
            type: "final",
            priceInfo,
            quickCommerce: quickCommercePayload(intent),
            headline: parsed.headline,
            reasoning: parsed.reasoning,
            whoItsFor: parsed.whoItsFor,
            whoShouldSkip: parsed.whoShouldSkip,
            confidence: parsed.confidence,
            imageUnderstanding: vision?.isProduct ? vision.description : null,
            alternatives: Array.isArray(parsed.alternatives) ? parsed.alternatives.slice(0, 3) : [],
            taskType,
            // The model's judgment now decides whether a paid placement
            // appears. Previously the card rendered whenever the keyword
            // matcher found something, even when the model had just told
            // the reader the product was irrelevant — showing a buy button
            // under an explanation of why not to buy it. A sponsored slot
            // we can't defend is worth less than an empty one.
            matchedListing: toClientPayload(chosenMatch),
            // A few more real options for browse-style categories (clothes,
            // shoes, bags...) — empty array everywhere else. Chosen by the
            // model on fit and variety; it never sees commission data.
            moreChoices: moreChoices.map((l) => toClientPayload(l)),
            // Non-affiliate shop-search links — ONLY when no partner
            // product matched: when the genuine pick isn't in anything we
            // monetize, the honest fallback is to point at where it's
            // actually sold, not to substitute a DIFFERENT product just
            // because that one earns us a commission. Real, matched result
            // URLs (see pickShopLinks above), not generic search-URL
            // templates, and not restricted to any fixed set of retailers.
            shopLinks: finalShopLinks,
            amazonPick: chosenMatch
              ? null
              : amazonPickPayload(
                  (typeof parsed.shoppingTerm === "string" && parsed.shoppingTerm.trim()) ||
                    parsed.alternatives?.[0]?.name ||
                    query
                ),
            // Search points: registered users earn per pick under a daily
            // cap; guests see a day-expiring figure computed from today's
            // picks (never stored — vanishes at midnight unless they sign
            // up and claim). Both are best-effort: a rewards hiccup must
            // never fail a search.
            rewards: await (async () => {
              try {
                if (userId) {
                  // A free retry earns only if the attempt it retries was never
                  // credited (see creditSearchPoints), so points are counted
                  // exactly once per search, including the first one.
                  const sp = await creditSearchPoints(userId, { queryKey: retryQueryKey(query), isRetry: isFreeRetry });
                  return { kind: "user", ...sp };
                }
                // Guest totals now include click/purchase points too, not
                // just search, so this always reads the live combined total.
                const guestToday = await getGuestDayPoints(identity);
                return { kind: "guest", guestToday, perPick: LOYALTY.POINTS.GUEST_PER_PICK };
              } catch (e) {
                console.error("Search points failed:", e.message);
                return null;
              }
            })(),
            // Model-suggested refinements, hard-capped and length-limited —
            // these render as tappable chips that append to the query and
            // re-run.
            refinements: Array.isArray(parsed.refinements)
              ? parsed.refinements.filter((r) => typeof r === "string" && r.trim() && r.length <= 40).slice(0, 3)
              : [],
            // Complementary-item suggestions (2026-09) — same shape/cap as
            // refinements above, but these render as a SEPARATE chip row
            // that starts a genuinely new search (not appended to the
            // current query) — see ResearchTab.jsx's archiveAndClearResult.
            alsoNeeded: Array.isArray(parsed.alsoNeeded)
              ? parsed.alsoNeeded.filter((r) => typeof r === "string" && r.trim() && r.length <= 40).slice(0, 3)
              : [],
            // Admins only: what the matcher offered and what the model
            // chose, so "why is there no card" is answerable by looking, not
            // by inference. Never sent to regular users — it names
            // inventory they weren't shown.
            ...(admin
              ? {
                  sponsoredDebug: {
                    offered: topMatches.map((m) => ({ id: m.listing.id, product: m.listing.product, price: m.listing.price, score: Number(m.score.toFixed(1)) })),
                    chosenId: chosenMatch?.id || null,
                    // Browse/decide classification and which extras were
                    // actually kept after validation, vs what the model
                    // nominated — so a missing extras row is diagnosable.
                    choiceMode: intent?.choiceMode || null,
                    moreChoiceIds: moreChoices.map((l) => l.id),
                    modelNominatedIds: Array.isArray(parsed.alsoConsiderIds) ? parsed.alsoConsiderIds : [],
                    // Fermionic/anyonic — why every offered candidate was or
                    // wasn't a fit, not just the one that was picked.
                    candidateFitment,
                    popularityLevel,
                  },
                }
              : {}),
            limit,
            searchUsed,
          });
        } catch (err) {
          console.error("Research route post-processing error:", err);
          send({ type: "error", error: "Unable to complete research", detail: String(err?.message || err) });
        } finally {
          controller.close();
        }
      },
    });

    return new Response(outStream, {
      headers: {
        "Content-Type": "application/x-ndjson; charset=utf-8",
        // Streamed answer: ask intermediaries not to buffer or transform it.
        // NOTE: these headers did NOT cure the ~60s mid-stream freezes seen
        // live (they reproduced afterwards, on mobile data too, with no
        // upstream gap logged server-side — a delivery-path problem). They
        // are harmless; the real mitigation is the client's idle timeout
        // plus the free retry in lib/retryTicket.js.
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
        "Content-Encoding": "identity",
      },
    });
  } catch (err) {
    console.error("Research route error:", err);
    refundQuotaOnce();
    // Include the real message so the UI can show what actually failed
    // instead of a generic "try rephrasing" that hides the cause.
    return Response.json(
      { error: "Unable to complete research", detail: String(err?.message || err) },
      { status: 500 }
    );
  }
}

// --- Mid-stream partial extraction (2026-08-19 speed pass) ---------------
//
// The product pick + alternatives (fields 6-8 of SYSTEM_PROMPT's schema)
// are what a shopper is actually waiting to see, but candidateFitment and
// the other backend-only bookkeeping fields that follow them in the same
// JSON object can add real generation time on top — time the shopper has
// no reason to wait through before seeing their pick. These two helpers let
// the SSE relay loop below detect the moment "alternatives" has actually
// closed and send matchedListing/alternatives immediately, well before the
// full response (and its "final" event) is done.
//
// String-aware balanced-bracket extraction: returns the raw JSON substring
// for `"key": [...]` or `"key": {...}` once its closing bracket has
// actually streamed in (brackets inside quoted strings don't count), or
// null if the key isn't found yet or its value isn't closed yet.
function extractBalancedValue(text, key) {
  const keyIdx = text.indexOf(`"${key}"`);
  if (keyIdx === -1) return null;
  const colonIdx = text.indexOf(":", keyIdx + key.length + 2);
  if (colonIdx === -1) return null;
  let i = colonIdx + 1;
  while (i < text.length && /\s/.test(text[i])) i++;
  const openChar = text[i];
  if (openChar !== "[" && openChar !== "{") return null;
  const closeChar = openChar === "[" ? "]" : "}";
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let j = i; j < text.length; j++) {
    const ch = text[j];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === openChar) depth++;
    else if (ch === closeChar) {
      depth--;
      if (depth === 0) return text.slice(i, j + 1);
    }
  }
  return null; // not closed yet
}

// A bare (unquoted) value — number or null — followed by a real delimiter,
// so a still-typing "4" isn't mistaken for a complete "4" when it's about
// to become "42".
function extractBareValue(text, key) {
  const m = text.match(new RegExp(`"${key}"\\s*:\\s*(-?\\d+|null)\\s*[,}]`));
  return m ? m[1] : null;
}

// A closed string value — real closing quote required, so a still-typing
// value isn't returned half-written. Used at "pick" time for shoppingTerm,
// which by then (field 7 of the schema, one before alternatives) is
// guaranteed to have already closed.
function extractStringField(text, key) {
  const m = text.match(new RegExp(`"${key}"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*")`));
  if (!m) return null;
  try { return JSON.parse(m[1]); } catch { return null; }
}

// Shown ONLY when nothing in our own affiliate inventory matched — see the
// two call sites below. Deliberately untracked, untagged real result URLs
// (no Associates tag, no network sub-id, nothing to click through for us
// to earn on): the honest fallback when the actual pick is outside every
// inventory we monetize is to point at somewhere it's genuinely, verifiably
// sold — not a generic "search Amazon for this" template link that might
// not even carry it, and not restricted to any fixed set of retailers.
//
// Sourced from the SAME price-search results already fetched to let the
// model price the pick and its alternatives (see priceSearchJob above) —
// zero extra latency, since those results are already resolved by the
// time either call site below runs. A result only qualifies if its own
// TITLE genuinely names the pick (word-overlap against shoppingTerm,
// same mechanical-recall-gate philosophy as lib/listingMatcher.js) — a
// page that merely mentions the brand once, or a review/comparison
// article rather than a retailer page, doesn't count. Returns fewer than
// 3 links, or none at all, when that's honestly all the evidence supports.
const SHOP_LINK_BLOCKED_HOSTS = [
  "youtube.com", "youtu.be", "reddit.com", "quora.com", "wikipedia.org",
  "facebook.com", "instagram.com", "twitter.com", "x.com", "pinterest.com",
  "searchllm.shop",
];
const SHOP_LINK_HOST_LABELS = {
  "amazon.in": "Amazon.in", "flipkart.com": "Flipkart", "myntra.com": "Myntra",
  "nykaa.com": "Nykaa", "croma.com": "Croma", "reliancedigital.in": "Reliance Digital",
  "tatacliq.com": "Tata Cliq", "ajio.com": "Ajio", "meesho.com": "Meesho",
  "vijaysales.com": "Vijay Sales", "snapdeal.com": "Snapdeal",
};
function shopLinkLabel(hostname) {
  const bare = hostname.replace(/^www\./, "");
  if (SHOP_LINK_HOST_LABELS[bare]) return SHOP_LINK_HOST_LABELS[bare];
  const name = bare.split(".")[0];
  return name.charAt(0).toUpperCase() + name.slice(1);
}
function pickShopLinks(term, priceResults) {
  if (!term || !Array.isArray(priceResults) || !priceResults.length) return [];
  const tokens = extractQueryTerms(term).filter((t) => t.length >= 3);
  if (!tokens.length) return [];

  const seen = new Set();
  const scored = [];
  for (const r of priceResults) {
    let hostname;
    try { hostname = new URL(r.url).hostname.toLowerCase(); } catch { continue; }
    if (SHOP_LINK_BLOCKED_HOSTS.some((h) => hostname === h || hostname.endsWith(`.${h}`))) continue;
    const bareHost = hostname.replace(/^www\./, "");
    if (seen.has(bareHost)) continue; // one link per retailer

    const title = (r.title || "").toLowerCase();
    let matched = 0;
    for (const t of tokens) {
      const re = new RegExp(`(^|\\W)${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\W|$)`, "i");
      if (re.test(title)) matched++;
    }
    // At least 2 distinct terms, or every term when the pick only yields
    // one or two — a single incidental word match ("the" brand appearing
    // in an unrelated listing) is not enough to call a page a real match.
    const need = Math.min(2, tokens.length);
    if (matched < need) continue;

    seen.add(bareHost);
    scored.push({ label: shopLinkLabel(hostname), url: r.url, matched });
  }
  return scored.sort((a, b) => b.matched - a.matched).slice(0, 3);
}

async function hashQuery(text) {
  const enc = new TextEncoder().encode(text.toLowerCase().trim());
  const hashBuffer = await crypto.subtle.digest("SHA-256", enc);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}
