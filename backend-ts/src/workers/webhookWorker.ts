import { getSettings } from "../core/config.ts";
import { cleanupExpiredAssets, materializePublicationEvents, processNextDelivery } from "../modules/webhooks/service.ts";

let stopping = false;
process.on("SIGTERM", () => {
  stopping = true;
});
process.on("SIGINT", () => {
  stopping = true;
});

console.log("webhook worker started");
let nextScan = 0;
let nextCleanup = 0;
while (!stopping) {
  const now = Date.now();
  if (now >= nextScan) {
    await materializePublicationEvents();
    nextScan = now + getSettings().webhookScanIntervalSeconds * 1000;
  }
  if (now >= nextCleanup) {
    await cleanupExpiredAssets();
    nextCleanup = now + 3600_000;
  }
  if (!(await processNextDelivery())) await Bun.sleep(250);
}
console.log("webhook worker stopped");
