// lib/metaPost.js
//
// Turns one researched answer into ready-to-paste Facebook and Instagram text.
// Built only from what is already on the answer (its public topic line, never
// the shopper's raw question), so nothing is invented and no model is called.

const SITE = "https://www.searchllm.shop";

// Contact details have no place in a public post, whatever the source line held.
const scrub = (s) =>
  String(s || "")
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "")
    .replace(/(\+?\d[\d\s-]{8,}\d)/g, "")
    .replace(/[*_#`>]+/g, "")
    .replace(/\s+/g, " ")
    .trim();

// Whole sentences up to the limit; a single long sentence is cut at a word.
export function shorten(text, limit) {
  const clean = scrub(text);
  if (clean.length <= limit) return clean;
  const sentences = clean.match(/[^.!?]+[.!?]+(\s|$)/g) || [];
  let out = "";
  for (const s of sentences) {
    if ((out + s).length > limit) break;
    out += s;
  }
  if (out.trim()) return out.trim();
  return `${clean.slice(0, limit).replace(/\s+\S*$/, "")}…`;
}

function hashtags(topic) {
  const skip = new Set(["best", "under", "with", "that", "this", "from", "what", "which", "good", "below", "around", "should", "your", "india"]);
  const words = scrub(topic).toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/)
    .filter((w) => w.length > 3 && !/^\d+$/.test(w) && !skip.has(w));
  const tags = [...new Set(words)].slice(0, 3).map((w) => `#${w}`);
  return [...tags, "#ShoppingTips", "#SearchLLM"].join(" ");
}

export function postLink(answer, platform, toAnswerPage) {
  const path = toAnswerPage && answer.status === "published" && answer.slug ? `/answers/${answer.slug}` : "/";
  return `${SITE}${path}?utm_source=${platform}_post&utm_medium=social&utm_campaign=answer_${answer.id}`;
}

export function buildCaption(answer, platform, { toAnswerPage = false } = {}) {
  const topic = scrub(answer.topic || answer.headline);
  const why = shorten(answer.summary || answer.body, 280);
  const lines = [
    `🔎 Asked on SearchLLM: ${topic}`,
    "",
    `✅ Our pick: ${scrub(answer.headline)}`,
  ];
  if (why && why !== scrub(answer.headline)) lines.push("", why);
  if (answer.who_for) lines.push("", `👍 Good for: ${shorten(answer.who_for, 160)}`);
  if (answer.who_skip) lines.push(`✋ Skip if: ${shorten(answer.who_skip, 160)}`);
  lines.push("");
  lines.push(platform === "instagram"
    ? "👉 Got your own shopping question? Ask it at searchllm.shop (link in bio)."
    : `👉 Got your own shopping question? Ask it here: ${postLink(answer, "facebook", toAnswerPage)}`);
  lines.push("", "AI-researched. Prices change, so check the retailer's page. We may earn a commission from some links on our site.");
  lines.push("", hashtags(topic));
  return lines.join("\n");
}
