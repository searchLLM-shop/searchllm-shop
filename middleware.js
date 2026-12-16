import { clerkMiddleware } from "@clerk/nextjs/server";
import { NextResponse } from "next/server";

// The anonymous visitor id (lib/guestId.js) is set as the page itself loads.
// Otherwise the first requests the page makes run side by side, each with no
// cookie, and one visitor ends up counted as two.
const GUEST_COOKIE = "sllm_guest_id";

export default clerkMiddleware((auth, req) => {
  if (req.method !== "GET" || req.cookies.get(GUEST_COOKIE)) return;
  if (!req.headers.get("accept")?.includes("text/html")) return;
  const res = NextResponse.next();
  res.cookies.set(GUEST_COOKIE, `guest_${crypto.randomUUID()}`, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: 60 * 60 * 24 * 90, // same as lib/guestId.js
    path: "/",
  });
  return res;
});

export const config = {
  matcher: [
    // Skip Next.js internals and all static files, unless found in search params
    "/((?!_next|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)",
    // Always run for API routes
    "/(api|trpc)(.*)",
  ],
};
