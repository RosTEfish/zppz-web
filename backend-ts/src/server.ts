import { getSettings } from "./core/config.ts";
import { createApp } from "./http/app.ts";
import { closeErrorTracking, initErrorTracking } from "./modules/observability/errorTracking.ts";
import { closeEventStreams } from "./modules/realtime/stream.ts";

/** Longest wait for requests that are still running when the server is told to stop. */
const STOP_TIMEOUT_MS = 10_000;

const port = Number(process.env.PORT ?? process.env.APP_PORT ?? 8000);
const hostname = process.env.HOST ?? "127.0.0.1";
await initErrorTracking();
const app = createApp();
app.listen({
  port,
  hostname,
  // Preparing a large batch ZIP can take minutes before the first byte is sent.
  idleTimeout: 0,
  maxRequestBodySize: (getSettings().maxUploadMb + 10) * 1024 * 1024,
});
console.log(`zppz bun backend listening on http://${hostname}:${port} (${getSettings().sqlitePath})`);

let stopping = false;
async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  const finished = app.server?.stop();
  closeEventStreams();
  await Promise.race([finished, Bun.sleep(STOP_TIMEOUT_MS)]);
  await closeErrorTracking();
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
