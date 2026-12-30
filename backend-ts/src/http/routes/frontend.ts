import { existsSync, statSync } from "node:fs";
import { extname, resolve, sep } from "node:path";
import { Elysia } from "elysia";
import { errorBody } from "../../core/errors.ts";
import { FRONTEND_HTML_CACHE_CONTROL, TEXT_RESOURCE_CACHE_CONTROL, fileResponse, frontendDist } from "../helpers.ts";

const ROBOTS_TXT_FALLBACK = "User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /admin/\n";
const LLMS_TXT_FALLBACK =
  "# www.przppz.club\n\nZPPZ Arena is an event platform for music chart submissions, draws, and interaction.\n";

export function createFrontendRoutes() {
  return new Elysia({ name: "frontend-routes" })
    .get("/", () => {
      const index = resolve(frontendDist(), "index.html");
      if (existsSync(index)) return fileResponse(index, { "cache-control": FRONTEND_HTML_CACHE_CONTROL }, "text/html; charset=utf-8");
      return { message: "Frontend build not found. Run `cd frontend && bun run build`." };
    })
    .get("/robots.txt", () => {
      const file = resolve(frontendDist(), "robots.txt");
      if (existsSync(file)) return fileResponse(file, { "cache-control": TEXT_RESOURCE_CACHE_CONTROL }, "text/plain; charset=utf-8");
      return new Response(ROBOTS_TXT_FALLBACK, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": TEXT_RESOURCE_CACHE_CONTROL } });
    })
    .get("/llms.txt", () => {
      const file = resolve(frontendDist(), "llms.txt");
      if (existsSync(file)) return fileResponse(file, { "cache-control": TEXT_RESOURCE_CACHE_CONTROL }, "text/plain; charset=utf-8");
      return new Response(LLMS_TXT_FALLBACK, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": TEXT_RESOURCE_CACHE_CONTROL } });
    })
    .get("/assets/*", ({ params, set }) => {
      const root = resolve(frontendDist(), "assets");
      const rel = String((params as { "*": string })["*"] ?? "");
      const file = resolve(root, rel);
      if (!file.startsWith(`${root}${sep}`) || !existsSync(file) || !statSync(file).isFile()) {
        set.status = 404;
        return errorBody("Not Found");
      }
      const headers: Record<string, string> = { "cache-control": "public, max-age=31536000, immutable" };
      if ([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".pdf", ".zip", ".7z", ".rar"].includes(extname(file).toLowerCase())) {
        headers["content-encoding"] = "identity";
      }
      return fileResponse(file, headers);
    })
    .get("/*", ({ path, set }) => {
      if (path.startsWith("/api/")) {
        set.status = 404;
        return errorBody("Not found");
      }
      const index = resolve(frontendDist(), "index.html");
      if (existsSync(index)) return fileResponse(index, { "cache-control": FRONTEND_HTML_CACHE_CONTROL }, "text/html; charset=utf-8");
      return { message: "Frontend build not found. Run `cd frontend && bun run build`." };
    });
}
