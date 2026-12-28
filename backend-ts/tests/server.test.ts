import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { setup, teardown } from "./helpers.ts";

afterEach(teardown);

test("the server entry point starts and answers health checks", async () => {
  await setup();
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const port = probe.port!;
  await probe.stop(true);
  const server = Bun.spawn([process.execPath, "src/server.ts"], {
    cwd: join(import.meta.dir, ".."),
    env: { ...process.env, HOST: "127.0.0.1", PORT: String(port) },
    stdout: "ignore",
    stderr: "inherit",
  });
  try {
    let response: Response | null = null;
    for (let attempt = 0; attempt < 100 && !response && server.exitCode === null; attempt += 1) {
      response = await fetch(`http://127.0.0.1:${port}/health`).catch(() => null);
      if (!response) await Bun.sleep(100);
    }
    expect(response?.status).toBe(200);
    expect(await response!.json()).toEqual({ status: "ok" });
  } finally {
    server.kill();
    await server.exited;
  }
}, 15_000);
