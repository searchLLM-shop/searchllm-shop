// lib/answerPage.js
//
// The long version of an answer, for the public page only.
//
// The shopper is shown a deliberately short answer so it appears quickly.
// Google, though, only indexes pages with real substance (the publication
// gate in lib/publicationGate.js asks for 250+ words and is meant to stay
// strict). So once the short answer has been sent, a second model call
// writes a fuller page body from the SAME evidence, in the background, and
// replaces the draft's body. It never delays or changes what the shopper
// sees, and it runs only for answers that could qualify for a page.

import { GATE } from "@/lib/publicationGate";

const MODEL = "claude-sonnet-4-6";
const MAX_WORDS = 600;

const SYSTEM = `You write the public answer page for SearchLLM.shop, an honest shopping research site. You are given a shopper's question, the short verdict already shown to them, and the evidence behind it. Write the fuller version for a public web page.

Write 330 to 420 words, in four to six short paragraphs separated by a blank line. Plain text only: no headings, no bullet points, no markdown, no preamble. Cover, in whatever order reads best: what actually matters when choosing this kind of product, why the verdict fits the question, how the alternatives compare, what to check before buying, and who should look elsewhere.

Rules, all strict:
- Your verdict must agree with the short verdict you are given. Never contradict it.
- Use only facts and figures that appear in the material given. Do not state prices, specifications, battery life, defect patterns or review claims from memory. Where you do not know something, say so plainly and point the reader to current reviews.
- Never mention a shortlist, a partner, a sponsor, an affiliate relationship or any matching process. Write as an independent expert would.
- If the question has adult or sexual wording, never mention children or minors.
- Write in the language named below, naturally and idiomatically.`;

const words = (t) => String(t || "").trim().split(/\s+/).filter(Boolean).length;

// Why an answer could not earn a page, or null if it could. Mirrors the cheap
// checks in the publication gate, so the extra model call is only spent where
// it can matter.
export function skipReason({ slug, searchUsed, taskType, popularityLevel }) {
  if (!slug) return "no public topic";
  if (searchUsed !== true) return "no live web search was used";
  if (!GATE.allowedTaskTypes.includes(taskType || "research")) return `task type "${taskType}" is not published`;
  if (popularityLevel && GATE.blockedPopularity.includes(popularityLevel)) return `demand judged ${popularityLevel}`;
  return null;
}

function clean(text) {
  return String(text || "")
    .replace(/\r/g, "")
    .replace(/^#+\s*/gm, "")
    .replace(/^\s*[-*•]\s+/gm, "")
    .replace(/\*\*/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// Returns { body, note }. body is null if the call failed or came back too thin
// to help (the short answer then stays as it was); note says what happened.
export async function writeAnswerPage({ topic, headline, reasoning, whoFor, whoSkip, alternatives, pick, searchContext, language }, fetchImpl = fetch) {
  const alts = (alternatives || [])
    .map((a) => `- ${a.name}${a.note ? `: ${a.note}` : ""}${a.price ? ` (${a.price})` : ""}`)
    .join("\n");
  const pickLine = pick
    ? `Product shown to the shopper: ${pick.brand || ""} ${pick.product || ""}, price ${pick.price || "not given"}${pick.rating ? `, rated ${pick.rating}/5 from ${pick.ratingCount || "some"} ratings` : ""}. These details are authoritative.`
    : "No specific product is shown beside this answer.";
  const user = `Language: ${language || "English"}

Shopper's question, as a topic: ${topic}

Short verdict already shown:
Headline: ${headline}
Reasoning: ${reasoning}
Good for: ${whoFor}
Skip if: ${whoSkip}

Alternatives named:
${alts || "(none)"}

${pickLine}
${searchContext ? `\nLive web results gathered for this question:${searchContext}` : ""}`;

  try {
    const resp = await fetchImpl("https://api.anthropic.com/v1/messages", {
      method: "POST",
      signal: AbortSignal.timeout(60000),
      headers: {
        "Content-Type": "application/json",
        "x-api-key": process.env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 1100,
        temperature: 0.3,
        system: SYSTEM,
        messages: [{ role: "user", content: user }],
      }),
    });
    if (!resp.ok) {
      console.error("Answer page call failed:", resp.status);
      return { body: null, note: `Long page not written: model call failed (HTTP ${resp.status})` };
    }
    const data = await resp.json();
    if (data?.stop_reason === "max_tokens") return { body: null, note: "Long page not written: cut off mid-sentence" };
    const text = clean(data?.content?.find((b) => b.type === "text")?.text);
    const n = words(text);
    // Too short to help the page, or runaway: keep the short answer instead.
    if (n < 280 || n > MAX_WORDS) return { body: null, note: `Long page not written: model returned ${n} words` };
    return { body: text, note: `Long page written (${n} words)` };
  } catch (err) {
    console.error("Answer page call error:", err.message);
    return { body: null, note: `Long page not written: ${String(err.message).slice(0, 100)}` };
  }
}
