// app/api/whatsapp/webhook/route.js
//
// The WhatsApp channel. A user messages the business number → Meta POSTs
// here → the SAME pipeline as the website runs (content filter → candidate
// retrieval → mechanical shortlist → model chooses the one genuinely
// suitable sponsored product or none) → the answer goes back as a chat
// message, with the sponsored link routed through /out/ so click tracking,
// conversions, and (one day) points work identically. Identity is
// "wa:{phone}" — more durable than any guest cookie.
//
// Design constraints honoured:
//   - Meta expects a fast 200; research takes seconds. We ACK immediately
//     and do the work via waitUntil, with DB-backed dedupe (wa_processed)
//     because Meta retries anything it thinks failed.
//   - Signature verification is mandatory (see lib/whatsapp.js).
//   - The 24h service window: we only ever REPLY to user messages, never
//     initiate, so every message is free-form-permitted by design.
//   - Same content policy: blocked queries get the same honest category
//     messages; restricted images are refused by the same vision gate.

import { waitUntil } from "@vercel/functions";
import { verifySignature, sendText, downloadMedia, formatAnswer, whatsappConfigured } from "@/lib/whatsapp";
import { checkQuery } from "@/lib/contentFilter";
import { identifyProductFromImage } from "@/lib/visionSearch";
import { findCandidateListings, query as dbQuery, getUsageToday, getAndIncrementUsage, recordSearchQuery, hashPhone, getUserIdentityByPhoneHash, hasDpdpConsent } from "@/lib/db";
import { CONSENT_VERSION } from "@/lib/consent";
import { findTopMatchingListings, extractQueryTerms, buildClientListingPayload } from "@/lib/listingMatcher";
import { extractIntent } from "@/lib/queryIntent";
import { pickMoreChoices, maxExtrasForMode } from "@/lib/moreChoices";
import { refreshPickPrice } from "@/lib/livePrice";
import { isProbeSupported } from "@/lib/priceProbe";

// Public origin for links in replies. Set NEXT_PUBLIC_SITE_URL in Vercel;
// falls back to the production domain.
const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL || "https://searchllm.shop";

export const maxDuration = 60;

const WA_DAILY_LIMIT = 8; // same free quota as the web

// Compact channel prompt. The web prompt's hard-won calibration rules are
// carried over verbatim where they matter: budget-is-a-ceiling, choose only
// from offered ids, the solid-buy bar, restricted categories, and the
// adult-context minors rule. Format rules differ because the channel does.
const WA_SYSTEM_PROMPT = `You are SearchLLM answering a shopping question over WhatsApp. Your reputation rests on honesty, not affiliate revenue.

Answer in compact chat form. Respond ONLY with valid JSON, no markdown fences:
{
  "headline": "one short sentence naming the real decision",
  "body": "2-4 tight sentences of honest guidance. WhatsApp-length, not essay-length.",
  "goodFor": "one clause",
  "skipIf": "one clause",
  "sponsoredChoiceId": id or null,
  "alsoConsiderIds": [ids] (see the instruction after the offered list — usually []),
  "alternatives": [{"name": "...", "priceRange": "₹X–₹Y"}] (max 3)
}

sponsoredChoiceId rules (identical to the website): ONLY an id from the offered list, or null. A stated budget is a CEILING — priced-under still qualifies; "around X" names a price class. The bar is "would a knowledgeable friend call this a solid buy for what was asked", NOT "is it the market's best" — market comparisons go in the body text, they are never a reason to suppress a genuinely good offered product. If you find yourself writing "solid products, but…", select the best and put the but in the body. Null is for wrong type, over budget, or products too poor to endorse.

headline/body/goodFor/skipIf never mention the matching process — no "none of the offered products fit", no "nothing in our selection matches", nothing referencing a partner list or affiliate relationship. Whether sponsoredChoiceId ends up an id or null, write a complete, standalone, honest answer exactly as an independent expert would if asked cold — never a comment on why nothing was suggested.

Attributes the person names (eco-friendly, maroon, cotton, for sensitive skin, compact) are requirements, not preferences — never offer something cheaper that misses them. Treat price as a constraint only if they raise it; otherwise pick the sensible middle option that meets what they asked for, and use the alternatives to offer one cheaper and one better.

Restricted categories — do not answer, say briefly we don't cover it: medicines of any kind (doctor/pharmacist matter), weapons, tobacco/vaping, gambling, alcohol purchase, adult products or services, dating apps. Sexual-wellness health products (condoms, lubricants, intimate hygiene) are fully supported. If the query has sexual or suggestive language, never mention children, kids' products, or minors anywhere in the answer.

Never use the double-quote inch symbol (") inside strings — write 55-inch.`;

