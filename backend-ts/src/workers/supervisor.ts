export {};

/** Shorter than the systemd stop timeout (30 s), so a stuck worker is killed here and not together with its supervisor. */
const STOP_TIMEOUT_MS = Number(process.env.WORKER_STOP_TIMEOUT_MS ?? 25_000);

const workers = [
  { file: "src/workers/submissionWorker.ts", env: { SUBMISSION_WORKER_CLEANUP: "1" } },
  { file: "src/workers/webhookWorker.ts", env: {} },
].map(({ file, env }) => Bun.spawn([process.execPath, file], { env: { ...process.env, ...env }, stdout: "inherit", stderr: "inherit" }));

let stopRequested = false;

function stopWorkers(): void {
  for (const worker of workers) worker.kill("SIGTERM");
  setTimeout(() => {
    for (const worker of workers) worker.kill("SIGKILL");
  }, STOP_TIMEOUT_MS).unref();
}

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    if (stopRequested) return;
    stopRequested = true;
    stopWorkers();
  });
}

const firstExit = await Promise.race(workers.map((worker) => worker.exited));
if (!stopRequested) {
  console.error(`a worker exited with status ${firstExit}; stopping the other one`);
  stopWorkers();
}
const requested = stopRequested;
await Promise.all(workers.map((worker) => worker.exited));
process.exit(requested ? 0 : firstExit || 1);
