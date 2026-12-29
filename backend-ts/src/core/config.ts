import { existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { ARCHIVE_UPLOAD_EXTENSIONS as SHARED_ARCHIVE_UPLOAD_EXTENSIONS, DEFAULT_MAX_UPLOAD_MB } from "../../../shared/contracts.ts";

const ARCHIVE_UPLOAD_EXTENSIONS = new Set<string>(SHARED_ARCHIVE_UPLOAD_EXTENSIONS);
const TRUE_VALUES = new Set(["1", "true", "yes", "on"]);
export const DEV_SECRET_DEFAULTS = new Set(["dev-only-secret-key-do-not-use-in-production"]);

function loadParentDotEnv(): void {
  // Bun already loads `.env` from the process working directory. When the app is
  // started from backend-ts, a repository-root `.env` is otherwise invisible.
  if (existsSync(resolve(process.cwd(), ".env"))) return;
  const path = resolve(process.cwd(), "../.env");
  if (!existsSync(path)) return;
  process.loadEnvFile(path);
}

loadParentDotEnv();

function env(name: string, fallback = ""): string {
  return (process.env[name] ?? fallback).trim();
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw == null || raw.trim() === "") return fallback;
  const text = raw.trim();
  if (!/^-?\d+$/.test(text)) throw new Error(`${name} must be an integer, got ${JSON.stringify(raw)}`);
  const value = Number(text);
  if (!Number.isSafeInteger(value)) throw new Error(`${name} is outside the safe integer range: ${raw}`);
  return value;
}

function envFloat(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw == null || raw.trim() === "") return fallback;
  const value = Number(raw.trim());
  if (!Number.isFinite(value)) throw new Error(`${name} must be a number, got ${JSON.stringify(raw)}`);
  return value;
}

export function resolveSecureCookies(): boolean {
  const raw = process.env.SECURE_COOKIES;
  if (raw != null && raw.trim() !== "") return TRUE_VALUES.has(raw.trim().toLowerCase());
  return env("PUBLIC_BASE_URL", "http://localhost:8000").toLowerCase().startsWith("https://");
}

function parseAllowedExtensions(value: string | undefined): Set<string> {
  if (!value) return new Set();
  return new Set(
    value
      .replaceAll(";", ",")
      .replaceAll("，", ",")
      .replaceAll("、", ",")
      .split(",")
      .map((item) => item.trim().toLowerCase().replace(/^\./, ""))
      .filter(Boolean),
  );
}

export type Settings = {
  appName: string;
  apiPrefix: string;
  databaseUrl: string;
  sqlitePath: string;
  slowRequestMs: number;
  publicBaseUrl: string;
  webhookScanIntervalSeconds: number;
  webhookAssetUrlTtlSeconds: number;
  webhookAssetRetentionDays: number;
  secretKey: string;
  webhookSigningMasterKey: string;
  sessionCookieName: string;
  sessionExpireHours: number;
  corsOrigins: string[];
  dataDir: string;
  uploadsDir: string;
  assetsDir: string;
  maxUploadMb: number;
  objectStorageBackend: string;
  r2AccountId: string;
  r2BucketName: string;
  r2AccessKeyId: string;
  r2SecretAccessKey: string;
  r2UploadUrlTtlSeconds: number;
  r2DownloadUrlTtlSeconds: number;
  uploadIntentTtlSeconds: number;
  previewEnabled: boolean;
  previewPlayerUrl: string;
  previewPlayerOrigin: string;
  previewRendererUrl: string;
  previewUrlTtlSeconds: number;
  previewBackfillPollSeconds: number;
  allowedExtensions: Set<string>;
  adminSeedCode: string;
  adminSeedPassword: string;
  banExternalProvider: string;
  banExternalApiUrl: string;
  banExternalApiKey: string;
  banExternalTimeoutMs: number;
  banExternalCacheTtlSeconds: number;
  secureCookies: boolean;
  sentryDsn: string;
  sentryEnvironment: string;
  sentryRelease: string;
  metricsToken: string;
  trustedProxies: string;
  r2Endpoint: string;
};

function sqlitePathFromUrl(url: string): string {
  if (url === "sqlite:///:memory:" || url.endsWith(":memory:")) return ":memory:";
  if (url.startsWith("sqlite:///")) return url.slice("sqlite:///".length);
  if (url.startsWith("sqlite://")) return url.slice("sqlite://".length);
  return url;
}

let cached: Settings | null = null;

export function resetSettingsCache(): void {
  cached = null;
}

