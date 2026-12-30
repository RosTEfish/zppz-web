import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expect } from "bun:test";
import type { Database } from "bun:sqlite";
import sharp from "sharp";
import { resetSettingsCache } from "../src/core/config.ts";
import { closeDb, openDatabase, setDb } from "../src/db/client.ts";
import { prepareDatabase } from "../src/db/prepare.ts";
import { createApp } from "../src/http/app.ts";
import { resetLoginAttempts } from "../src/modules/auth/rateLimit.ts";
import { buildZip } from "./zip.ts";
import { resetObjectStore, setObjectStore, type ObjectStore } from "../src/modules/storage/objectStorage.ts";

export type App = ReturnType<typeof createApp>;

export const TRACK_MP3 = Buffer.concat([Buffer.from("FFFB9064", "hex"), Buffer.alloc(413), Buffer.from("FFFB9064", "hex"), Buffer.alloc(413)]);

const BASE_ENV: Record<string, string> = {
  ADMIN_SEED_PASSWORD: "change-me-please",
  ADMIN_SEED_CODE: "admin",
  SECRET_KEY: "test-secret-key-value",
  WEBHOOK_SIGNING_MASTER_KEY: "test-webhook-signing-key",
  OBJECT_STORAGE_BACKEND: "local",
  PREVIEW_ENABLED: "true",
  PREVIEW_PLAYER_URL: "https://preview.example/sdk/index.mjs",
  PREVIEW_PLAYER_ORIGIN: "https://preview.example",
};
let savedEnv: Record<string, string | undefined> = {};

export async function setup(env: Record<string, string> = {}): Promise<{ app: App; db: Database; dir: string }> {
  const dir = mkdtempSync(join(tmpdir(), "zppz-test-"));
  const next = { ...BASE_ENV, ...env, DATA_DIR: dir, DATABASE_URL: `sqlite:///${join(dir, "app.db")}` };
  savedEnv = Object.fromEntries(Object.keys(next).map((name) => [name, process.env[name]]));
  Object.assign(process.env, next);
  resetSettingsCache();
  resetLoginAttempts();
  resetObjectStore();
  const db = openDatabase(join(dir, "app.db"));
  setDb(db);
  await prepareDatabase(db);
  return { app: createApp({ skipSchemaCheck: true }), db, dir };
}

export function teardown(): void {
  closeDb();
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  savedEnv = {};
  resetSettingsCache();
  resetObjectStore();
}

export function setPhase(db: Database, phase: string): void {
  db.query("UPDATE event_settings SET phase_mode = 'manual', manual_phase = ?").run(phase);
}

export async function call(app: App, method: string, path: string, options: { cookie?: string; json?: unknown; body?: BodyInit; headers?: Record<string, string> } = {}): Promise<Response> {
  const headers: Record<string, string> = { ...options.headers };
  if (options.cookie) headers.cookie = options.cookie;
  if (options.json !== undefined) headers["content-type"] = "application/json";
  return app.handle(
    new Request(path.startsWith("http") ? path : `http://localhost${path}`, {
      method,
      headers,
      body: options.json !== undefined ? JSON.stringify(options.json) : options.body,
    }),
  );
}

export async function register(app: App, userCode: string, identity = "participant"): Promise<string> {
  const response = await call(app, "POST", "/api/v1/auth/register", { json: { user_code: userCode, qq_id: "10001", password: "secret1", identity } });
  expect(response.status).toBe(201);
  return (response.headers.get("set-cookie") ?? "").split(";")[0]!;
}

export async function loginAdmin(app: App): Promise<string> {
  const response = await call(app, "POST", "/api/v1/auth/login", { json: { user_code: "admin", password: "change-me-please" } });
  expect(response.status).toBe(200);
  return (response.headers.get("set-cookie") ?? "").split(";")[0]!;
}

export async function addSong(app: App, cookie: string, name: string): Promise<number> {
  const response = await call(app, "POST", "/api/v1/song-pool/me", { cookie, json: { song_name: name, artist: "Artist", song_type: "A" } });
  expect(response.status).toBe(200);
  return ((await response.json()) as { id: number }).id;
}