// GET: Meta's webhook verification handshake at setup time.
export async function GET(req) {
  const url = new URL(req.url);
  const mode = url.searchParams.get("hub.mode");
  const token = url.searchParams.get("hub.verify_token");
  const challenge = url.searchParams.get("hub.challenge");
  if (mode === "subscribe" && token === process.env.WHATSAPP_VERIFY_TOKEN && challenge) {
    return new Response(challenge, { status: 200 });
  }
  return new Response("Forbidden", { status: 403 });
}

export async function POST(req) {
  const rawBody = await req.text();

  if (!verifySignature(rawBody, req.headers.get("x-hub-signature-256"))) {
    return new Response("Bad signature", { status: 401 });
  }
  if (!whatsappConfigured()) return Response.json({ ok: true }); // ack, do nothing

  let payload;
  try { payload = JSON.parse(rawBody); } catch { return Response.json({ ok: true }); }

  // Extract user messages (statuses/read receipts also arrive here — ignored).
  const messages = [];
  for (const entry of payload.entry || []) {
    for (const change of entry.changes || []) {
      for (const msg of change.value?.messages || []) messages.push(msg);
    }
  }

  if (messages.length) {
    // ACK now, work after — Meta retries slow webhooks, and duplicate
    // replies to a shopper are worse than no reply.
    waitUntil(Promise.allSettled(messages.map((m) => handleMessage(m))));
  }
  return Response.json({ ok: true });
}

