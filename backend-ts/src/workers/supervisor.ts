export {};
const bun = process.execPath;
const submission = Bun.spawn([bun, "src/workers/submissionWorker.ts"], {
  env: { ...process.env, SUBMISSION_WORKER_CLEANUP: "1" },
  stdout: "inherit",
  stderr: "inherit",
});
const webhook = Bun.spawn([bun, "src/workers/webhookWorker.ts"], {
  stdout: "inherit",
  stderr: "inherit",
});
await Promise.race([submission.exited, webhook.exited]);
submission.kill();
webhook.kill();
