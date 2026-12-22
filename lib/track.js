// lib/track.js
//
// Client-side event instrumentation, in one place. Events are pushed to the
// GTM dataLayer; what consumes them (GA4, Meta Pixel) is configured in the
// GTM dashboard — the code stays vendor-neutral, and one instrumentation
// pass serves every measurement tool.
//
// PRIVACY CONTRACT (mirrors Privacy Policy 6AB): events describe what
// happened on OUR site — a search completed, a product link was clicked.
// They never carry the query text, personal identifiers, or anything that
// would let a third party profile the person. Aggregate behavior, not
// people.

// A step in the search funnel, counted on our own servers (Reports, "Search
// funnel"). The event name only: never what was searched for.
export function logStep(eventType) {
  try {
    fetch("/api/events", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ eventType }),
      keepalive: true,
    }).catch(() => {});
  } catch {
    // Analytics must never break the product.
  }
}

// Tells the Meta Pixel a search was made, so ad delivery can aim at people who
// search. Deliberately sent with no parameters.
export function trackMetaSearch() {
  try {
    if (typeof window !== "undefined" && typeof window.fbq === "function") window.fbq("track", "Search");
  } catch {
    // Analytics must never break the product.
  }
}

// Tells the Meta Pixel a NEW account was created, so the campaign can be aimed
// at people who register. Sent with no parameters and no identifiers.
export function trackMetaRegistration() {
  try {
    if (typeof window !== "undefined" && typeof window.fbq === "function") window.fbq("track", "CompleteRegistration");
  } catch {
    // Analytics must never break the product.
  }
}

export function trackEvent(name, params = {}) {
  try {
    if (typeof window !== "undefined" && Array.isArray(window.dataLayer)) {
      window.dataLayer.push({ event: name, ...params });
    }
  } catch {
    // Analytics must never break the product.
  }
}