export function getSettings(): Settings {
  if (cached) return cached;
  const dataDir = resolve(env("DATA_DIR", "/data"));
  const configured = parseAllowedExtensions(process.env.ALLOWED_EXTENSIONS);
  const allowed = new Set([...configured].filter((item) => ARCHIVE_UPLOAD_EXTENSIONS.has(item)));
  const secretKey = env("SECRET_KEY") || "dev-only-secret-key-do-not-use-in-production";
  const databaseUrl = env("DATABASE_URL", "sqlite:///./zppz_v2.db");
  const settings: Settings = {
    appName: "ZPPZ-web",
    apiPrefix: "/api/v1",
    databaseUrl,
    sqlitePath: sqlitePathFromUrl(databaseUrl),
    slowRequestMs: envInt("SLOW_REQUEST_MS", 500),
    publicBaseUrl: env("PUBLIC_BASE_URL", "http://localhost:8000").replace(/\/$/, ""),
    webhookScanIntervalSeconds: envFloat("WEBHOOK_SCAN_INTERVAL_SECONDS", 2),
    webhookAssetUrlTtlSeconds: envInt("WEBHOOK_ASSET_URL_TTL_SECONDS", 604800),
    webhookAssetRetentionDays: envInt("WEBHOOK_ASSET_RETENTION_DAYS", 30),
    secretKey,
    webhookSigningMasterKey: env("WEBHOOK_SIGNING_MASTER_KEY") || secretKey,
    sessionCookieName: env("SESSION_COOKIE_NAME", "zppz_session"),
    sessionExpireHours: envInt("SESSION_EXPIRE_HOURS", 168),
    corsOrigins: env(
      "CORS_ORIGINS",
      "http://localhost:3000,http://127.0.0.1:3000,http://localhost:4173,http://127.0.0.1:4173",
    )
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean),
    dataDir,
    uploadsDir: resolve(dataDir, "uploads"),
    assetsDir: resolve(dataDir, "assets"),
    maxUploadMb: envInt("MAX_UPLOAD_MB", DEFAULT_MAX_UPLOAD_MB),
    objectStorageBackend: env("OBJECT_STORAGE_BACKEND", "local").toLowerCase(),
    r2AccountId: env("R2_ACCOUNT_ID"),
    r2BucketName: env("R2_BUCKET_NAME"),
    r2AccessKeyId: env("R2_ACCESS_KEY_ID"),
    r2SecretAccessKey: env("R2_SECRET_ACCESS_KEY"),
    r2UploadUrlTtlSeconds: envInt("R2_UPLOAD_URL_TTL_SECONDS", 600),
    r2DownloadUrlTtlSeconds: envInt("R2_DOWNLOAD_URL_TTL_SECONDS", 300),
    uploadIntentTtlSeconds: envInt("UPLOAD_INTENT_TTL_SECONDS", 900),
    previewEnabled: TRUE_VALUES.has(env("PREVIEW_ENABLED", "false").toLowerCase()),
    previewPlayerUrl: env("PREVIEW_PLAYER_URL"),
    previewPlayerOrigin: env("PREVIEW_PLAYER_ORIGIN", "http://localhost:4173").replace(/\/$/, ""),
    previewRendererUrl: resolvePreviewRendererUrl(env("PREVIEW_RENDERER_URL"), env("PREVIEW_PLAYER_URL")),
    previewUrlTtlSeconds: envInt("PREVIEW_URL_TTL_SECONDS", 21600),
    previewBackfillPollSeconds: envInt("PREVIEW_BACKFILL_POLL_SECONDS", 2),
    allowedExtensions: allowed.size ? allowed : ARCHIVE_UPLOAD_EXTENSIONS,
    adminSeedCode: env("ADMIN_SEED_CODE", "admin"),
    adminSeedPassword: env("ADMIN_SEED_PASSWORD"),
    banExternalProvider: env("BAN_EXTERNAL_PROVIDER", "disabled"),
    banExternalApiUrl: env("BAN_EXTERNAL_API_URL"),
    banExternalApiKey: env("BAN_EXTERNAL_API_KEY"),
    banExternalTimeoutMs: envInt("BAN_EXTERNAL_TIMEOUT_MS", 2000),
    banExternalCacheTtlSeconds: envInt("BAN_EXTERNAL_CACHE_TTL_SECONDS", 604800),
    secureCookies: resolveSecureCookies(),
    sentryDsn: env("SENTRY_DSN"),
    sentryEnvironment: env("SENTRY_ENVIRONMENT"),
    sentryRelease: env("SENTRY_RELEASE"),
    metricsToken: env("METRICS_TOKEN"),
    trustedProxies: env("TRUSTED_PROXIES") || "127.0.0.1,::1",
    r2Endpoint: `https://${env("R2_ACCOUNT_ID")}.r2.cloudflarestorage.com`,
  };
  cached = settings;
  return settings;
}

/** Create data directories when an entry point actually opens storage. */
export function ensureDataDirs(settings: Settings = getSettings()): void {
  mkdirSync(settings.uploadsDir, { recursive: true });
  for (const folder of ["rules", "banlists", "backgrounds", "guess-covers"]) {
    mkdirSync(resolve(settings.assetsDir, folder), { recursive: true });
  }
}

export function resolvePreviewRendererUrl(rendererUrl: string, playerUrl: string): string {
  if (rendererUrl) return rendererUrl;
  if (playerUrl.endsWith("/sdk/index.mjs")) return `${playerUrl.slice(0, -"/sdk/index.mjs".length)}/renderer/index.html`;
  return "";
}

export function validatePreview(settings = getSettings()): void {
  if (!settings.previewEnabled) return;
  if (!settings.previewPlayerUrl || !settings.previewPlayerOrigin) {
    throw new Error("PREVIEW_PLAYER_URL and PREVIEW_PLAYER_ORIGIN are required when PREVIEW_ENABLED=true");
  }
}

export function validateWebhooks(settings = getSettings()): void {
  if (!settings.publicBaseUrl.startsWith("http://") && !settings.publicBaseUrl.startsWith("https://")) {
    throw new Error("PUBLIC_BASE_URL must be an absolute HTTP(S) URL");
  }
  if (settings.webhookSigningMasterKey.length < 16) {
    throw new Error("WEBHOOK_SIGNING_MASTER_KEY must be at least 16 characters");
  }
}

export function repoRoot(): string {
  return resolve(import.meta.dir, "../../..");
}
