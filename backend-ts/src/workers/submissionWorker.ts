import { getDb } from "../db/client.ts";
import { pruneDomainEvents } from "../modules/realtime/outbox.ts";
import { cleanupExpiredUploadIntents, processNextJob } from "../modules/submissions/processing.ts";

let stopping = false;
process.on("SIGTERM", () => {
  stopping = true;
});
process.on("SIGINT", () => {
  stopping = true;
});

console.log("submission worker started");
let nextCleanup = 0;
while (!stopping) {
  const now = Date.now();
  if (process.env.SUBMISSION_WORKER_CLEANUP !== "0" && now >= nextCleanup) {
    await cleanupExpiredUploadIntents();
    pruneDomainEvents(getDb());
    nextCleanup = now + 60_000;
  }
  if (!(await processNextJob())) await Bun.sleep(2000);
}
console.log("submission worker stopped");