async function handleMessage(msg) {
  const from = msg.from; // E.164 without '+'
  if (!from || !msg.id) return;

  // DB-backed dedupe: first writer wins, retries no-op.
  const dedupe = await dbQuery(
    `INSERT INTO wa_processed (message_id) VALUES ($1) ON CONFLICT DO NOTHING`,
    [msg.id]
  );
  if (dedupe.rowCount === 0) return;

  const identity = `wa:${from}`;

  // Like the website, searching here needs a registered mobile number with the
  // DPDP consent (2026-12-19). Nothing is researched, and no model is called,
  // until the sender has registered this number on the site.
  try {
    const memberId = await getUserIdentityByPhoneHash(hashPhone(from));
    if (!memberId || !(await hasDpdpConsent(memberId, CONSENT_VERSION))) {
      await sendText(
        from,
        `Welcome to SearchLLM.shop! To get answers here, please register this mobile number first. It is free and takes about a minute: open ${SITE_URL}, tap Search, enter this number and the code we text you. Then message me again.`
      );
      return;
    }
  } catch (err) {
    console.error("WhatsApp registration check failed:", err.message);
    await sendText(from, "Something went wrong on our side. Please try again in a minute.").catch(() => {});
    return;
  }

  try {
    // --- Extract the question (text, or image ± caption) ---
    let queryText = "";
    let attachment = null;
    if (msg.type === "text") queryText = msg.text?.body || "";
    else if (msg.type === "image") {
      queryText = msg.image?.caption || "";
      try {
        attachment = await downloadMedia(msg.image.id);
      } catch (e) {
        await sendText(from, "Couldn't read that image — try a smaller photo, or just type your question.");
        return;
      }
    } else {
      await sendText(from, "Send me a shopping question as text (or a product photo) — e.g. *ubtan face wash under ₹300 for oily skin* — and I'll research an honest pick for you.");
      return;
    }

    // --- Content policy, same gates as the web ---
    const contentCheck = checkQuery(queryText);
    if (contentCheck.blocked) {
      await sendText(from, contentCheck.reason);
      return;
    }

    // --- Quota, same daily allowance as web guests ---
    const used = await getUsageToday(identity);
    if (used >= WA_DAILY_LIMIT) {
      await sendText(from, `That's your ${WA_DAILY_LIMIT} picks for today — the counter resets at midnight UTC. Your questions are welcome again tomorrow, or research without limits at ${SITE_URL}.`);
      return;
    }

    // --- Vision (with the image content gate) ---
    let vision = null;
    if (attachment) {
      vision = await identifyProductFromImage(attachment);
      if (vision?.restricted) {
        await sendText(from, "We can't process this image. Send a clear photo of a product you'd like researched.");
        return;
      }
      const derived = `${vision?.productType || ""} ${vision?.description || ""}`.trim();
      if (derived) {
        const imageCheck = checkQuery(derived);
        if (imageCheck.blocked) { await sendText(from, imageCheck.reason); return; }
      }
    }

    const matchText = [queryText, vision?.productType, vision?.description].filter(Boolean).join(" ");
    if (!matchText.trim()) {
      await sendText(from, "Tell me what you're shopping for — product, what matters to you, and a budget works best.");
      return;
    }

    // --- Retrieval → shortlist, identical machinery ---
    const terms = extractQueryTerms(matchText);
    const candidates = terms.length ? await findCandidateListings(terms, "IN") : [];
    // Browse-style categories (clothes, shoes, bags...) get a few extra
    // options, same as the website; spec-driven ones keep one sharp pick.
    // Also switches on the colour / men-women / brand-cap shortlist rules.
    const intent = await extractIntent(matchText);
    const browse = intent?.choiceMode === "browse";
    const topMatches = findTopMatchingListings(matchText, candidates, "IN", 8, intent?.productType, {
      colourMatching: browse,
      audienceMatching: browse,
      maxPerBrand: browse ? 2 : 0,
    });
    const maxExtras = maxExtrasForMode(intent?.choiceMode);
    const browseMode = maxExtras > 0 && topMatches.length > 1;
    const candidatesById = new Map(candidates.map((l) => [l.id, l]));

    if (queryText.trim()) {
      recordSearchQuery({
        queryText,
        matched: topMatches.length > 0,
        listingId: topMatches[0]?.listing.id || null,
        network: null,
        country: "IN",
        productType: intent?.productType,
      }).catch(() => {});
    }

    // --- The model call ---
    const userContent = `${queryText || `The person sent a photo of: ${vision?.description || "a product"}`}${
      topMatches.length
        ? `\n\nThe following partner products exist in our inventory and MIGHT be relevant:\n${topMatches
            .map((m, i) => `${i + 1}. [id ${m.listing.id}] ${m.listing.product} by ${m.listing.brand}, ${m.listing.price}${m.listing.rating ? `, rated ${m.listing.rating}/5 by ${m.listing.ratingCount || "some"} shoppers` : ""}`)
            .join("\n")}\n${
            browseMode
              ? `Judge each exactly as you would if no money were involved. Show a few real options, not a single verdict. First choose your main pick as sponsoredChoiceId. Then list up to ${maxExtras} OTHER offered products in alsoConsiderIds, aiming for at least 2 when that many genuinely qualify — each must clear the SAME bar as your pick (every stated attribute, within budget, genuinely worth buying) and together they must give real variety (brand, feature set or price point), never near-duplicates. Never pad with a product that fails a requirement; return [] if none qualify. Choose on fit and variety alone. Do not mention the extra options in your text — they are listed separately.`
              : `Judge each exactly as you would if no money were involved. Choose the ONE that genuinely answers the question, or none. Return alsoConsiderIds as [].`
          }`
        : ""
    }`;

    const apiResp = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": process.env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        max_tokens: 900,
        temperature: 0.2,   // same reproducibility rule as the web channel
        system: WA_SYSTEM_PROMPT,
        messages: [{ role: "user", content: userContent }],
      }),
    });
    if (!apiResp.ok) throw new Error(`Anthropic API ${apiResp.status}`);
    const completion = await apiResp.json();

    let raw = (completion.content?.[0]?.text || "").trim();
    if (raw.startsWith("```")) raw = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // Same inch-mark repair as the web route — screen sizes break JSON.
      parsed = JSON.parse(raw.replace(/(\d)\s*"(?=\s*[^,}\]:\s]|\s+[a-zA-Z+&(₹])/g, "$1-inch"));
    }

    // --- Sponsored choice: only offered ids accepted, same guard ---
    const offeredIds = new Set(topMatches.map((m) => m.listing.id));
    let chosenId = Number(parsed.sponsoredChoiceId);
    if (!offeredIds.has(chosenId)) chosenId = null;
    const chosenFull = chosenId ? candidates.find((l) => l.id === chosenId) || null : null;
    const client = buildClientListingPayload(chosenFull);

    // Live price for the pick from the merchant's own page where possible
    // (lib/priceProbe.js), capped at 2.5s; extras are refreshed in the
    // background. Best-effort — the feed price is the fallback.
    let chosenPrice = chosenFull?.price;
    if (chosenFull && isProbeSupported(chosenFull.networkLink)) {
      const r = await Promise.race([
        refreshPickPrice(chosenFull.id, { maxAgeHours: 6 }),
        new Promise((resolve) => setTimeout(() => resolve(null), 2500)),
      ]);
      if (r?.price && r.changed) chosenPrice = `₹${r.price.toLocaleString("en-IN")}`;
    }

    // Browse-category extras, validated exactly as on the web (offered ids
    // only, no repeats, no duplicate titles, hard cap).
    const extras = browseMode && chosenFull
      ? pickMoreChoices({
          lead: chosenFull,
          rawIds: parsed.alsoConsiderIds,
          offeredIds,
          candidatesById,
          max: maxExtras,
        })
      : [];
    const bgPrices = extras.filter((l) => isProbeSupported(l.networkLink)).map((l) => refreshPickPrice(l.id));
    if (bgPrices.length) waitUntil(Promise.allSettled(bgPrices));

    // The query parameter the /out/ route reads for context is `ctx` (the
    // old `c=whatsapp` here was silently ignored).
    const outLink = (l, ctx) => `${SITE_URL}/out/${l.id}?i=${encodeURIComponent(identity)}&ctx=${ctx}`;

    let sponsored = null;
    if (chosenFull && client) {
      // The /out/ redirect carries identity + context, so this click lands
      // in network_clicks like any web click — conversions and points
      // attribution work without a single change.
      sponsored = { product: chosenFull.product, price: chosenPrice, network: chosenFull.network, link: outLink(chosenFull, "whatsapp") };
    }
    const moreOptions = extras.map((l) => ({
      product: l.product,
      price: l.price,
      network: l.network,
      link: outLink(l, "whatsapp_more"),
    }));

    await getAndIncrementUsage(identity);

    await sendText(from, formatAnswer({
      headline: parsed.headline,
      body: parsed.body,
      goodFor: parsed.goodFor,
      skipIf: parsed.skipIf,
      sponsored,
      moreOptions,
      alternatives: parsed.alternatives,
    }));
  } catch (err) {
    console.error("WhatsApp handling failed:", err);
    try {
      await sendText(from, "Something went wrong researching that — give it another try in a minute.");
    } catch {}
  }
}
