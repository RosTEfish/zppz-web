import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { extname, resolve } from "node:path";
import sharp, { type Sharp } from "sharp";
import { getSettings, repoRoot } from "../../core/config.ts";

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

export async function ensureCoverThumbnail(coverFile: string): Promise<string | null> {
  const thumb = coverFile.replace(/(\.[^.]+)$/, ".thumb.webp");
  if (existsSync(thumb)) return thumb;
  try {
    await sharp(coverFile).resize(640, 640, { fit: "inside", withoutEnlargement: true }).webp({ quality: 80 }).toFile(thumb);
    return thumb;
  } catch {
    return null;
  }
}
