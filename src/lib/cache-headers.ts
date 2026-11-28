import type { Context } from "hono";

/**
 * Apply CDN/browser caching headers for public catalog & CMS reads while
 * keeping authenticated admin-proxy requests strictly uncached.
 */
export function applyCatalogCacheHeaders(
  c: Context,
  maxAge = 30,
  sMaxAge = 120,
  staleWhileRevalidate = 300,
): void {
  if (c.req.header("x-admin-key")) {
    c.header("Cache-Control", "private, no-store");
  } else {
    c.header(
      "Cache-Control",
      `public, max-age=${maxAge}, s-maxage=${sMaxAge}, stale-while-revalidate=${staleWhileRevalidate}`,
    );
  }
  c.header("Vary", "X-Admin-Key");
}
