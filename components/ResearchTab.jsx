"use client";

import { useState, useCallback, useRef, useEffect } from "react";
import { trackEvent, logStep, trackMetaSearch } from "@/lib/track";
import { LOYALTY } from "@/lib/constants";
import { DealHint } from "./DealBanner";
import { t } from "@/lib/i18n";
import TrendingStrip from "./TrendingStrip";
import { useUser } from "@clerk/nextjs";
import { PhoneAuthModal, otpInProgress } from "./PhoneSignInButton";
import ConsentModal from "./ConsentModal";
import QuickCommerceRow from "./QuickCommerceRow";
import AddToListButton from "./AddToListButton";

// Physics-themed processing stages — cosmetic labels over the same four
// real steps the backend actually performs (retrieval, matching, model
// judgment, write-up). Kept as parallel arrays: LABEL is the small
// monospace kicker, STEPS is the human-readable line underneath it.
const STAGE_LABELS = ["BOSONIC", "FERMIONIC", "ANYONIC", "COSMIC"];
const STEPS = ["query synthesis", "checking current options", "weighing trade-offs", "writing the honest verdict"];
// Two-line manifesto the hero rotates through when idle — mirrors the
// searchllm.ai pattern of stating the trust architecture as a claim, not a
// promise, with the load-bearing words picked out in colour.
const MANIFESTO = [
  { plain: ["Picks that "], colored: ["can't", "be", "bought"], trail: "." , body: "The model that writes your pick never sees what we'd earn on it — only product, brand and price. Commission data is attached only after it's already chosen — the order the code runs in, not a promise we're asking you to trust." },
  { plain: ["Picks that "], colored: ["are", "honest"], trail: ".", body: "Price is never the deciding factor unless you raise it. We say plainly when the cheap option is fine, and when it will actually fail at what you asked for." },
];
const GRADIENT_COLORS = ["#8B5CF6", "#EC4899", "#F59E0B", "#7C9A3D", "#0F6E56"];



// Reads an image file and downscales it before upload. Phone photos are
// routinely 4–8MB, and base64 inflates that by a third — enough to make
// requests slow or fail outright. 1024px on the long edge is plenty for
// identifying a product, and keeps the payload to a few hundred KB.
async function prepareImage(file) {
  const MAX_EDGE = 1024;
  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error("Could not read that file"));
    reader.readAsDataURL(file);
  });

  const img = await new Promise((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error("Could not open that image"));
    el.src = dataUrl;
  });

  const scale = Math.min(1, MAX_EDGE / Math.max(img.width, img.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(img.width * scale);
  canvas.height = Math.round(img.height * scale);
  canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);

  // Normalise to JPEG so we send one predictable media type.
  const out = canvas.toDataURL("image/jpeg", 0.82);
  return { data: out.split(",")[1], mediaType: "image/jpeg" };
}