export async function chartZip(title: string, options: { track?: string; background?: "png" | "webp"; video?: boolean; readme?: boolean; maidata?: string } = {}): Promise<Buffer> {
  const image = sharp({ create: { width: 4, height: 4, channels: 3, background: "#2374d8" } });
  const background = options.background ?? "png";
  const maidata = options.maidata ?? `&title=${title}\n&artist=Artist\n&lv_4=13\n&des4=D=signer\n&inote_4=(120){1},\n`;
  return buildZip([
    { name: "folder/maidata.txt", data: Buffer.from(maidata), stored: false },
    { name: `folder/bg.${background}`, data: await (background === "webp" ? image.webp() : image.png()).toBuffer() },
    { name: `folder/${options.track ?? "track.mp3"}`, data: TRACK_MP3 },
    ...(options.video ? [{ name: "folder/pv.mp4", data: Buffer.from("not a real video") }] : []),
    ...(options.readme ? [{ name: "folder/README.md", data: Buffer.from("notes"), stored: false }] : []),
  ]);
}

export type FakeObjectStore = ObjectStore & { objects: Map<string, { data: Buffer; contentType: string }>; failNext: Set<string> };

/** In-memory object store that behaves like R2: no local paths, direct signed URLs. */
export function useFakeR2(): FakeObjectStore {
  const objects: FakeObjectStore["objects"] = new Map();
  const failNext = new Set<string>();
  const read = (key: string) => {
    const object = objects.get(key);
    if (!object) throw new Error(`NoSuchKey: ${key}`);
    return object;
  };
  const guard = (operation: string) => {
    if (failNext.delete(operation)) throw new Error(`simulated ${operation} failure`);
  };
  const store: FakeObjectStore = {
    backend: "r2",
    objects,
    failNext,
    pathFor: () => {
      throw new Error("R2 objects have no local path");
    },
    async head(key) {
      const object = read(key);
      return { size: object.data.length, contentType: object.contentType };
    },
    async putFile(key, path, contentType) {
      guard("putFile");
      objects.set(key, { data: readFileSync(path), contentType });
    },
    async copy(sourceKey, targetKey, contentType) {
      objects.set(targetKey, { data: read(sourceKey).data, contentType });
    },
    async putBytes(key, data, contentType) {
      objects.set(key, { data: Buffer.from(data as Uint8Array), contentType });
    },
    async getBytes(key) {
      return read(key).data;
    },
    async openStream(key) {
      return new Blob([new Uint8Array(read(key).data)]).stream() as ReadableStream<Uint8Array>;
    },
    async listKeys(prefix) {
      return [...objects.keys()].filter((key) => key.startsWith(prefix)).sort();
    },
    async delete(key) {
      guard("delete");
      objects.delete(key);
    },
    async downloadTo(key, target) {
      guard("downloadTo");
      mkdirSync(dirname(target), { recursive: true });
      await Bun.write(target, new Uint8Array(read(key).data));
    },
    async createUploadUrl(_intentId, _contentType, key) {
      return `https://r2.example/${key}?upload=1`;
    },
    async createDownloadUrl(key, fileName) {
      return `https://r2.example/${key}?name=${encodeURIComponent(fileName)}`;
    },
    async createInlineUrl(key, contentType, expiresIn) {
      return `https://r2.example/${key}?type=${encodeURIComponent(contentType)}&expires=${expiresIn}`;
    },
    async check() {},
  };
  setObjectStore(store);
  return store;
}

export async function createIntent(app: App, cookie: string, payload: Buffer, fields: Record<string, unknown>): Promise<Response> {
  return call(app, "POST", "/api/v1/submissions/upload-intents", {
    cookie,
    json: { file_name: "chart.zip", file_size: payload.length, content_type: "application/zip", track: "normal", ...fields },
  });
}

/** Create an intent, send its bytes and confirm it. Returns the queued job. */
export async function uploadThroughIntent(app: App, cookie: string, payload: Buffer, fields: Record<string, unknown>, r2?: FakeObjectStore) {
  const created = await createIntent(app, cookie, payload, fields);
  expect(created.status).toBe(200);
  const intent = (await created.json()) as { id: string; upload_url: string; headers: Record<string, string> };
  if (r2) {
    r2.objects.set(new URL(intent.upload_url).pathname.slice(1), { data: payload, contentType: intent.headers["Content-Type"]! });
  } else {
    const sent = await call(app, "PUT", intent.upload_url, { cookie, headers: intent.headers, body: new Uint8Array(payload) });
    expect(sent.status).toBe(204);
  }
  const confirmed = await call(app, "POST", `/api/v1/submissions/upload-intents/${intent.id}/complete`, { cookie });
  expect(confirmed.status).toBe(200);
  return { intent, job: (await confirmed.json()) as Record<string, any> };
}

/** Find an emitted frontend asset with the given suffix (tests run after `bun run build`). */
export function frontendAsset(suffix: string): string | null {
  const dir = resolve(import.meta.dir, "../../frontend/dist/assets");
  if (!existsSync(dir)) return null;
  return readdirSync(dir).find((name) => name.endsWith(suffix)) ?? null;
}
