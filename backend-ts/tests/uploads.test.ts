import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { getRow } from "../src/db/client.ts";
import { cleanupExpiredUploadIntents, processNextJob } from "../src/modules/submissions/processing.ts";
import { addSong, call, chartZip, createIntent, loginAdmin, register, setPhase, setup, teardown, uploadThroughIntent, useFakeR2 } from "./helpers.ts";

afterEach(teardown);

async function participant(env: Record<string, string> = {}) {
  const context = await setup(env);
  const cookie = await register(context.app, "uploader");
  const songId = await addSong(context.app, cookie, "Upload Song");
  setPhase(context.db, "submission_1");
  return { ...context, cookie, songId };
}

async function silenced<T>(run: () => Promise<T>): Promise<T> {
  const spy = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    return await run();
  } finally {
    spy.mockRestore();
  }
}

describe("upload intents", () => {
  test("a confirmed upload becomes a public submission with every asset", async () => {
    const { app, db, dir, cookie, songId } = await participant();
    const { intent, job } = await uploadThroughIntent(app, cookie, await chartZip("A=B", { video: true, readme: true }), { song_id: songId });
    expect(job).toMatchObject({ intent_id: intent.id, status: "queued", stage: "uploaded", file_name: "chart.zip", source_song_id: songId, submission: null });
    expect(job.message).toBeTruthy();
    expect(job.file_size).toBeGreaterThan(0);

    expect(await processNextJob()).toBe(true);
    expect(await processNextJob()).toBe(false);

    const status = (await (await call(app, "GET", `/api/v1/submissions/upload-intents/${intent.id}/status`, { cookie })).json()) as Record<string, any>;
    expect(status).toMatchObject({ status: "completed", stage: "complete" });
    expect(status.submission).toMatchObject({ has_readme: true, track: "normal", source_kind: "self" });
    // Finished jobs leave the visible list.
    expect(await (await call(app, "GET", "/api/v1/submissions/processing-jobs", { cookie })).json()).toEqual([]);

    const chart = getRow(db, "SELECT * FROM guess_charts WHERE source_submission_id = ?", status.submission.id)!;
    expect(chart).toMatchObject({ title: "A=B", designer: "D=signer", is_self_selected: 1, source_submission_type: "normal" });
    const row = getRow(db, "SELECT * FROM submissions WHERE id = ?", status.submission.id)!;
    expect(row).toMatchObject({ public_package_status: "ready", public_storage_path: null });
    expect(getRow(db, "SELECT status, video_status FROM preview_bundles WHERE source_id = ?", row.id)).toEqual({ status: "ready", video_status: "ready" });
    const upload = getRow(db, "SELECT * FROM submission_upload_intents WHERE id = ?", intent.id)!;
    expect(upload.status).toBe("completed");
    expect(existsSync(join(dir, String(upload.object_key)))).toBe(false);
    expect(existsSync(join(dir, String(row.storage_path)))).toBe(true);
  });

  test("metadata is validated before an intent is stored", async () => {
    const { app, db, cookie, songId } = await participant({ MAX_UPLOAD_MB: "1" });
    const payload = Buffer.alloc(10);
    const cases: Array<[Record<string, unknown>, number]> = [
      [{ file_name: "chart.exe" }, 400],
      [{ content_type: "text/plain" }, 422],
      [{ file_size: 2 * 1024 * 1024 }, 413],
      [{ file_size: 0 }, 422],
      [{ file_name: "bad\u0001.zip" }, 422],
      [{ track: "other" }, 422],
      [{ song_id: null }, 422],
      [{ song_id: 99999 }, 404],
    ];
    for (const [fields, status] of cases) {
      expect((await createIntent(app, cookie, payload, { song_id: songId, ...fields })).status).toBe(status);
    }
    expect(getRow(db, "SELECT COUNT(*) AS n FROM submission_upload_intents")!.n).toBe(0);

    setPhase(db, "registration");
    expect((await createIntent(app, cookie, payload, { song_id: songId })).status).toBe(409);
    const audience = await register(app, "watcher", "audience");
    setPhase(db, "submission_1");
    expect((await createIntent(app, audience, payload, { song_id: songId })).status).toBe(403);
  });

  test("another user's song, submission and intent stay out of reach", async () => {
    const { app, db, cookie, songId } = await participant();
    const payload = await chartZip("Mine");
    setPhase(db, "registration");
    const other = await register(app, "intruder");
    setPhase(db, "submission_1");
    const { intent } = await uploadThroughIntent(app, cookie, payload, { song_id: songId });
    await processNextJob();
    const submission = getRow(db, "SELECT id FROM submissions")!;

    expect((await createIntent(app, other, payload, { song_id: songId })).status).toBe(403);
    expect((await createIntent(app, other, payload, { submission_id: submission.id })).status).toBe(404);
    const base = `/api/v1/submissions/upload-intents/${intent.id}`;
    expect((await call(app, "PUT", `${base}/content`, { cookie: other, headers: { "content-type": "application/zip" }, body: "x" })).status).toBe(404);
    expect((await call(app, "POST", `${base}/complete`, { cookie: other })).status).toBe(404);
    expect((await call(app, "GET", `${base}/status`, { cookie: other })).status).toBe(404);
    expect((await call(app, "DELETE", base, { cookie: other })).status).toBe(404);
  });

  test("duplicate uploads, missing content and size mismatches are refused", async () => {
    const { app, cookie, songId } = await participant();
    const payload = await chartZip("Dup");
    const intent = (await (await createIntent(app, cookie, payload, { song_id: songId })).json()) as { id: string; upload_url: string };
    expect((await createIntent(app, cookie, payload, { song_id: songId })).status).toBe(409);

    const complete = `/api/v1/submissions/upload-intents/${intent.id}/complete`;
    expect((await call(app, "POST", complete, { cookie })).status).toBe(409);
    const headers = { "content-type": "application/zip" };
    expect((await call(app, "PUT", intent.upload_url, { cookie, headers, body: new Uint8Array(payload.subarray(1)) })).status).toBe(422);
    expect((await call(app, "PUT", intent.upload_url, { cookie, headers, body: new Uint8Array(Buffer.concat([payload, payload])) })).status).toBe(413);
    expect((await call(app, "PUT", intent.upload_url, { cookie, headers: { "content-type": "text/plain" }, body: new Uint8Array(payload) })).status).toBe(422);
    expect((await call(app, "PUT", intent.upload_url, { cookie, headers, body: new Uint8Array(payload) })).status).toBe(204);

    const first = (await (await call(app, "POST", complete, { cookie })).json()) as { id: string };
    const second = (await (await call(app, "POST", complete, { cookie })).json()) as { id: string };
    expect(second.id).toBe(first.id);
    await processNextJob();
    expect((await createIntent(app, cookie, payload, { song_id: songId })).status).toBe(409);
  });

  test("cancelled and expired intents release the upload", async () => {
    const { app, db, dir, cookie, songId } = await participant();
    const payload = await chartZip("Cancel");
    const start = async () => {
      const intent = (await (await createIntent(app, cookie, payload, { song_id: songId })).json()) as { id: string; upload_url: string };
      await call(app, "PUT", intent.upload_url, { cookie, headers: { "content-type": "application/zip" }, body: new Uint8Array(payload) });
      const key = String(getRow(db, "SELECT object_key FROM submission_upload_intents WHERE id = ?", intent.id)!.object_key);
      expect(existsSync(join(dir, key))).toBe(true);
      return { base: `/api/v1/submissions/upload-intents/${intent.id}`, id: intent.id, path: join(dir, key) };
    };

    const cancelled = await start();
    expect((await call(app, "DELETE", cancelled.base, { cookie })).status).toBe(204);
    expect(existsSync(cancelled.path)).toBe(false);
    expect((await call(app, "POST", `${cancelled.base}/complete`, { cookie })).status).toBe(410);

    const expired = await start();
    db.query("UPDATE submission_upload_intents SET expires_at = '2020-01-01 00:00:00.000000' WHERE id = ?").run(expired.id);
    expect(await cleanupExpiredUploadIntents()).toBe(1);
    expect(existsSync(expired.path)).toBe(false);
    expect((await call(app, "POST", `${expired.base}/complete`, { cookie })).status).toBe(410);
    expect((await createIntent(app, cookie, payload, { song_id: songId })).status).toBe(200);
  });

  test("admin confirmation requires the uploaded file and an admin session", async () => {
    const { app, db, cookie, songId } = await participant();
    await uploadThroughIntent(app, cookie, await chartZip("Before"), { song_id: songId });
    await processNextJob();
    const id = getRow(db, "SELECT id FROM submissions")!.id;
    const admin = await loginAdmin(app);
    const payload = await chartZip("After");
    const json = { file_name: "after.zip", file_size: payload.length, content_type: "application/zip" };
    expect((await call(app, "POST", `/api/v1/admin/submissions/${id}/upload-intents`, { cookie, json })).status).toBe(403);
    const intent = (await (await call(app, "POST", `/api/v1/admin/submissions/${id}/upload-intents`, { cookie: admin, json })).json()) as { id: string; upload_url: string };
    const complete = `/api/v1/admin/submissions/upload-intents/${intent.id}/complete`;
    expect((await call(app, "POST", complete, { cookie: admin })).status).toBe(409);
    await call(app, "PUT", intent.upload_url, { cookie: admin, headers: { "content-type": "application/zip" }, body: new Uint8Array(payload) });
    expect((await call(app, "POST", `/api/v1/submissions/upload-intents/${intent.id}/complete`, { cookie: admin })).status).toBe(404);
    expect((await call(app, "POST", complete, { cookie: admin })).status).toBe(200);
    await processNextJob();
    expect(getRow(db, "SELECT title FROM guess_charts WHERE source_submission_id = ?", id)!.title).toBe("After");
    // The submission still belongs to the participant.
    expect(getRow(db, "SELECT users.user_code FROM submissions JOIN users ON users.id = submissions.user_id")!.user_code).toBe("uploader");
  });

  test("R2 uploads are checked for size and content type", async () => {
    const { app, db, cookie, songId } = await participant();
    const r2 = useFakeR2();
    const payload = await chartZip("R2");
    const attempt = async (data: Buffer, contentType: string) => {
      const intent = (await (await createIntent(app, cookie, payload, { song_id: songId })).json()) as { id: string; upload_url: string };
      const key = new URL(intent.upload_url).pathname.slice(1);
      r2.objects.set(key, { data, contentType });
      const response = await call(app, "POST", `/api/v1/submissions/upload-intents/${intent.id}/complete`, { cookie });
      return { status: response.status, kept: r2.objects.has(key) };
    };
    expect(await attempt(payload.subarray(1), "application/zip")).toEqual({ status: 422, kept: false });
    expect(await attempt(payload, "text/html")).toEqual({ status: 422, kept: false });
    expect(await attempt(payload, "application/zip")).toEqual({ status: 200, kept: true });
    await processNextJob();
    expect(getRow(db, "SELECT status, error_message FROM submission_processing_jobs")).toEqual({ status: "completed", error_message: "" });
    expect([...r2.objects.keys()].some((key) => key.startsWith("pending/"))).toBe(false);
  });
});

