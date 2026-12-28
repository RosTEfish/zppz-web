import { getSettings } from "./core/config.ts";
import { createApp } from "./http/app.ts";

const port = Number(process.env.PORT ?? process.env.APP_PORT ?? 8000);
const hostname = process.env.HOST ?? "127.0.0.1";
const app = createApp();
app.listen({
  port,
  hostname,
  // Preparing a large batch ZIP can take minutes before the first byte is sent.
  idleTimeout: 0,
  maxRequestBodySize: (getSettings().maxUploadMb + 10) * 1024 * 1024,
});
console.log(`zppz bun backend listening on http://${hostname}:${port} (${getSettings().sqlitePath})`);
