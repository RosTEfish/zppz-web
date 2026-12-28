import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Subprocess } from "bun";
import type { Database } from "bun:sqlite";
import { connect } from "node:net";
import { join } from "node:path";
import { getRow } from "../src/db/client.ts";
import { closeEventStreams, openStreamCount } from "../src/modules/realtime/stream.ts";
import { pruneDomainEvents, recordSources } from "../src/modules/realtime/outbox.ts";
import { call, register, setup, teardown, type App } from "./helpers.ts";

let app: App;
let db: Database;
const started: Subprocess[] = [];
// Another test file caps the number of polls for the whole process.
const maxPolls = process.env.SSE_MAX_POLLS;

beforeEach(async () => {
  delete process.env.SSE_MAX_POLLS;
  ({ app, db } = await setup({ SSE_POLL_SECONDS: "0.02", SSE_KEEPALIVE_EVERY: "5" }));
});
afterEach(async () => {
  closeEventStreams();
  for (const child of started.splice(0)) {
    child.kill("SIGKILL");
    await child.exited;
  }
  teardown();
  if (maxPolls !== undefined) process.env.SSE_MAX_POLLS = maxPolls;
});

function start(script: string, env: Record<string, string> = {}): Subprocess<"ignore", "pipe", "pipe"> {
  const child = Bun.spawn([process.execPath, script], { cwd: join(import.meta.dir, ".."), env: { ...process.env, ...env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  started.push(child);
  return child;
}

async function eventually(check: () => boolean | Promise<boolean>): Promise<boolean> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await check()) return true;
    await Bun.sleep(50);
  }
  return false;
}

async function startServer(): Promise<{ server: Subprocess; port: number }> {
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const port = probe.port!;
  await probe.stop(true);
  const server = start("src/server.ts", { HOST: "127.0.0.1", PORT: String(port) });
  expect(await eventually(() => fetch(`http://127.0.0.1:${port}/health`).then((response) => response.ok, () => false))).toBe(true);
  return { server, port };
}

/** Start the supervisor and wait until both workers can handle signals. */
async function startWorkers(env: Record<string, string> = {}): Promise<{ supervisor: Subprocess; workers: number[]; output: () => string }> {
  const supervisor = start("src/workers/supervisor.ts", env);
  let text = "";
  void supervisor.stdout.pipeTo(new WritableStream({ write: (chunk) => void (text += Buffer.from(chunk).toString()) }));
  expect(await eventually(() => text.includes("submission worker started") && text.includes("webhook worker started"))).toBe(true);
  const children = Bun.spawnSync(["pgrep", "-P", String(supervisor.pid)]).stdout.toString();
  const workers = children.trim().split("\n").map(Number);
  expect(workers.length).toBe(2);
  return { supervisor, workers, output: () => text };
}

describe("event streams", () => {
  test("a client that disconnects ends its stream", async () => {
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch: (request) => app.handle(request) });
    try {
      const client = new AbortController();
      const response = await fetch(`${server.url}api/v1/events`, { signal: client.signal });
      const reader = response.body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toStartWith("retry: 5000");
      expect(openStreamCount()).toBe(1);
      client.abort();
      expect(await eventually(() => openStreamCount() === 0)).toBe(true);
    } finally {
      await server.stop(true);
    }
  });

  test("a deactivated account is disconnected at the next session check", async () => {
    const cookie = await register(app, "p1");
    const response = await call(app, "GET", "/api/v1/events", { cookie });
    expect(openStreamCount()).toBe(1);
    db.query("UPDATE users SET is_active = 0 WHERE user_code = 'p1'").run();
    expect(await response.text()).toStartWith("retry: 5000");
    expect(openStreamCount()).toBe(0);
  });

  test("pruning keeps the newest events", () => {
    db.query("DELETE FROM domain_events").run();
    expect(pruneDomainEvents(db)).toBe(0);
    for (let index = 0; index < 7; index += 1) recordSources(db, "guess.state", ["GuessVote"]);
    const newest = Number(getRow(db, "SELECT MAX(id) AS id FROM domain_events")!.id);
    expect(pruneDomainEvents(db, 3)).toBe(4);
    expect(getRow(db, "SELECT MIN(id) AS oldest, MAX(id) AS newest FROM domain_events")).toEqual({ oldest: newest - 2, newest });
  });
});

describe("stopping", () => {
  test("the server closes event streams, finishes running requests and exits", async () => {
    const { server, port } = await startServer();
    const events = await fetch(`http://127.0.0.1:${port}/api/v1/events`);
    const body = JSON.stringify({ user_code: "nobody", password: "secret1" });
    const socket = connect(port, "127.0.0.1");
    let answer = "";
    socket.on("data", (chunk) => (answer += chunk.toString()));
    const closed = new Promise<void>((resolve) => socket.on("close", () => resolve()));
    socket.write(`POST /api/v1/auth/login HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body.slice(0, 10)}`);
    await Bun.sleep(200);

    server.kill("SIGTERM");
    expect(await events.text()).toStartWith("retry: 5000");
    await Bun.sleep(200);
    socket.write(body.slice(10));
    await closed;
    expect(answer).toStartWith("HTTP/1.1 401");
    expect(await server.exited).toBe(0);
  }, 20_000);

  test("the supervisor stops both workers and reports a clean exit", async () => {
    const { supervisor, workers, output } = await startWorkers();
    supervisor.kill("SIGTERM");
    expect(await supervisor.exited).toBe(0);
    for (const pid of workers) expect(() => process.kill(pid, 0)).toThrow();
    expect(await eventually(() => output().includes("submission worker stopped") && output().includes("webhook worker stopped"))).toBe(true);
  }, 20_000);

  test("a crashed worker stops the other one and fails the supervisor", async () => {
    const { supervisor, workers } = await startWorkers();
    process.kill(workers[0]!, "SIGKILL");
    expect(await supervisor.exited).not.toBe(0);
    expect(() => process.kill(workers[1]!, 0)).toThrow();
  }, 20_000);

  test("a worker that does not stop in time is killed", async () => {
    const { supervisor, workers } = await startWorkers({ WORKER_STOP_TIMEOUT_MS: "500" });
    process.kill(workers[0]!, "SIGSTOP");
    supervisor.kill("SIGTERM");
    expect(await supervisor.exited).toBe(0);
    expect(() => process.kill(workers[0]!, 0)).toThrow();
  }, 20_000);
});
