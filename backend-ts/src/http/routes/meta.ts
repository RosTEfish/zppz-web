import { Elysia } from "elysia";
import { openApiDocumentText } from "../../openapi/document.ts";

export function createMetaRoutes() {
  return new Elysia({ name: "meta-routes" })
    .get("/health", () => ({ status: "ok" }))
    .get("/api/v1/openapi.json", async () => new Response(await openApiDocumentText(), { headers: { "content-type": "application/json" } }));
}
