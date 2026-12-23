import { getSettings } from "./core/config.ts";
import { createApp } from "./http/app.ts";

const port = Number(process.env.PORT ?? process.env.APP_PORT ?? 8000);
const hostname = process.env.HOST ?? "127.0.0.1";
const app = createApp();
app.listen({ port, hostname });
console.log(`zppz bun backend listening on http://${hostname}:${port} (${getSettings().sqlitePath})`);
