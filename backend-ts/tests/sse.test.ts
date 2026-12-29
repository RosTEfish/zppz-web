import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { getRow } from "../src/db/client.ts";
import { closeEventStreams, openStreamCount } from "../src/modules/realtime/stream.ts";
import { recordJobEvent, recordSources } from "../src/modules/realtime/outbox.ts";
import { call, register, setup, teardown, type App } from "./helpers.ts";

// Another test file caps the number of polls for the whole process.
const maxPolls = process.env.SSE_MAX_POLLS;

beforeEach(() => {
  delete process.env.SSE_MAX_POLLS;
});

afterEach(() => {
  closeEventStreams();
  teardown();
  if (maxPolls !== undefined) process.env.SSE_MAX_POLLS = maxPolls;
});

function openStream(app: App, path: string, cookie?: string) {
  let responsePromise: Promise<Response> | null = null;
  const start = async () => {
    responsePromise = call(app, "GET", path, cookie ? { cookie } : {});
    const response = await responsePromise;
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const readUntil = async (predicate: (text: string) => boolean, timeoutMs = 3_000) => {
      const deadline = Date.now() + timeoutMs;
      while (!predicate(buffer)) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error(`SSE timeout; received: ${buffer}`);
        const result = await Promise.race([
          reader.read(),
          Bun.sleep(remaining).then(() => {
            throw new Error("SSE read timeout");
          }),
        ]);
        if (result.done) break;
        buffer += decoder.decode(result.value, { stream: true });
      }
      if (!predicate(buffer)) throw new Error(`SSE stream ended; received: ${buffer}`);
      return buffer;
    };
    return { readUntil, text: () => buffer, cancel: () => reader.cancel() };
  };
  return { start };
}

describe("shared event stream polling", () => {
  test("one poller serves multiple connections with their own cursors and visibility", async () => {
    const { app, db } = await setup({ SSE_POLL_SECONDS: "0.02", SSE_KEEPALIVE_EVERY: "100" });
    const cookie = await register(app, "sse-player");
    const userId = Number(getRow(db, "SELECT id FROM users WHERE user_code = 'sse-player'")!.id);

    const anonymous = await openStream(app, "/api/v1/events?after=0").start();
    const player = await openStream(app, "/api/v1/events?after=0", cookie).start();
    expect(openStreamCount()).toBe(2);

    recordSources(db, "guess.state", ["GuessChart"]);
    recordJobEvent(db, { id: "job-1", status: "queued", stage: "uploaded", user_id: userId });
    recordSources(db, "contest.updated", ["Event"]);

    const publicText = await anonymous.readUntil((text) => text.includes("event: contest.updated"));
    expect(publicText).toContain("retry: 5000");
    expect(publicText).toContain("event: guess.state");
    expect(publicText).toContain("event: contest.updated");
    expect(publicText).not.toContain("submission.job");
    expect(publicText).not.toContain(`"id":${userId}`);

    const playerText = await player.readUntil((text) => text.includes("event: contest.updated") && text.includes("event: submission.job"));
    expect(playerText).toContain("event: guess.state");
    expect(playerText).toContain('"topic":"submission.job"');
    expect(playerText).toContain('"subject_user_id":');
    expect(playerText).toContain("event: contest.updated");

    await anonymous.cancel();
    await player.cancel();
    for (let attempt = 0; attempt < 50 && openStreamCount() > 0; attempt += 1) await Bun.sleep(10);
    expect(openStreamCount()).toBe(0);
  });
});
