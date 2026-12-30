/**
 * Constants shared by the frontend (browser bundle) and the Bun backend.
 *
 * Keep this module dependency-free and runtime-neutral: it is imported by
 * Vite/Rollup for the browser and by Bun for the server, CLIs, and workers.
 */

/** Default maximum submission archive size in MiB (backend can override with MAX_UPLOAD_MB). */
export const DEFAULT_MAX_UPLOAD_MB = 100;

/** Submission archive content types keyed by lower-case extension. */
export const ARCHIVE_CONTENT_TYPES = {
  ".zip": "application/zip",
  ".7z": "application/x-7z-compressed",
  ".rar": "application/vnd.rar",
} as const;

/** Allowed submission archive extensions without the leading dot. */
export const ARCHIVE_UPLOAD_EXTENSIONS = ["zip", "7z", "rar"] as const;

export const DOWNLOAD_COOKIE_PREFIX = "zppz_download_";
export const DOWNLOAD_CONFIRMATION_SECONDS = 300;

export const RESET_CONFIRMATION = "清除全部数据";
export const ROTATE_CONFIRMATION = "归档并开启新届";

export const TRACK_VALUES = ["normal", "j", "exhibition"] as const;
export type Track = (typeof TRACK_VALUES)[number];

export const USER_IDENTITIES = ["participant", "audience", "guest"] as const;
export type Identity = (typeof USER_IDENTITIES)[number];

export const SONG_POOL_IDENTITIES = ["participant", "audience"] as const;
