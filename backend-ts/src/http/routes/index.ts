import { Elysia } from "elysia";
import { createAdminRoutes } from "./admin.ts";
import { createArchiveRoutes } from "./archive.ts";
import { createAssetsRoutes } from "./assets.ts";
import { createAuthRoutes } from "./auth.ts";
import { createBanlistRoutes } from "./banlist.ts";
import { createBootstrapRoutes } from "./bootstrap.ts";
import { createDrawRoutes } from "./draw.ts";
import { createEventsRoutes } from "./events.ts";
import { createFrontendRoutes } from "./frontend.ts";
import { createGuessGameRoutes } from "./guessGame.ts";
import { createMetaRoutes } from "./meta.ts";
import { createPreviewRoutes } from "./preview.ts";
import { createSongPoolRoutes } from "./songPool.ts";
import { createSubmissionRoutes } from "./submissions.ts";
import { createSwapRoutes } from "./swap.ts";
import { createWebhookRoutes } from "./webhooks.ts";

/**
 * Routes only, without app hooks, config validation, or database access.
 * Used by OpenAPI discovery so listing routes never constructs the full app.
 * The frontend fallback stays last.
 */
export function createRoutesApp() {
  return new Elysia()
    .use(createMetaRoutes())
    .use(createAuthRoutes())
    .use(createBootstrapRoutes())
    .use(createEventsRoutes())
    .use(createAssetsRoutes())
    .use(createSongPoolRoutes())
    .use(createDrawRoutes())
    .use(createBanlistRoutes())
    .use(createGuessGameRoutes())
    .use(createArchiveRoutes())
    .use(createSubmissionRoutes())
    .use(createSwapRoutes())
    .use(createPreviewRoutes())
    .use(createWebhookRoutes())
    .use(createAdminRoutes())
    .use(createFrontendRoutes());
}