// Extracts the verdict text (headline etc.) from the raw JSON accumulated
// so far. Called ONCE, at the moment runResearch's "pick" event arrives
// (2026-08-19: an earlier version called this on every "delta" for a live
// typing effect — reverted, it read as jumpy "sections popping in abruptly"
// rather than smooth streaming; see runResearch below for the current,
// single-reveal approach that keeps the actual speed win without it).
//
// Two tiers, tried in order for each field:
//   1. A CLOSED match — a real closing quote has streamed in — is the
//      authoritative, correctly-unescaped value (via JSON.parse on the
//      matched string literal). This is the expected path: by the time
//      "pick" fires, these fields (1-5 in the schema) are always already
//      closed, since they precede "alternatives" (field 8).
//   2. An OPEN match — a defensive fallback for the (should-not-happen)
//      case where a field is somehow still mid-value at that point —
//      returns a best-effort, hand-unescaped partial value rather than
//      nothing.
// Order-independent (searches each key separately), so it doesn't assume
// anything about the model's field ordering, only that SYSTEM_PROMPT's
// schema puts these prose fields early enough to matter.
function extractStreamingField(rawText, key) {
  const closed = rawText.match(new RegExp(`"${key}"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*")`));
  if (closed) {
    try { return JSON.parse(closed[1]); } catch { /* fall through to open-match below */ }
  }
  const open = rawText.match(new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)$`));
  if (open) {
    // Best-effort unescape of the most common JSON escapes. A trailing lone
    // backslash means we're mid-escape-sequence — drop it for this render,
    // it resolves itself once the next chunk completes the escape.
    return open[1]
      .replace(/\\n/g, "\n")
      .replace(/\\t/g, "\t")
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\")
      .replace(/\\$/, "");
  }
  return undefined;
}
function extractStreamingFields(rawText) {
  const out = {};
  for (const key of ["headline", "reasoning", "whoItsFor", "whoShouldSkip", "confidence"]) {
    const v = extractStreamingField(rawText, key);
    if (v !== undefined) out[key] = v;
  }
  return out;
}

export default function ResearchTab({ maxSearches, searchCount, onSearchComplete, onSavePick, isAdmin, savedQueries = [], saveNotice, locale = "en" }) {
  const tr = t(locale);
  const [query, setQuery] = useState("");
  // Searching needs an account and a recorded DPDP consent (2026-12-18). The
  // server enforces it; these only decide which form to show.
  const { isLoaded: authLoaded, isSignedIn } = useUser();
  const [consentOk, setConsentOk] = useState(null); // null = not checked yet
  const [needsNumber, setNeedsNumber] = useState(false); // signed in, but no verified mobile on file
  const [authOpen, setAuthOpen] = useState(false);
  const [consentOpen, setConsentOpen] = useState(false);
  useEffect(() => {
    if (!authLoaded) return;
    if (!isSignedIn) { setConsentOk(null); return; }
    let stale = false;
    fetch("/api/consent")
      .then((r) => r.json())
      .then((j) => { if (!stale) { setConsentOk(j?.consented === true); setNeedsNumber(j?.hasNumber === false); } })
      .catch(() => { if (!stale) setConsentOk(false); });
    return () => { stale = true; };
  }, [authLoaded, isSignedIn]);
  // A code was sent and the page reloaded before they entered it: reopen the form
  // at the code step instead of making them start over.
  useEffect(() => {
    if (authLoaded && !isSignedIn && otpInProgress()) setAuthOpen(true);
  }, [authLoaded, isSignedIn]);
  // A visitor who is not signed in is shown the register window as the page
  // opens (2026-12-28): once per browser session, and Cancel leaves them free to
  // look around. It opens again when they press Search.
  useEffect(() => {
    if (!authLoaded || isSignedIn) return;
    try {
      if (sessionStorage.getItem("sllm_register_shown")) return;
      sessionStorage.setItem("sllm_register_shown", "1");
    } catch { /* storage unavailable: show it */ }
    setAuthOpen(true);
  }, [authLoaded, isSignedIn]);
  const [payingFee, setPayingFee] = useState(false);
  // Same one-off platform-fee checkout every other "pay" button in the app
  // uses (RewardsTab, the homepage banner) — kept local here rather than
  // threaded through as a prop, since this is the moment the shopper is
  // most likely to act on it: right after seeing "you've reached the
  // ceiling" on the pick they just ran.
  async function handlePayPlatformFee() {
    setPayingFee(true);
    try {
      const resp = await fetch("/api/checkout", { method: "POST" });
      const json = await resp.json();
      if (json.url) { window.location.href = json.url; return; }
    } catch (e) {
      console.error("Checkout failed", e);
    } finally {
      setPayingFee(false);
    }
  }
  // Rotating placeholder examples. Each models the ideal query shape —
  // product + attribute + budget — so users learn what a good question
  // looks like by osmosis instead of a form. Rotation pauses the moment
  // they start typing (placeholder disappears anyway once query is set).
  const PLACEHOLDER_EXAMPLES = [
    "ubtan face wash under ₹300 for oily skin",
    "55-inch smart TV around ₹1L for a bright living room",
    "gamepad for PC games under ₹1,500",
    "whey protein under ₹2,000 for beginners",
    "maroon ethnic dress under ₹800 for a festive occasion",
    "mixer grinder around ₹3,000 for a small kitchen",
  ];
  // Chips are separate from the rotating placeholders: they must fit one
  // line on a 360px screen, so they're deliberately shorter while still
  // modelling the product + constraint + budget shape.
  const CHIP_EXAMPLES = [
    "face wash for oily skin under ₹300",
    "55-inch TV around ₹1L",
    "gamepad under ₹1,500",
  ];
  const [placeholderIdx, setPlaceholderIdx] = useState(0);
  // Rotates the two-line manifesto in the hero every 5s while idle — mirrors
  // the progress-dot pair on searchllm.ai. Paused once a search starts.
  const [manifestoIdx, setManifestoIdx] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setManifestoIdx((i) => (i + 1) % MANIFESTO.length), 5000);
    return () => clearInterval(t);
  }, []);
  useEffect(() => {
    if (query) return; // don't churn the interval while they type
    const t = setInterval(() => setPlaceholderIdx((i) => (i + 1) % PLACEHOLDER_EXAMPLES.length), 3500);
    return () => clearInterval(t);
  }, [query, PLACEHOLDER_EXAMPLES.length]);
  const [processing, setProcessing] = useState(false);
  const [step, setStep] = useState(-1);
  const [result, setResult] = useState(null);
  // Session-only "search block" memory (2026-09): every completed pick from
  // earlier in this visit, so a shopper assembling a real purchase (laptop,
  // then a bag, then a mouse) can see the whole chain. Deliberately
  // client-only, in-memory (not even localStorage) — never sent to the
  // server, gone on reload or a "go home" remount. See archiveAndClearResult
  // below for how entries get added.
  const [searchBlock, setSearchBlock] = useState([]);
  const [errorMsg, setErrorMsg] = useState(null);
  // Set when a failure is worth retrying as-is (timeout, interrupted
  // stream); drives the "Try again" button beside the error message.
  const [retryInfo, setRetryInfo] = useState(null);
  const runRef = useRef(null);
  // Pre-research clarifying loop (bosonic layer) — one question at a time
  // from /api/clarify, looping until it says done. clarifyQuery holds the
  // query the loop is currently attached to, separately from `query` (the
  // live textarea value), so editing the box while the loop is open can't
  // desync which question belongs to which search. clarifyHistory
  // accumulates answered {question, answer} pairs across rounds; the
  // shopper's answer to clarifyCurrent lives in clarifyAnswerDraft — set
  // immediately on a chip tap too (so the chip visibly confirms blue) even
  // though the actual submission is deliberately delayed a beat, see
  // clarifySubmittingRef below.
  const [clarifyQuery, setClarifyQuery] = useState("");
  const [clarifyHistory, setClarifyHistory] = useState([]);
  const [clarifyCurrent, setClarifyCurrent] = useState(null); // {question, chips} | null
  const [clarifyAnswerDraft, setClarifyAnswerDraft] = useState("");
  // Guards the brief window between a chip tap and its delayed submission
  // (see the chip's onClick below) against a second tap firing a duplicate
  // submit before clarifyBusy has actually been set — a ref rather than
  // state because it must be read/written synchronously at click time, not
  // through a setState that might not have landed yet.
  const clarifySubmittingRef = useRef(false);
  const [clarifyBusy, setClarifyBusy] = useState(false);
  const [gate, setGate] = useState(null);           // blocking search gate (IP-level fair use only)
  useEffect(() => {
    // A blocked affiliate click lands back here with ?gate=click — show the
    // same gate card in its click variant.
    if (typeof window !== "undefined" && new URLSearchParams(window.location.search).get("gate") === "click") {
      setGate({ gate: "click" });
      window.history.replaceState({}, "", window.location.pathname);
    }
  }, []);
  const [geoOverride, setGeoOverride] = useState("");
  const fileRef = useRef();
  const [attachment, setAttachment] = useState(null);
  // The actual research call — unchanged except it now also sends whatever
  // clarifying-question answers the shopper gave (or [] if they skipped, or
  // clarification never triggered). Called either straight from handleSearch
  // (no questions / image search / clarify check failed) or once the
  // clarify loop below finishes (engine says done, or the shopper hits
  // "Skip — just search" mid-loop).
  // Session-only search-block memory: archives the currently-shown result
  // into searchBlock before clearing it for a new search — UNLESS the new
  // query is a refinement of the same one (a "Sharpen this pick" chip
  // builds its query as `${prev.query} ${chip}`, so it's literally a
  // prefix match — same topic being refined, not a new entry). Passing an
  // empty string always archives unconditionally (used by the explicit
  // "New question" button, which has no next-query text to compare against
  // yet, but is itself an unambiguous "I'm done with this" signal).
  // Functional setResult update reads the previous value safely without
  // needing `result` in any calling useCallback's dependency array.
  const MAX_BLOCK_ENTRIES = 10;
  const archiveAndClearResult = useCallback((newQuery) => {
    setResult((prev) => {
      if (prev?.headline) {
        const isRefinement = newQuery && prev.query && newQuery.startsWith(`${prev.query} `);
        if (!isRefinement) {
          setSearchBlock((block) => [...block, prev].slice(-MAX_BLOCK_ENTRIES));
        }
      }
      return null;
    });
  }, []);

  const runResearch = useCallback(
    async (q, clarifications = [], retryOpts = {}) => {
      // retryOpts.attempt: 0 for a shopper-initiated search, 1 for the one
      // automatic retry after a stall. retryOpts.ticket: the previous
      // attempt's free-retry ticket (see lib/retryTicket.js) so a retry of
      // an answer that never arrived doesn't cost a second pick.
      const attempt = retryOpts.attempt || 0;
      const searchQ = (q || query).trim();
      if (!searchQ) return;
      if (maxSearches !== -1 && searchCount >= maxSearches) return;

      // Fold clarification answers into what's actually shown as "the
      // query" — the search bar and the "For: ..." label should reflect
      // everything that shaped the answer, not just the bare text the
      // shopper first typed, especially since the clarify loop can add
      // several rounds of real detail. The request to the backend below
      // is unchanged (original query + clarifications sent separately) —
      // this is purely what's displayed and left editable.
      const enrichedQuery = clarifications.length
        ? [searchQ, ...clarifications.map((c) => c.answer)].join(", ")
        : searchQ;
      setQuery(enrichedQuery);

      setClarifyCurrent(null);
      setClarifyHistory([]);
      setClarifyAnswerDraft("");
      setProcessing(true);
      archiveAndClearResult(enrichedQuery);
      setErrorMsg(null);
      setRetryInfo(null);
      setStep(0);

      const stepTimer = setInterval(() => {
        setStep((s) => (s < STEPS.length - 1 ? s + 1 : s));
      }, 700);

      // Client-side timeout. A normal answer streams its first bytes within
      // ~10s and finishes in ~40s, but a stalled upstream used to leave the
      // shopper watching the spinner until the platform cut the connection
      // (observed: 90s+ of nothing). Two clocks: no bytes at all for
      // IDLE_MS, or the whole search past TOTAL_MS, aborts the request and
      // shows a plain retry message. The server runs its own, shorter
      // watchdog (app/api/research/route.js) that normally fires first and
      // sends a clean error; this is the backstop for when even that
      // can't reach the browser.
      //
      // Two idle limits: HEADER_IDLE_MS while waiting for the response to
      // start (the server does retrieval and a model call first), then the
      // much tighter STREAM_IDLE_MS once text is flowing — a healthy stream
      // never goes quiet for more than a couple of seconds, while the
      // delivery freezes seen live last 60s+ (also on mobile data). Cutting
      // at 25s and retrying once turns a ~90s freeze into ~60s total.
      const HEADER_IDLE_MS = 50000;
      const STREAM_IDLE_MS = 25000;
      const TOTAL_MS = 150000;
      const ctrl = new AbortController();
      let timedOut = false;
      const trip = () => { timedOut = true; ctrl.abort(); };
      let idleTimer = setTimeout(trip, HEADER_IDLE_MS);
      const totalTimer = setTimeout(trip, TOTAL_MS);
      const touch = () => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(trip, STREAM_IDLE_MS);
      };
      let retryable = false;
      let serverTicket = null;   // free-retry ticket from this attempt's stream
      let pickShown = false;     // the pick card was already revealed
      let serverErrored = false; // the server reported the failure itself (and refunded the pick)

      try {
        const resp = await fetch("/api/research", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            query: searchQ,
            attachment,
            geoOverride: geoOverride || undefined,
            locale,
            clarifications,
            retryTicket: retryOpts.ticket || undefined,
          }),
          signal: ctrl.signal,
        });
        touch();

        if (resp.status === 401 || resp.status === 403) {
          const g = await resp.json().catch(() => null);
          if (g?.requireSignIn || g?.requireConsent) {
            // Asked for an account or a consent the server does not have: show the
            // right form and keep the search to run once it is done.
            clearTimeout(idleTimer);
            clearTimeout(totalTimer);
            clearInterval(stepTimer);
            try { sessionStorage.setItem("sllm_pending_search", JSON.stringify({ q: searchQ, t: Date.now() })); } catch { /* storage unavailable */ }
            setStep(-1);
            setProcessing(false);
            if (g.requireSignIn) setAuthOpen(true); else { setConsentOk(false); setConsentOpen(true); }
            return;
          }
          if (g?.gate === "search") {
            setGate(g);
            clearTimeout(idleTimer);
            clearTimeout(totalTimer);
            return;
          }
        }
        if (resp.status === 429) {
          setErrorMsg(
            "That's your 8 picks for today. The count resets at midnight UTC — come back tomorrow and we'll pick up where you left off. Your saved picks stay available in the meantime."
          );
          clearTimeout(idleTimer);
          clearTimeout(totalTimer);
          clearInterval(stepTimer);
          setStep(-1);
          setProcessing(false);
          return;
        }
        if (!resp.ok) {
          // Pull the server's real reason so a failure is diagnosable
          // instead of always reading "try rephrasing the question".
          let detail = "";
          try {
            const errBody = await resp.json();
            detail = errBody.detail || errBody.error || "";
          } catch { /* non-JSON error page */ }
          throw new Error(detail || `Request failed (${resp.status})`);
        }

        // --- Streamed response: NDJSON lines from app/api/research/route.js.
        // Deliberately NOT rendered progressively (tried that; character-by-
        // character reveal read as jumpy "sections popping in"). Instead the
        // stage-grid keeps showing while "delta" lines silently accumulate,
        // and the FIRST thing actually shown is the "pick" event — the
        // product card + alternatives, which the server sends the moment
        // those specific fields finish, without waiting for candidateFitment
        // and the other admin-only fields that follow them in the same
        // response. That's the real speed win: not the typing effect, but
        // not making the shopper wait through the whole response either. At
        // that same moment the verdict text (headline etc., which the
        // schema always finishes before alternatives) is extracted from
        // what's accumulated so far and shown alongside it, as one clean,
        // complete reveal. "final" — the same fully-validated payload this
        // route has always returned — replaces it moments later.
        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let buf = "";
        let rawText = "";
        let finalData = null;
        let streamError = null;

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          touch();
          buf += decoder.decode(value, { stream: true });
          const lines = buf.split("\n");
          buf = lines.pop(); // last (possibly partial) line stays buffered

          for (const line of lines) {
            if (!line.trim()) continue;
            let evt;
            try { evt = JSON.parse(line); } catch { continue; }

            if (evt.type === "ticket") {
              serverTicket = evt.ticket || null;
            } else if (evt.type === "delta") {
              rawText += evt.text; // accumulate only — no per-delta render
            } else if (evt.type === "pick") {
              pickShown = true;
              clearInterval(stepTimer);
              setStep(-1);
              setProcessing(false);
              const fields = extractStreamingFields(rawText);
              setResult({
                query: enrichedQuery,
                id: "streaming",
                ...fields,
                matchedListing: evt.matchedListing,
                // Browse-category extras (clothes, shoes...) — [] for
                // everything else. See lib/moreChoices.js.
                moreChoices: evt.moreChoices || [],
                quickCommerce: evt.quickCommerce || null,
                alternatives: evt.alternatives || [],
                // The non-affiliate shop-search links — same field the
                // "final" event carries, just also sent this early now: on
                // a no-match answer they're the ONLY actionable product
                // links, and used to only arrive with "final", several
                // seconds after everything else was already visible.
                shopLinks: evt.shopLinks,
                amazonPick: evt.amazonPick || null,
              });
            } else if (evt.type === "final") {
              finalData = evt;
            } else if (evt.type === "error") {
              streamError = evt;
            }
          }
        }

        if (streamError) {
          retryable = Boolean(streamError.retryable);
          serverErrored = true;
          throw new Error(streamError.detail || streamError.error || "Research engine error");
        }
        if (!finalData) {
          retryable = true;
          throw new Error("Connection closed before the answer finished.");
        }
        setRetryInfo(null);
        const { type: _finalType, ...data } = finalData;
        setResult({ query: enrichedQuery, ...data, alternatives: data.alternatives || [], id: Date.now() });
        logStep("search_answered");
        try { localStorage.setItem("sllm_searched", "1"); } catch { /* storage unavailable */ }
        onSearchComplete?.();
        trackEvent("search_completed", {
          matched_inventory: Boolean(data.matchedListing),
          sponsored_shown: Boolean(data.matchedListing),
          // How many extra options a browse-style answer showed (0 for
          // spec-driven categories) — pairs with affiliate_click's
          // `position` to tell whether extras earn their screen space.
          more_choices_shown: data.moreChoices?.length || 0,
        });
      } catch (e) {
        console.error(e);
        // A stall (our own idle/total clock fired) or a server-flagged
        // retryable failure, before anything was shown: retry once,
        // automatically. After a stall the answer may have been generated
        // and never arrived, so the retry carries this attempt's ticket and
        // costs no second pick; after a server error the pick was already
        // refunded server-side, so there is nothing to carry.
        if (attempt === 0 && !pickShown && (timedOut || retryable)) {
          clearTimeout(idleTimer);
          clearTimeout(totalTimer);
          clearInterval(stepTimer);
          return runRef.current(searchQ, clarifications, { attempt: 1, ticket: serverErrored ? null : serverTicket });
        }

        if (timedOut && pickShown) {
          // The pick card is already on screen; only the tail of the answer
          // is missing. Keep what the shopper can already use rather than
          // blanking it, and offer a free retry for the full write-up.
          setErrorMsg("Part of the answer didn't finish loading, so some detail is missing. Try again for the full explanation.");
          setRetryInfo({ q: searchQ, clarifications, ticket: serverTicket });
        } else if (timedOut) {
          setResult(null);
          setErrorMsg(
            "This is taking longer than usual, so we stopped it. Nothing is wrong with your question" +
              (serverTicket ? ", and trying again won't use up another pick" : "") +
              ". Please try again."
          );
          setRetryInfo({ q: searchQ, clarifications, ticket: serverTicket });
        } else {
          // If streaming had already started revealing a partial pick before
          // this failure, clear it — matching the pre-streaming behaviour of
          // never showing a result alongside an error banner. A half-written
          // answer next to "couldn't complete the research" reads as broken,
          // not as progress.
          setResult(null);
          setErrorMsg(
            e.message && e.message !== "Request failed"
              ? `Couldn't complete the research: ${e.message}`
              : tr("researchFailed")
          );
          setRetryInfo(retryable ? { q: searchQ, clarifications, ticket: serverErrored ? null : serverTicket } : null);
        }
      }

      clearTimeout(idleTimer);
      clearTimeout(totalTimer);
      clearInterval(stepTimer);
      setStep(-1);
      setProcessing(false);
    },
    [query, attachment, searchCount, maxSearches, onSearchComplete, archiveAndClearResult]
  );
  // Lets runResearch call itself for its one automatic retry.
  runRef.current = runResearch;

  // Fetches one round of the clarify loop and either shows the next
  // question or runs research. Shared by handleSearch (round 1, empty
  // history) and submitClarifyAnswer (subsequent rounds). Never blocks a
  // search: any failure here falls straight through to runResearch with
  // whatever's been gathered so far — same "must never prevent an answer"
  // principle the live-search arms already follow.
  const fetchClarifyStep = useCallback(
    async (searchQ, history) => {
      try {
        const resp = await fetch("/api/clarify", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          // geoOverride (admin-only "view as" selector) so a budget question
          // shows the right currency symbol while testing another market —
          // same value already sent to /api/research below.
          body: JSON.stringify({ query: searchQ, history, locale, geoOverride: geoOverride || undefined }),
        });
        if (resp.ok) {
          const data = await resp.json();
          if (data?.done === false && data.question) {
            setClarifyCurrent({ question: data.question, chips: data.chips || [] });
            setClarifyAnswerDraft("");
            setProcessing(false);
            setClarifyBusy(false);
            setStep(-1);
            return;
          }
        }
      } catch (e) {
        console.error("Clarify step failed, searching with what's known:", e);
      }
      runResearch(searchQ, history);
    },
    [locale, geoOverride, runResearch]
  );

  // Button/Enter entry point. Checks whether the engine has a clarifying
  // question worth asking before committing to the full (quota-consuming)
  // research call — see app/api/clarify/route.js, which sits outside the
  // quota gate for exactly this reason.
  const handleSearch = useCallback(
    async (q, { direct = false } = {}) => {
      const searchQ = (q || query).trim();
      if (!searchQ) return;
      if (maxSearches !== -1 && searchCount >= maxSearches) return;
      logStep("search_submitted");
      if (!authLoaded) return;
      // Account and consent first. The search is kept and runs by itself as
      // soon as they are done (see the effect below).
      let consented = consentOk;
      let numberMissing = needsNumber;
      if (isSignedIn && consented === null) {
        try {
          const j = await (await fetch("/api/consent")).json();
          consented = j?.consented === true;
          numberMissing = j?.hasNumber === false;
        } catch { consented = false; }
        setConsentOk(consented);
        setNeedsNumber(numberMissing);
      }
      if (!isSignedIn || !consented) {
        try { sessionStorage.setItem("sllm_pending_search", JSON.stringify({ q: searchQ, t: Date.now() })); } catch { /* storage unavailable */ }
        // No account, or an account without a registered mobile: the sign-up form.
        // Otherwise they only still owe the consent.
        if (!isSignedIn || numberMissing) { logStep("signup_prompted"); setAuthOpen(true); } else setConsentOpen(true);
        return;
      }
      trackMetaSearch();

      // Image searches skip clarification entirely: phrasing a good question
      // would need vision identification run a second time (a full model
      // call, see lib/visionSearch.js), which isn't worth it for what's
      // already a fairly specific search.
      // Also straight to the answer: a tapped example (direct), and a
      // visitor's first search, so nothing stands between them and a result.
      let firstSearch = false;
      try { firstSearch = !localStorage.getItem("sllm_searched"); } catch { /* storage unavailable */ }
      if (attachment?.data || direct || firstSearch) {
        runResearch(searchQ, []);
        return;
      }

      setProcessing(true);
      archiveAndClearResult(searchQ);
      setErrorMsg(null);
      setStep(0);
      setClarifyQuery(searchQ);
      setClarifyHistory([]);
      setClarifyCurrent(null);
      await fetchClarifyStep(searchQ, []);
    },
    [query, attachment, searchCount, maxSearches, fetchClarifyStep, runResearch, archiveAndClearResult, authLoaded, isSignedIn, consentOk, needsNumber]
  );

  // Runs the search a visitor asked for before they were asked to register.
  useEffect(() => {
    if (!authLoaded || !isSignedIn || consentOk !== true) return;
    let pending = null;
    try {
      pending = JSON.parse(sessionStorage.getItem("sllm_pending_search") || "null");
      sessionStorage.removeItem("sllm_pending_search");
    } catch { /* storage unavailable */ }
    if (pending?.q && Date.now() - (pending.t || 0) < 15 * 60 * 1000) {
      setQuery(pending.q);
      handleSearch(pending.q, { direct: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authLoaded, isSignedIn, consentOk]);

  // Commits an answer to the current question and immediately asks the
  // engine for the next round — no separate "Continue" step. Takes the
  // answer as an explicit argument rather than reading clarifyAnswerDraft
  // from state, so a chip tap can commit its own value in the same click
  // without a stale-closure race (setState from the same handler that
  // reads it back a line later isn't guaranteed to have landed yet).
  //
  // Deliberately does NOT clear clarifyCurrent here (that was the bug behind
  // the card flashing back to the homepage hero between rounds: with
  // clarifyCurrent briefly null and processing still false, showIdle went
  // true for one render). The card stays mounted, just visually busy, until
  // fetchClarifyStep replaces it with the next question or hands off to
  // runResearch — so there's no gap where nothing is showing.
  const submitClarifyAnswer = useCallback((answerText) => {
    if (!clarifyCurrent || clarifyBusy) return;
    const answer = (answerText || "").trim();
    if (!answer) return; // nothing typed/tapped — Skip is the way past an unanswered question
    const newHistory = [...clarifyHistory, { question: clarifyCurrent.question, answer }];
    setClarifyHistory(newHistory);
    setClarifyAnswerDraft("");
    setClarifyBusy(true);
    fetchClarifyStep(clarifyQuery, newHistory);
  }, [clarifyCurrent, clarifyBusy, clarifyHistory, clarifyQuery, fetchClarifyStep]);

  // Always available, every round: stop asking, run research with whatever
  // was already answered (an unanswered current question is simply
  // dropped, never sent as an empty answer).
  const handleClarifySkip = useCallback(() => {
    runResearch(clarifyQuery, clarifyHistory);
  }, [clarifyQuery, clarifyHistory, runResearch]);

  const quotaReached = maxSearches !== -1 && searchCount >= maxSearches;
  // Idle chrome (hero, attach button, example chips, dim stage preview)
  // hides while the Clarify card is up so the card reads as the one thing
  // to act on, not another element competing with the manifesto/hero.
  const showIdle = !result && !processing && !clarifyCurrent;

  return (
    <div>
      {authOpen && (
        <PhoneAuthModal
          title="Register Now to Claim Reward"
          subtitle={`Every search earns ${LOYALTY.POINTS.SEARCH} points toward gift vouchers. A ₹${LOYALTY.PLATFORM_FEE_INR} platform fee applies for each ${LOYALTY.POINTS_BLOCK_SIZE} points.`}
          onClose={() => setAuthOpen(false)}
          onSignedIn={() => setConsentOk(true)}
        />
      )}
      {consentOpen && (
        <ConsentModal
          onClose={() => setConsentOpen(false)}
          onAccepted={() => { setConsentOk(true); setConsentOpen(false); }}
        />
      )}
      {showIdle && (
        // Reserved height (2026-08-20): the two manifesto statements wrap to
        // different numbers of lines, especially on narrow screens (variant
        // 0's longer body vs. variant 1's shorter one measured up to an 82px
        // difference at 375px wide). Without a fixed floor, every 5s
        // rotation reflowed everything below it, including the search bar —
        // exactly the shift a shopper mid-typing would feel as the box
        // jumping under their cursor. The clamp() below was fitted against
        // real measurements at 320/360/375/414/480/780+px (see the rendered
        // heights checked via the Browser tool) so the hero's OUTER height
        // never changes between variants at any of them, decoupling the
        // search bar's position from which statement happens to be showing.
        <div style={{ textAlign: "center", padding: "18px 0 8px", minHeight: "clamp(200px, 400px - 30vw, 320px)", display: "flex", flexDirection: "column", justifyContent: "center", boxSizing: "border-box" }}>
          <h1 style={{ fontSize: "clamp(28px, 5vw, 44px)", fontWeight: 800, letterSpacing: "-0.02em", margin: "0 0 16px", lineHeight: 1.1, color: "#14161A" }}>
            {MANIFESTO[manifestoIdx].plain[0]}
            {MANIFESTO[manifestoIdx].colored.map((w, i) => (
              <span key={w} style={{ color: GRADIENT_COLORS[i % GRADIENT_COLORS.length] }}> {w}</span>
            ))}
            {MANIFESTO[manifestoIdx].trail}
          </h1>
          <p style={{ fontSize: 15, color: "var(--color-text-secondary)", margin: "0 auto", lineHeight: 1.7, maxWidth: 560 }}>
            {MANIFESTO[manifestoIdx].body}
          </p>
          {/* Manifesto progress dots — click to jump, same idea as the pair
              on searchllm.ai, sized for a two-statement rotation. */}
          <div style={{ display: "flex", gap: 6, justifyContent: "center", margin: "14px 0 4px" }}>
            {MANIFESTO.map((m, i) => (
              <button
                key={m.trail + i}
                onClick={() => setManifestoIdx(i)}
                aria-label={`Statement ${i + 1}`}
                style={{ width: 28, height: 3, borderRadius: 2, border: "none", cursor: "pointer", background: i === manifestoIdx ? "#4F46E5" : "var(--color-border-tertiary)", padding: 0 }}
              />
            ))}
          </div>
        </div>
      )}

      {isAdmin && (
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 10, padding: "7px 12px", background: "var(--color-background-tertiary)", borderRadius: 8, fontSize: 12, color: "var(--color-text-secondary)" }}>
          <span style={{ fontWeight: 500 }}>Admin</span>
          <span>· view as</span>
          <select
            value={geoOverride}
            onChange={(e) => setGeoOverride(e.target.value)}
            style={{ fontSize: 12, padding: "3px 6px", borderRadius: 6, border: "0.5px solid var(--color-border-secondary)", background: "var(--color-background-primary)", color: "var(--color-text-primary)" }}
          >
            <option value="">My location (detected)</option>
            <option value="IN">India</option>
            <option value="GB">United Kingdom</option>
            <option value="US">United States</option>
            <option value="AE">UAE</option>
            <option value="AU">Australia</option>
            <option value="CA">Canada</option>
            <option value="DE">Germany</option>
            <option value="SG">Singapore</option>
          </select>
          {geoOverride && (
            <span style={{ color: "#0F6E56" }}>
              simulating {geoOverride} — offers and prices will match that market
            </span>
          )}
        </div>
      )}

      {showIdle && (
        <div style={{ display: "flex", justifyContent: "center", marginBottom: 12 }}>
          <button onClick={() => fileRef.current?.click()} style={{ background: "#fff", border: "0.5px solid var(--color-border-secondary)", borderRadius: 10, padding: "9px 16px", cursor: "pointer", fontSize: 13, color: attachment ? "#0F6E56" : "var(--color-text-secondary)", boxShadow: "0 1px 2px rgba(16,24,40,0.04)" }}>
            {attachment ? (attachment.preparing ? tr("reading") : attachment.name) : tr("attach")}
          </button>
          <input ref={fileRef} type="file" style={{ display: "none" }} onChange={async (e) => {
              const f = e.target.files[0];
              if (!f) return;
              if (!f.type.startsWith("image/")) {
                setAttachment({ name: f.name, type: f.type });
                return;
              }
              setAttachment({ name: f.name, type: f.type, preparing: true });
              try {
                const { data, mediaType } = await prepareImage(f);
                setAttachment({ name: f.name, type: f.type, data, mediaType });
              } catch (err) {
                setErrorMsg(err.message);
                setAttachment(null);
              }
            }} accept=".pdf,.txt,.docx,.csv,.png,.jpg" />
          {attachment && <button onClick={() => setAttachment(null)} style={{ background: "none", border: "none", cursor: "pointer", fontSize: 12, color: "#D85A30", marginLeft: 8 }}>✕</button>}
        </div>
      )}

      {/* The big rounded search bar — the one element that's always visible,
          idle or not, so a shopper can immediately ask a follow-up. */}
      <div className="sllm-search-actions sllm-searchbar" style={{ background: "#fff", borderRadius: 16, border: "0.5px solid var(--color-border-tertiary)", boxShadow: "0 2px 10px rgba(16,24,40,0.06)", padding: "16px 16px 16px 22px", marginBottom: 16, display: "flex", alignItems: "flex-end", gap: 12 }}>
        <textarea
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && e.ctrlKey) handleSearch(); }}
          placeholder={result || processing ? `e.g. ${PLACEHOLDER_EXAMPLES[placeholderIdx]}` : "What are you shopping for?"}
          rows={1}
          style={{ flex: "1 1 160px", minWidth: 0, boxSizing: "border-box", border: "none", background: "transparent", fontSize: 16, resize: "none", outline: "none", color: "var(--color-text-primary)", fontFamily: "var(--font-sans)", lineHeight: 1.6, padding: "8px 0" }}
        />
        {/* Ctrl+Enter only means anything with a physical keyboard — hidden
            on touch/narrow screens via .sllm-ctrl-hint in globals.css rather
            than crowding the search button off a 360px row. */}
        <span className="sllm-ctrl-hint" style={{ fontSize: 10, color: "var(--color-text-tertiary)", whiteSpace: "nowrap", marginBottom: 14 }}>Ctrl+Enter</span>
        <button
          onClick={() => handleSearch()}
          disabled={processing || !query.trim() || quotaReached}
          className="sllm-primary-btn"
          style={{ background: processing || !query.trim() ? "var(--color-background-tertiary)" : "#3F3F46", color: processing || !query.trim() ? "var(--color-text-tertiary)" : "#fff", border: "none", borderRadius: 10, padding: "12px 22px", cursor: "pointer", fontSize: 14, fontWeight: 600, whiteSpace: "nowrap" }}
        >
          {processing ? "Researching…" : "Search"}
        </button>
      </div>
      {authLoaded && !isSignedIn && (
        <div style={{ fontSize: 11, color: "var(--color-text-tertiary)", textAlign: "center", marginTop: -8, marginBottom: 14 }}>
          Free to search. You'll create an account with your mobile number the first time. Every search earns points toward gift vouchers (a one-time platform fee applies for each 250 points) — <a href="/points" target="_blank" style={{ color: "#0F6E56" }}>how points work</a>.
        </div>
      )}
      {/* Search-block summary strip: every completed pick from earlier in
          this visit (searchBlock, populated by archiveAndClearResult).
          Read-only for now, not clickable-to-revisit — see the "goes along
          with this" plan for why that's deliberately out of scope. Shown
          whenever there's history, independent of whether a result is
          currently displayed or a new search is processing. */}
      {searchBlock.length > 0 && (
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginBottom: 14, fontSize: 12, color: "var(--color-text-secondary)" }}>
          <span style={{ color: "var(--color-text-tertiary)" }}>This visit:</span>
          {searchBlock.map((entry, i) => (
            <span key={i} style={{ background: "var(--color-background-secondary)", border: "0.5px solid var(--color-border-tertiary)", borderRadius: 10, padding: "3px 10px" }}>
              {entry.matchedListing?.product || entry.headline}
            </span>
          ))}
        </div>
      )}
      {/* Attach-file placement moves above the bar on mobile too (see
          globals.css) — everything else about that block is unchanged. */}

      {showIdle && (
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", justifyContent: "center", marginBottom: 22 }}>
          {CHIP_EXAMPLES.map((ex) => (
            <button
              key={ex}
              onClick={() => { setQuery(ex); handleSearch(ex, { direct: true }); }}
              className="sllm-example-chip"
              style={{ background: "none", border: "0.5px solid var(--color-border-tertiary)", borderRadius: 14, padding: "5px 11px", fontSize: 12, color: "var(--color-text-tertiary)", cursor: "pointer", maxWidth: "100%", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}
            >
              {ex}
            </button>
          ))}
        </div>
      )}

      {showIdle && <TrendingStrip onPick={(cat) => { setQuery(cat); handleSearch(cat, { direct: true }); }} />}

      {errorMsg && (
        <div style={{ background: "#D85A3011", border: "1px solid #D85A3044", borderRadius: 9, padding: "10px 14px", marginBottom: 14, fontSize: 12, color: "#D85A30" }}>
          {errorMsg}
          {retryInfo && !processing && (
            <button
              onClick={() => runResearch(retryInfo.q, retryInfo.clarifications, { ticket: retryInfo.ticket })}
              style={{ display: "block", marginTop: 8, background: "#D85A30", color: "#fff", border: "none", borderRadius: 7, padding: "6px 14px", fontSize: 12, fontWeight: 600, cursor: "pointer" }}
            >
              Try again
            </button>
          )}
        </div>
      )}

      {/* Four-column physics-themed process trace. Idle: a dim preview of
          the stages a search will run through. Processing: the live one,
          each column's bar filling and label brightening as `step` advances
          — same visual language, so nothing jarring swaps in when a search
          actually starts. */}
      {(processing || (!result && !clarifyCurrent)) && (
        <div className="sllm-stage-grid" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(130px, 1fr))", gap: 18, padding: processing ? "12px 4px 26px" : "0 4px 26px", opacity: processing ? 1 : 0.55 }}>
          {STAGE_LABELS.map((label, i) => {
            const active = processing && step >= i;
            const current = processing && step === i;
            return (
              <div key={label}>
                <div style={{ height: 3, borderRadius: 2, background: "var(--color-border-tertiary)", overflow: "hidden", marginBottom: 8 }}>
                  <div style={{ height: "100%", width: active ? "100%" : "0%", background: "#4F46E5", transition: "width 0.6s ease", opacity: current ? 0.7 : 1 }} />
                </div>
                <div style={{ fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: 10, letterSpacing: "0.08em", color: active ? "#4F46E5" : "var(--color-text-tertiary)" }}>
                  {label}
                </div>
                <div style={{ fontSize: 12, color: active ? "var(--color-text-primary)" : "var(--color-text-tertiary)", marginTop: 2 }}>
                  {STEPS[i]}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Pre-research clarifying loop (bosonic layer) — one question per
          round from /api/clarify, see fetchClarifyStep/submitClarifyAnswer
          above. No separate "Continue" step: tapping a chip commits it and
          immediately advances; typing a custom answer and pressing Enter
          does the same. "Skip — just search" is the always-available way
          past a question without answering it, at any round. */}
      {clarifyCurrent && !processing && (
        <div style={{ border: "0.5px solid #C7D2E0", background: "#F5F7FB", borderRadius: 12, padding: "16px 18px", margin: "14px 0" }}>
          <div style={{ fontSize: 14, fontWeight: 600, color: "#3F3F46", marginBottom: 12 }}>
            {tr("clarifyHeading")}
          </div>
          <div style={{ marginBottom: 12, opacity: clarifyBusy ? 0.5 : 1, transition: "opacity 0.15s ease" }}>
            <div style={{ fontSize: 13, fontWeight: 500, color: "var(--color-text-primary)", marginBottom: 8 }}>
              {clarifyCurrent.question}
            </div>
            {clarifyCurrent.chips?.length > 0 && (
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 8 }}>
                {clarifyCurrent.chips.map((chip) => {
                  const selected = clarifyAnswerDraft === chip;
                  return (
                    <button
                      key={chip}
                      disabled={clarifyBusy}
                      onClick={() => {
                        // Confirm-then-advance: show the tap registered
                        // (chip turns blue) before moving on, rather than
                        // jumping straight to the next question/search with
                        // no visible acknowledgement of what was picked.
                        if (clarifyBusy || clarifySubmittingRef.current) return;
                        clarifySubmittingRef.current = true;
                        setClarifyAnswerDraft(chip);
                        setTimeout(() => {
                          clarifySubmittingRef.current = false;
                          submitClarifyAnswer(chip);
                        }, 220);
                      }}
                      style={{
                        background: selected ? "#4F46E5" : "#fff",
                        color: selected ? "#fff" : "var(--color-text-secondary)",
                        border: `0.5px solid ${selected ? "#4F46E5" : "var(--color-border-secondary)"}`,
                        borderRadius: 14,
                        padding: "6px 13px",
                        fontSize: 12,
                        cursor: clarifyBusy ? "default" : "pointer",
                        transition: "background 0.12s ease, color 0.12s ease, border-color 0.12s ease",
                      }}
                    >
                      {chip}
                    </button>
                  );
                })}
              </div>
            )}
            <input
              value={clarifyAnswerDraft}
              onChange={(e) => setClarifyAnswerDraft(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); submitClarifyAnswer(clarifyAnswerDraft); } }}
              // Just the base placeholder, not "(Enter to submit)" tacked on
              // — that got clipped on a 375px phone screen with no ellipsis
              // (caught via a live mobile check against production, 2026-08-20:
              // "or type your own answer… (Enter to s"). Chips are the
              // primary path; Enter-to-submit on a text input is a common
              // enough convention not to need an explicit, truncation-prone
              // callout in the placeholder itself.
              placeholder={tr("clarifyCustomPlaceholder")}
              disabled={clarifyBusy}
              style={{ width: "100%", boxSizing: "border-box", border: "0.5px solid var(--color-border-secondary)", borderRadius: 8, padding: "7px 10px", fontSize: 12, background: "#fff", color: "var(--color-text-primary)" }}
            />
          </div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginTop: 4 }}>
            <button
              onClick={handleClarifySkip}
              style={{ background: "none", color: "var(--color-text-secondary)", border: "0.5px solid var(--color-border-secondary)", borderRadius: 8, padding: "9px 16px", fontSize: 13, cursor: "pointer" }}
            >
              {tr("skipJustSearch")}
            </button>
            {clarifyBusy && <span style={{ fontSize: 12, color: "var(--color-text-tertiary)" }}>…</span>}
          </div>
        </div>
      )}

      {gate && (
        <div style={{ border: "0.5px solid #EADFC8", background: "#FDF8EF", borderRadius: 12, padding: "16px 18px", margin: "14px 0" }}>
          <div style={{ fontSize: 14, fontWeight: 600, color: "#854F0B", marginBottom: 6 }}>
            {gate.gate === "click" ? "Product links paused on this network" : "This network has reached its free research limit"}
          </div>
          <div style={{ fontSize: 13, color: "var(--color-text-secondary)", lineHeight: 1.7, marginBottom: 10 }}>
            {gate.gate === "click"
              ? <>This is a shared, network-level fair-use limit — not something tied to your account. It resets on a rolling basis, and signing in (or paying off an earned platform-fee block, once you have one) lifts it for good.</>
              : (gate.message || "This is a shared, network-level fair-use limit — not something tied to your account. It resets on a rolling basis, and signing in (or paying off an earned platform-fee block, once you have one) lifts it for good.")}
          </div>
          <div className="sllm-gate-actions" style={{ display: "flex", gap: 8, marginTop: 10, flexWrap: "wrap", alignItems: "center" }}>
            <button
              onClick={() => setGate(null)}
              style={{ background: "none", color: "var(--color-text-secondary)", border: "0.5px solid var(--color-border-secondary)", borderRadius: 8, padding: "8px 16px", fontSize: 13, cursor: "pointer" }}
            >
              Got it
            </button>
          </div>
        </div>
      )}
      {result && !processing && (
        <div>
          <div style={{ fontSize: 12, color: "var(--color-text-tertiary)", marginBottom: 10, display: "flex", alignItems: "center", gap: 8 }}>
            <span>For: &quot;{result.query}&quot;</span>
            {result.searchUsed && (
              <span style={{ fontSize: 10, padding: "1px 7px", borderRadius: 20, background: "#0F6E5618", color: "#0F6E56", fontWeight: 500 }}>
                checked current web results
              </span>
            )}
          </div>

          <div style={{ background: "var(--color-background-secondary)", borderRadius: 12, border: "1.5px solid #0F6E5644", padding: "18px 20px", marginBottom: 14 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 10 }}>
              <span style={{ fontSize: 10, fontWeight: 500, color: "#0F6E56", letterSpacing: "0.05em", textTransform: "uppercase" }}>Our pick</span>
              {result.confidence && <span style={{ fontSize: 10, color: "var(--color-text-tertiary)" }}>{tr("confidence")}: {result.confidence}</span>}
            </div>
            {result.imageUnderstanding && (
              <div style={{ fontSize: 12, color: "var(--color-text-secondary)", background: "var(--color-background-tertiary)", borderRadius: 8, padding: "8px 10px", marginBottom: 10 }}>
                {tr("fromPhoto")} {result.imageUnderstanding}
              </div>
            )}
            <div style={{ fontSize: 15, fontWeight: 500, marginBottom: 10, lineHeight: 1.4 }}>{result.headline}</div>
            <div style={{ fontSize: 13, color: "var(--color-text-secondary)", lineHeight: 1.7, marginBottom: 12 }}>{result.reasoning}</div>
            {result.whoItsFor && <div style={{ fontSize: 12, color: "var(--color-text-secondary)", marginBottom: 4 }}><strong style={{ fontWeight: 500, color: "var(--color-text-primary)" }}>{tr("goodFor")}</strong> {result.whoItsFor}</div>}
            {result.whoShouldSkip && <div style={{ fontSize: 12, color: "var(--color-text-secondary)" }}><strong style={{ fontWeight: 500, color: "var(--color-text-primary)" }}>{tr("skipIf")}</strong> {result.whoShouldSkip}</div>}
          </div>

          {/* Admin-only matcher transparency: what was offered to the model
              and what it chose. Present only when the API included it (it
              never does for regular users). Turns "why is there no card"
              into a glance instead of a debugging session. */}
          {result.sponsoredDebug && (
            <div style={{ fontSize: 11, color: "var(--color-text-tertiary)", background: "var(--color-background-secondary)", border: "0.5px dashed var(--color-border-secondary)", borderRadius: 8, padding: "8px 12px", marginBottom: 10 }}>
              <strong style={{ fontWeight: 500 }}>Admin — matcher:</strong>{" "}
              {result.sponsoredDebug.offered.length === 0
                ? "no inventory candidates cleared the retrieval gate (score ≥2 after budget/geo filters)."
                : `offered ${result.sponsoredDebug.offered.length}: ${result.sponsoredDebug.offered
                    .map((o) => `${o.product.slice(0, 40)} (${o.price}, s${o.score})`)
                    .join(" · ")} → model chose ${
                    result.sponsoredDebug.chosenId
                      ? `#${result.sponsoredDebug.chosenId}`
                      : "none (judged not genuinely suitable)"
                  }`}
            </div>
          )}
          {result.matchedListing && (
            <div style={{ background: "#BA75171A", borderRadius: 12, border: "1px solid #BA751744", padding: "16px 18px", marginBottom: 14 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
                <span style={{ fontSize: 10, fontWeight: 500, color: "#854F0B", letterSpacing: "0.05em", textTransform: "uppercase", padding: "2px 8px", background: "#BA751733", borderRadius: 20 }}>
                  Sponsored match · affiliate link via {result.matchedListing.network}
                </span>
              </div>
              <div style={{ display: "flex", gap: 14, alignItems: "flex-start" }}>
                {/* Product image makes the recommendation concrete. Kept small
                    and lazily loaded; a broken feed image hides itself rather
                    than leaving a torn placeholder. */}
                {result.matchedListing.imageUrl && (
                  <img
                    src={result.matchedListing.imageUrl}
                    alt={result.matchedListing.product}
                    loading="lazy"
                    onError={(e) => { e.currentTarget.style.display = "none"; }}
                    style={{ width: 84, height: 84, objectFit: "contain", borderRadius: 8, background: "#fff", flexShrink: 0, border: "0.5px solid var(--color-border-tertiary)" }}
                  />
                )}
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 10, marginBottom: 6 }}>
                    <span style={{ fontSize: 14, fontWeight: 500 }}>{result.matchedListing.product}</span>
                    <span style={{ fontSize: 14, fontWeight: 500, whiteSpace: "nowrap" }}>
                      {/* Campaign-level offers have no single price — show
                          nothing rather than a placeholder or a stand-in. */}
                      {result.matchedListing.price || ""}
                      {result.matchedListing.discount && (
                        <span style={{ fontSize: 11, color: "#0F6E56", marginLeft: 6 }}>{result.matchedListing.discount}</span>
                      )}
                    </span>
                  </div>
                  {result.matchedListing.overBudget && (
                    <div style={{ display: "inline-block", fontSize: 11, fontWeight: 600, color: "#854F0B", background: "#FAEEDA", border: "0.5px solid #E8C98A", borderRadius: 6, padding: "2px 8px", marginBottom: 8 }}>
                      Slightly over budget — {result.matchedListing.overBudget.symbol}{result.matchedListing.overBudget.amount.toLocaleString("en-IN")} above your {result.matchedListing.overBudget.symbol}{result.matchedListing.overBudget.budget.toLocaleString("en-IN")}
                    </div>
                  )}
                  {result.priceInfo?.verified && (
                    <div style={{ fontSize: 10, color: "#0F6E56", marginBottom: 6 }}>
                      ✓ Price checked on the retailer&apos;s page
                    </div>
                  )}
                  <div style={{ fontSize: 12, color: "var(--color-text-secondary)", marginBottom: 10 }}>
                    {result.matchedListing.brand}
                    {/* Real shopper ratings from the feed — shown because they're
                        genuinely useful, and because they're the reason this
                        product was chosen over other equally relevant ones. */}
                    {result.matchedListing.rating != null && (
                      <span style={{ marginLeft: 6 }}>
                        · ★ {result.matchedListing.rating}
                        {result.matchedListing.ratingCount
                          ? ` (${Number(result.matchedListing.ratingCount).toLocaleString()})`
                          : ""}
                      </span>
                    )}
                    {result.matchedListing.pitch ? ` · ${result.matchedListing.pitch}` : ""}
                  </div>
                  <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                    <a
                      href={`/out/${result.matchedListing.id}?ctx=research`}
                  onClick={() => trackEvent("affiliate_click", { listing_id: result.matchedListing.id, network: result.matchedListing.network, position: "pick" })}
                      target="_blank"
                      rel="noopener noreferrer sponsored"
                      style={{ display: "inline-block", fontSize: 13, fontWeight: 500, color: "#fff", background: "#854F0B", padding: "8px 16px", borderRadius: 8, textDecoration: "none" }}>
                      {/* The link goes through /out/, which records the click
                          server-side (replacing the old sendBeacon — blockers
                          eat beacons, they don't eat navigations), mints the
                          click_id for conversion attribution, and 302s to the
                          tracked network link. */}
                      {result.matchedListing.merchantDomain
                        ? `View on ${result.matchedListing.merchantDomain} →`
                        : "View and buy →"}
                    </a>
                    {/* Collects the pick (and, for everyday items, the
                        quick-delivery term) on the shopping list in the
                        account drawer. */}
                    <AddToListButton listingId={result.matchedListing.id} qcTerm={result.quickCommerce?.term || null} />
                  </div>
                </div>
              </div>
              <div style={{ fontSize: 10, color: "var(--color-text-tertiary)", marginTop: 8 }}>This never changes the price you pay, and it&apos;s never the reason this option was suggested — see alternatives below.</div>
              <DealHint />
              {/* vCommission (Shopsy/Myntra) is the one network where we
                  actually get purchase confirmation back — see the admin
                  panel in app/api/admin/vcommission-purchases and TERMS
                  §6AB. Deliberately no percentage/timing detail here. */}
              {result.matchedListing.network === "vCommission" && (
                <div style={{ fontSize: 10, color: "#0F6E56", marginTop: 4 }}>
                  ⭐ You may earn reward points if you purchase this — we get purchase confirmation from this platform and credit points once we do.
                </div>
              )}
            </div>
          )}

          {/* More options in this range — browse-style categories only
              (clothes, shoes, bags, jewellery, decor, gifts), where
              people want to scan a few real options. Empty for
              spec-driven categories like electronics, which keep the one
              sharp pick. Deliberately subordinate to the pick above:
              small cards, a quiet label, hard-capped server-side at 3,
              and only products that cleared the same fit bar as the pick
              (see lib/moreChoices.js). The model that chose them never
              sees commission data. */}
          {result.matchedListing && result.moreChoices?.length > 0 && (
            <div style={{ marginBottom: 14 }}>
              <div style={{ fontSize: 11, fontWeight: 500, color: "var(--color-text-secondary)", letterSpacing: "0.04em", textTransform: "uppercase", margin: "0 2px 8px" }}>
                More options in this range
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 10 }}>
                {result.moreChoices.map((m) => (
                  <a
                    key={m.id}
                    href={`/out/${m.id}?ctx=research`}
                    onClick={() => trackEvent("affiliate_click", { listing_id: m.id, network: m.network, position: "more_choices" })}
                    target="_blank"
                    rel="noopener noreferrer sponsored"
                    style={{ display: "flex", flexDirection: "column", textDecoration: "none", color: "inherit", background: "var(--color-background-secondary)", border: "0.5px solid var(--color-border-tertiary)", borderRadius: 10, padding: 10, minWidth: 0 }}
                  >
                    {m.imageUrl && (
                      <img
                        src={m.imageUrl}
                        alt={m.product}
                        loading="lazy"
                        onError={(e) => { e.currentTarget.style.display = "none"; }}
                        style={{ width: "100%", height: 120, objectFit: "contain", borderRadius: 6, background: "#fff", marginBottom: 8 }}
                      />
                    )}
                    <div style={{ fontSize: 12, fontWeight: 500, lineHeight: 1.35, display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical", overflow: "hidden", marginBottom: 4 }}>
                      {m.product}
                    </div>
                    <div style={{ fontSize: 11, color: "var(--color-text-secondary)", marginBottom: 6, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                      {m.brand}
                      {m.rating != null ? ` · ★ ${m.rating}${m.ratingCount ? ` (${Number(m.ratingCount).toLocaleString()})` : ""}` : ""}
                    </div>
                    {m.overBudget && (
                      <div style={{ fontSize: 10, fontWeight: 600, color: "#854F0B", marginBottom: 4 }}>
                        Slightly over budget (+{m.overBudget.symbol}{m.overBudget.amount.toLocaleString("en-IN")})
                      </div>
                    )}
                    {/* Wraps onto two lines when the card is narrow (two
                        cards across on a phone is ~136px of content):
                        price and "View on …" together don't fit there, and
                        a nowrap link used to spill out past the card edge. */}
                    <div style={{ marginTop: "auto", display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "baseline", gap: "2px 6px" }}>
                      <span style={{ fontSize: 13, fontWeight: 500 }}>{m.price || ""}</span>
                      <span style={{ fontSize: 11, color: "#854F0B", fontWeight: 500, whiteSpace: "nowrap", maxWidth: "100%", overflow: "hidden", textOverflow: "ellipsis" }}>
                        {m.merchantDomain ? `View on ${m.merchantDomain.replace(/^www\./, "")} →` : "View →"}
                      </span>
                    </div>
                  </a>
                ))}
              </div>
              <div style={{ fontSize: 10, color: "var(--color-text-tertiary)", marginTop: 8 }}>
                Also sponsored — affiliate links, same price for you. Picked for fit and variety within your range, never for what they pay.
              </div>
            </div>
          )}

          {/* Model-suggested refinement chips: one tap appends the phrase to
              the query and re-runs. This is the honest version of a filter
              dropdown — structure offered as a follow-up, never a gate, and
              suggested by the model with full context of THIS question. */}
          {/* Points earned message — the retention loop made visible. Guests
              see the day-expiring figure with the signup nudge; users see
              earned-this-pick and today's running total. */}
          {result.rewards && (result.rewards.kind !== "user" || result.rewards.earned > 0 || result.rewards.atCeiling) && (
            <div style={{ fontSize: 12, color: "#854F0B", background: "#FDF8EF", border: "0.5px solid #EADFC8", borderRadius: 8, padding: "8px 12px", margin: "10px 0" }}>
              {result.rewards.kind === "user" ? (
                !result.rewards.atCeiling ? (
                  <div>
                    <div style={{ lineHeight: 1.6 }}>
                      ✨ <strong>+{result.rewards.earned} points</strong> for this pick{result.rewards.total === result.rewards.earned ? " — your first points!" : "."}{" "}
                      {typeof result.rewards.total === "number" && (
                        <>You have <strong>{result.rewards.total} / {result.rewards.ceiling}</strong> toward your next gift voucher — about {Math.max(1, Math.ceil((result.rewards.ceiling - result.rewards.total) / LOYALTY.POINTS.SEARCH))} more picks. </>
                      )}
                      Clicking a recommended product link earns {LOYALTY.POINTS.CLICK} more. <a href="/points" style={{ color: "#854F0B", textDecoration: "underline" }}>How points work</a>
                    </div>
                    {typeof result.rewards.total === "number" && (
                      <div style={{ height: 6, borderRadius: 3, background: "#EADFC8", overflow: "hidden", marginTop: 8 }}>
                        <div style={{ height: "100%", width: `${Math.min(100, (result.rewards.total / result.rewards.ceiling) * 100)}%`, background: "#0F6E56", borderRadius: 3 }} />
                      </div>
                    )}
                  </div>
                ) : (
                  <div>
                    <div style={{ marginBottom: 8, lineHeight: 1.6 }}>
                      🎉 <strong>You&apos;ve reached {result.rewards.ceiling} points!</strong> No more points are added until the fee is paid. Pay the ₹{LOYALTY.PLATFORM_FEE_INR} platform fee (inclusive of GST) and avail your complimentary gift voucher, then start earning your next {LOYALTY.POINTS_BLOCK_SIZE}. Researching stays free either way. <a href="/points" style={{ color: "#854F0B", textDecoration: "underline" }}>How points work</a>
                    </div>
                    <button
                      onClick={handlePayPlatformFee}
                      disabled={payingFee}
                      style={{ background: "#0F6E56", color: "#fff", border: "none", borderRadius: 6, padding: "7px 14px", fontSize: 12, fontWeight: 500, cursor: payingFee ? "default" : "pointer", opacity: payingFee ? 0.6 : 1 }}
                    >
                      {payingFee ? "Redirecting…" : `Pay ₹${LOYALTY.PLATFORM_FEE_INR} (incl GST) & avail your gift voucher`}
                    </button>
                  </div>
                )
              ) : (
                <>✨ You&apos;ve earned <strong>{result.rewards.guestToday} points</strong> today as a guest — they expire at midnight. <strong>Sign up free to keep them</strong>, and they&apos;ll keep adding up.</>
              )}
            </div>
          )}
          {result.refinements?.length > 0 && !processing && (
            <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap", margin: "12px 0" }}>
              <span style={{ fontSize: 11, color: "var(--color-text-tertiary)" }}>Sharpen this pick:</span>
              {result.refinements.map((r, i) => (
                <button
                  key={i}
                  onClick={() => {
                    const refined = `${result.query} ${r}`.replace(/\s+/g, " ").trim();
                    setQuery(refined);
                    handleSearch(refined);
                  }}
                  style={{ background: "none", border: "0.5px solid var(--color-border-secondary)", borderRadius: 12, padding: "4px 11px", fontSize: 12, color: "#0F6E56", cursor: "pointer" }}
                >
                  ＋ {r}
                </button>
              ))}
            </div>
          )}
          {/* Complementary-item chips: a genuinely NEW search, not a
              refinement of this one — bare phrase, no query prefix, so
              archiveAndClearResult correctly files the current pick into
              searchBlock rather than discarding it. Distinct indigo color
              from the green refinement chips above, to read as "starts
              something new" rather than "sharpens this." */}
          {result.alsoNeeded?.length > 0 && !processing && (
            <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap", margin: "12px 0" }}>
              <span style={{ fontSize: 11, color: "var(--color-text-tertiary)" }}>Want something to go with this?</span>
              {result.alsoNeeded.map((item, i) => (
                <button
                  key={i}
                  onClick={() => { setQuery(item); handleSearch(item); }}
                  style={{ background: "none", border: "0.5px solid #6366F166", borderRadius: 12, padding: "4px 11px", fontSize: 12, color: "#6366F1", cursor: "pointer" }}
                >
                  🛍️ {item}
                </button>
              ))}
            </div>
          )}
          {/* No partner product answered this question, so the AI's own pick is
              offered on Amazon through /alt, which carries our Associates tag
              and records the click. Clearly labelled as an affiliate link. */}
          {!result.matchedListing && result.amazonPick?.name && (
            <div style={{ border: "0.5px solid var(--color-border-tertiary)", borderRadius: 10, margin: "12px 0", overflow: "hidden" }}>
              <div style={{ padding: "12px 14px" }}>
                <div style={{ fontSize: 10, letterSpacing: "0.05em", textTransform: "uppercase", color: "var(--color-text-tertiary)", marginBottom: 8 }}>
                  Our research pick, on Amazon
                </div>
                <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
                  <span style={{ fontSize: 13, fontWeight: 500 }}>{result.amazonPick.name}</span>
                  <a
                    href={`/alt?p=${encodeURIComponent(result.amazonPick.name)}&ctx=research`}
                    target="_blank"
                    rel="noopener noreferrer sponsored"
                    onClick={() => trackEvent("amazon_pick_click", {})}
                    style={{ display: "inline-block", fontSize: 13, fontWeight: 500, color: "#fff", background: "#854F0B", padding: "8px 16px", borderRadius: 8, textDecoration: "none" }}
                  >
                    Find it on Amazon →
                  </a>
                </div>
                <DealHint amazonLink />
              </div>
              <div style={{ padding: "7px 14px", background: "var(--color-background-secondary)", fontSize: 11, color: "var(--color-text-tertiary)", lineHeight: 1.5 }}>
                This is an Amazon affiliate link: as an Amazon Associate we earn from qualifying purchases, and your price never changes. The AI chose this product with no knowledge of what we earn. It opens an Amazon search, so check the price, availability and exact model there.
              </div>
            </div>
          )}
          {result.shopLinks?.length > 0 && (
            <div style={{ border: "0.5px solid var(--color-border-tertiary)", borderRadius: 10, margin: "12px 0", overflow: "hidden" }}>
              <div style={{ padding: "12px 14px" }}>
                <div style={{ fontSize: 10, letterSpacing: "0.05em", textTransform: "uppercase", color: "var(--color-text-tertiary)", marginBottom: 8 }}>
                  Not in our partner inventory — here's where to find it
                </div>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  {result.shopLinks.map((link) => (
                    <a
                      key={link.label}
                      href={link.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={() => trackEvent("shop_link_click", { retailer: link.label })}
                      style={{ background: "var(--color-background-secondary)", border: "0.5px solid var(--color-border-secondary)", color: "var(--color-text-primary)", borderRadius: 8, padding: "8px 14px", fontSize: 13, fontWeight: 500, textDecoration: "none", whiteSpace: "nowrap" }}
                    >
                      {link.label} ↗
                    </a>
                  ))}
                </div>
              </div>
              <div style={{ padding: "7px 14px", background: "var(--color-background-secondary)", fontSize: 11, color: "var(--color-text-tertiary)" }}>
                Plain search links — we earn nothing from these, unlike a sponsored pick above. The honest answer to this question just isn't something we have a partner link for.
              </div>
            </div>
          )}
          {/* Only for everyday items quick-delivery apps stock (the server
              decides — see lib/quickCommerce.js). Plain search links. */}
          <QuickCommerceRow quickCommerce={result.quickCommerce} resultKey={result.query} />
          {result.alternatives?.length > 0 && (
            <div style={{ marginBottom: 16 }}>
              <div style={{ fontSize: 11, fontWeight: 500, color: "var(--color-text-secondary)", marginBottom: 10, letterSpacing: "0.04em", textTransform: "uppercase" }}>
                We also considered — chosen by the AI with no knowledge of what we earn. These links go to Amazon and may earn us a commission; your price never changes. Any prices shown are rough estimates, not live.</div>
              {result.alternatives.map((a, i) => (
                <div key={i} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "10px 0", borderTop: i > 0 ? "0.5px solid var(--color-border-tertiary)" : "none" }}>
                  <div>
                    {/* /alt records the click as brand-demand evidence, then
                        redirects to an Amazon Associates search link when a
                        tag is configured (2026-07-30) — the disclosure line
                        above says so plainly. The honesty claim that still
                        holds: the model selects these with no knowledge of
                        what we earn on anything; monetizing the click never
                        touches the selection. */}
                    <a
                      onClick={() => trackEvent("alternative_click", {})}
                      href={`/alt?p=${encodeURIComponent(a.name || "")}&ctx=research`}
                      target="_blank"
                      rel="noopener noreferrer"
                      style={{ fontSize: 13, fontWeight: 500, color: "var(--color-text-primary)", textDecoration: "underline", textDecorationColor: "var(--color-border-secondary)", textUnderlineOffset: 3 }}
                    >
                      {a.name} ↗
                    </a>
                    <div style={{ fontSize: 12, color: "var(--color-text-tertiary)" }}>{a.note}</div>
                  </div>
                  {/* Deliberately lighter than the sponsored card's price:
                      that one comes from the partner feed and is real; this
                      one is the model's recollection. Same styling would
                      imply the same reliability. */}
                  {a.price ? (
                    <div style={{ fontSize: 12, color: "var(--color-text-tertiary)", whiteSpace: "nowrap", marginLeft: 12 }}>
                      ~{a.price}<span style={{ fontSize: 10 }}> est.</span>
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          )}

          {/* The Terms require users to verify before buying; saying it once in
              a policy nobody reads isn't enough, so it appears with every answer. */}
          <p style={{ fontSize: 11, color: "var(--color-text-tertiary)", lineHeight: 1.6, margin: "0 0 14px" }}>
            AI can make mistakes. Prices can vary with live updates on the retailer&apos;s
            platform, so check the price, availability and specifications on the
            retailer&apos;s own page before buying. We don&apos;t sell or ship anything —
            purchases, delivery and returns are between you and the retailer.
          </p>

          {saveNotice && (
            <div style={{ fontSize: 12, color: "var(--color-text-secondary)", marginBottom: 8 }}>{saveNotice}</div>
          )}

          <div style={{ display: "flex", gap: 10 }}>
            {(() => {
              // The button gave no feedback at all when clicked, so it looked
              // broken even though the pick was saved. Reflect the state.
              const isSaved = savedQueries.includes((result.query || "").trim().toLowerCase().replace(/\s+/g, " "));
              return (
                <button
                  onClick={() => onSavePick?.(result)}
                  disabled={isSaved}
                  style={{
                    background: isSaved ? "#0F6E5614" : "none",
                    border: `0.5px solid ${isSaved ? "#0F6E56" : "var(--color-border-secondary)"}`,
                    borderRadius: 8,
                    padding: "8px 14px",
                    cursor: isSaved ? "default" : "pointer",
                    fontSize: 13,
                    color: isSaved ? "#0F6E56" : "var(--color-text-secondary)",
                  }}
                >
                  {isSaved ? tr("saved") : tr("savePick")}
                </button>
              );
            })()}
            <button onClick={() => { archiveAndClearResult(""); setQuery(""); setAttachment(null); }} style={{ background: "none", border: "0.5px solid var(--color-border-secondary)", borderRadius: 8, padding: "8px 14px", cursor: "pointer", fontSize: 13, color: "var(--color-text-secondary)" }}>{tr("newQuestion")}</button>
          </div>
        </div>
      )}
    </div>
  );
}