describe("submission worker", () => {
  test("a replacement swaps the chart and removes the old files", async () => {
    const { app, db, dir, cookie, songId } = await participant();
    await uploadThroughIntent(app, cookie, await chartZip("Old"), { song_id: songId });
    await processNextJob();
    const before = getRow(db, "SELECT * FROM submissions")!;
    await uploadThroughIntent(app, cookie, await chartZip("New"), { submission_id: before.id, song_id: songId, track: "j" });
    await processNextJob();
    const after = getRow(db, "SELECT * FROM submissions")!;
    expect(after).toMatchObject({ id: before.id, track: "j" });
    expect(after.storage_path).not.toBe(before.storage_path);
    expect(existsSync(join(dir, String(before.storage_path)))).toBe(false);
    expect(db.query("SELECT title, source_submission_type FROM guess_charts").all()).toEqual([{ title: "New", source_submission_type: "j" }]);
    expect(getRow(db, "SELECT COUNT(*) AS n FROM storage_deletions")!.n).toBe(0);
  });

  test("an invalid archive fails once with a safe message and is superseded by the next upload", async () => {
    const { app, db, dir, cookie, songId } = await participant();
    const { job } = await uploadThroughIntent(app, cookie, Buffer.from("definitely not a zip"), { song_id: songId });
    await processNextJob();
    const failed = getRow(db, "SELECT * FROM submission_processing_jobs WHERE id = ?", job.id)!;
    expect(failed).toMatchObject({ status: "failed", error_code: "archive_invalid", attempts: 1 });
    expect(String(failed.error_message)).not.toContain(dir);
    expect(getRow(db, "SELECT COUNT(*) AS n FROM submissions")!.n).toBe(0);
    const listed = (await (await call(app, "GET", "/api/v1/submissions/processing-jobs", { cookie })).json()) as Array<Record<string, unknown>>;
    expect(listed.map((item) => [item.id, item.status, item.message])).toEqual([[job.id, "failed", failed.error_message]]);

    await uploadThroughIntent(app, cookie, await chartZip("Fixed"), { song_id: songId });
    await processNextJob();
    expect(await (await call(app, "GET", "/api/v1/submissions/processing-jobs", { cookie })).json()).toEqual([]);
  });

  test("temporary failures are retried with a delay, then given up", async () => {
    const { app, db, cookie, songId } = await participant();
    const r2 = useFakeR2();
    const { job } = await uploadThroughIntent(app, cookie, await chartZip("Retry"), { song_id: songId }, r2);
    const load = () => getRow(db, "SELECT * FROM submission_processing_jobs WHERE id = ?", job.id)!;
    await silenced(async () => {
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        r2.failNext.add("downloadTo");
        expect(await processNextJob()).toBe(true);
        expect(load()).toMatchObject({ status: "queued", attempts: attempt, error_code: "temporary_processing_error" });
        expect(await processNextJob()).toBe(false);
        db.query("UPDATE submission_processing_jobs SET next_attempt_at = '2020-01-01 00:00:00.000000'").run();
      }
      r2.failNext.add("downloadTo");
      await processNextJob();
    });
    expect(load()).toMatchObject({ status: "failed", attempts: 4, error_code: "processing_failed" });
    expect(String(load().error_message)).not.toContain("simulated");
  });

  test("a failed promotion leaves no submission and the retry succeeds", async () => {
    const { app, db, cookie, songId } = await participant();
    const r2 = useFakeR2();
    await uploadThroughIntent(app, cookie, await chartZip("Promote"), { song_id: songId }, r2);
    r2.failNext.add("putFile");
    await silenced(() => processNextJob());
    expect(getRow(db, "SELECT COUNT(*) AS n FROM submissions")!.n).toBe(0);
    expect([...r2.objects.keys()].filter((key) => !key.startsWith("pending/"))).toEqual([]);
    db.query("UPDATE submission_processing_jobs SET next_attempt_at = NULL").run();
    await processNextJob();
    expect(getRow(db, "SELECT status FROM submission_processing_jobs")!.status).toBe("completed");
  });

  test("an expired lease is picked up again", async () => {
    const { app, db, cookie, songId } = await participant();
    await uploadThroughIntent(app, cookie, await chartZip("Lease"), { song_id: songId });
    db.query("UPDATE submission_processing_jobs SET status = 'processing', attempts = 1, lease_until = '2020-01-01 00:00:00.000000'").run();
    expect(await processNextJob()).toBe(true);
    expect(getRow(db, "SELECT status, attempts FROM submission_processing_jobs")).toEqual({ status: "completed", attempts: 2 });
  });

  test("a resource rebuild finishes instead of staying in processing", async () => {
    const { app, db, cookie, songId } = await participant();
    await uploadThroughIntent(app, cookie, await chartZip("Rebuild"), { song_id: songId });
    await processNextJob();
    const admin = await loginAdmin(app);
    const id = getRow(db, "SELECT id FROM submissions")!.id;
    const path = `/api/v1/admin/submissions/${id}/resources/rebuild`;
    expect((await call(app, "POST", path, { cookie: admin })).status).toBe(409);
    db.query("UPDATE preview_bundles SET status = 'failed'").run();
    const first = (await (await call(app, "POST", path, { cookie: admin })).json()) as { id: string; status: string };
    expect(first.status).toBe("queued");
    expect(await processNextJob()).toBe(true);
    expect(await processNextJob()).toBe(false);
    expect(getRow(db, "SELECT status, stage FROM submission_processing_jobs WHERE id = ?", first.id)).toEqual({ status: "completed", stage: "complete" });
    expect(getRow(db, "SELECT status FROM preview_bundles")!.status).toBe("ready");
    expect(getRow(db, "SELECT public_package_status FROM submissions")!.public_package_status).toBe("ready");
  });

  test("a queued job can be cancelled by its owner only", async () => {
    const { app, db, dir, cookie, songId } = await participant();
    setPhase(db, "registration");
    const other = await register(app, "intruder");
    setPhase(db, "submission_1");
    const { job } = await uploadThroughIntent(app, cookie, await chartZip("Stop"), { song_id: songId });
    const path = `/api/v1/submissions/processing-jobs/${job.id}/cancel`;
    expect((await call(app, "POST", path, { cookie: other })).status).toBe(404);
    const cancelled = await call(app, "POST", path, { cookie });
    expect(cancelled.status).toBe(200);
    expect(((await cancelled.json()) as { status: string }).status).toBe("cancelled");
    expect((await call(app, "POST", path, { cookie })).status).toBe(409);
    expect(await processNextJob()).toBe(false);
    const upload = getRow(db, "SELECT * FROM submission_upload_intents")!;
    expect(upload.status).toBe("cancelled");
    expect(existsSync(join(dir, String(upload.object_key)))).toBe(false);
  });

  test("deleting a submission removes its files, chart and preview", async () => {
    const { app, db, dir, cookie, songId } = await participant();
    await uploadThroughIntent(app, cookie, await chartZip("Delete"), { song_id: songId });
    await processNextJob();
    const row = getRow(db, "SELECT * FROM submissions")!;
    expect((await call(app, "DELETE", `/api/v1/admin/submissions/${row.id}`, { cookie: await loginAdmin(app) })).status).toBe(200);
    for (const table of ["submissions", "guess_charts", "preview_bundles", "storage_deletions"]) {
      expect(getRow(db, `SELECT COUNT(*) AS n FROM ${table}`)!.n).toBe(0);
    }
    expect(existsSync(join(dir, String(row.storage_path)))).toBe(false);
  });
});
