import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import jpeg from "jpeg-js";
import sharp, { type Sharp } from "sharp";
import { getSettings, repoRoot } from "../../core/config.ts";
import { MAX_IMAGE_PIXELS } from "../guessGame/importer.ts";

const RASTER_SUFFIXES = new Set([".png", ".jpg", ".jpeg"]);
const BRAND_THUMB_MAX_PX = 128;

function copyIfChanged(source: string, target: string): void {
  mkdirSync(resolve(target, ".."), { recursive: true });
  if (existsSync(target) && readFileSync(source).equals(readFileSync(target))) return;
  copyFileSync(source, target);
}

function purgeStaleRasters(directory: string, stem: string, keep: string): void {
  for (const suffix of [...RASTER_SUFFIXES, ".webp"]) {
    const candidate = resolve(directory, `${stem}${suffix}`);
    if (existsSync(candidate) && resolve(candidate) !== resolve(keep)) unlinkSync(candidate);
  }
}

function isSquareRole(stem: string): boolean {
  const lowered = stem.toLowerCase();
  return lowered === "square" || lowered.endsWith("_square");
}

async function writeWebp(image: Sharp, target: string, quality = 82): Promise<void> {
  const payload = await image.webp({ quality, effort: 6 }).toBuffer();
  if (!(existsSync(target) && readFileSync(target).equals(payload))) writeFileSync(target, payload);
}

async function writeBrandThumb(source: string, directory: string, stem: string): Promise<void> {
  if (!isSquareRole(stem)) return;
  const thumb = sharp(source).resize(BRAND_THUMB_MAX_PX, BRAND_THUMB_MAX_PX, { fit: "inside", withoutEnlargement: true });
  await writeWebp(thumb, resolve(directory, `${stem}.thumb.webp`), 80);
}

export async function syncBackgroundFile(source: string): Promise<void> {
  const directory = resolve(getSettings().assetsDir, "backgrounds");
  mkdirSync(directory, { recursive: true });
  const suffix = extname(source).toLowerCase();
  const stem = source.split("/").at(-1)!.replace(/\.[^.]+$/, "");
  if (stem.toLowerCase().includes(".thumb")) return;
  if (RASTER_SUFFIXES.has(suffix)) {
    const target = resolve(directory, `${stem}.webp`);
    await writeWebp(sharp(source), target);
    purgeStaleRasters(directory, stem, target);
    await writeBrandThumb(source, directory, stem);
    return;
  }
  const target = resolve(directory, source.split("/").at(-1)!);
  copyIfChanged(source, target);
  if (suffix === ".webp") {
    purgeStaleRasters(directory, stem, target);
    await writeBrandThumb(source, directory, stem);
  }
}

export async function syncBundledAssets(): Promise<void> {
  const root = repoRoot();
  for (const [sourceDir, target] of [
    [resolve(root, "ruleDetail"), "rules"],
    [resolve(root, "banlist"), "banlists"],
    [resolve(root, "bg"), "backgrounds"],
  ] as const) {
    if (!existsSync(sourceDir)) continue;
    for (const name of readdirSync(sourceDir).sort()) {
      const file = resolve(sourceDir, name);
      if (!statSync(file).isFile()) continue;
      if (target === "backgrounds") await syncBackgroundFile(file);
      else copyIfChanged(file, resolve(getSettings().assetsDir, target, name));
    }
  }
}

const COVER_PREFIX = "/api/v1/assets/guess-covers/";
/** Pillow raises DecompressionBombError only above twice MAX_IMAGE_PIXELS. */
const MAX_THUMBNAIL_INPUT_PIXELS = MAX_IMAGE_PIXELS * 2;

async function openCoverForThumbnail(coverFile: string): Promise<Sharp> {
  const raw = readFileSync(coverFile);
  const image = sharp(raw, { limitInputPixels: MAX_THUMBNAIL_INPUT_PIXELS });
  const meta = await image.metadata();
  const pixels = (meta.width ?? 0) * (meta.height ?? 0);
  if (pixels > MAX_THUMBNAIL_INPUT_PIXELS) {
    throw new Error(`Input image exceeds pixel limit`);
  }
  // libvips converts CMYK JPEG differently from Pillow. jpeg-js matches Pillow's RGB.
  if (meta.format === "jpeg" && meta.space === "cmyk") {
    const decoded = jpeg.decode(raw, {
      useTArray: true,
      formatAsRGBA: false,
      maxResolutionInMP: Math.ceil(MAX_THUMBNAIL_INPUT_PIXELS / 1_000_000) + 1,
      maxMemoryUsageInMB: 1024,
    });
    return sharp(decoded.data, { raw: { width: decoded.width, height: decoded.height, channels: 3 } });
  }
  return image;
}

export function coverThumbnailPath(coverFile: string): string {
  return join(dirname(coverFile), `${basename(coverFile, extname(coverFile))}.thumb.webp`);
}

export async function ensureCoverThumbnail(coverFile: string): Promise<string | null> {
  if (!existsSync(coverFile)) return null;
  const thumb = coverThumbnailPath(coverFile);
  if (existsSync(thumb) && statSync(thumb).mtimeMs >= statSync(coverFile).mtimeMs) return thumb;
  const temporary = join(dirname(coverFile), `.${crypto.randomUUID()}.tmp`);
  try {
    const image = await openCoverForThumbnail(coverFile);
    await image
      .toColourspace("srgb")
      .removeAlpha()
      .resize(640, 640, { fit: "inside", withoutEnlargement: true, kernel: "lanczos3" })
      .webp({ quality: 80, effort: 4 })
      .toFile(temporary);
    renameSync(temporary, thumb);
    return thumb;
  } catch (error) {
    if (error instanceof Error && error.message.includes("pixel limit")) throw error;
    return null;
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function deleteCoverPaths(coverPaths: Iterable<string>): void {
  for (const coverPath of coverPaths) {
    if (!coverPath.startsWith(COVER_PREFIX)) continue;
    const file = join(getSettings().assetsDir, "guess-covers", basename(coverPath.slice(COVER_PREFIX.length)));
    try {
      rmSync(file, { force: true });
      rmSync(coverThumbnailPath(file), { force: true });
    } catch {
      // Cleanup is best-effort.
    }
  }
}
