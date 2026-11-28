import { Hono } from "hono";
import { cmsService } from "./cms.service.js";
import { applyCatalogCacheHeaders } from "../../lib/cache-headers.js";

export const cmsRouter = new Hono();

// GET /api/cms (Batch fetch all homepage CMS & shipping sections in 1 request)
cmsRouter.get("/", async (c) => {
  const data = await cmsService.getAllSections();
  applyCatalogCacheHeaders(c);
  return c.json(data);
});

// GET /api/cms/:section (hero, featured, editorial, story, bottom-banner, shipping)
cmsRouter.get("/:section", async (c) => {
  const section = c.req.param("section");
  const data = await cmsService.getSectionData(section);
  applyCatalogCacheHeaders(c);
  return c.json(data || {});
});
