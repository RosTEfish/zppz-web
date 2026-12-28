import { describe, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { ensureCoverThumbnail } from "../src/modules/assets/sync.ts";
import { MAX_IMAGE_PIXELS } from "../src/modules/guessGame/importer.ts";

describe("cover thumbnails", () => {
  test("CMYK JPEG thumbnails follow Pillow's RGB conversion", async () => {
    const directory = mkdtempSync(join(tmpdir(), "zppz-thumb-"));
    const cover = join(directory, "cmyk.jpg");
    copyFileSync(join(import.meta.dir, "fixtures/cmyk-cover.jpg"), cover);
    const thumb = await ensureCoverThumbnail(cover);
    expect(thumb).toBeTruthy();
    const { data, info } = await sharp(thumb!).raw().toBuffer({ resolveWithObject: true });
    expect(info.width).toBe(64);
    expect(info.height).toBe(48);
    // Pillow converts this CMYK JPEG to about (235, 69, 51).
    expect(Math.abs(data[0]! - 235)).toBeLessThanOrEqual(4);
    expect(Math.abs(data[1]! - 69)).toBeLessThanOrEqual(4);
    expect(Math.abs(data[2]! - 51)).toBeLessThanOrEqual(4);
  });

  test("covers above the upload pixel warning still get a thumbnail, matching Pillow", async () => {
    const directory = mkdtempSync(join(tmpdir(), "zppz-thumb-"));
    const cover = join(directory, "over-warning.png");
    const width = 9450;
    const height = 9470;
    expect(width * height).toBeGreaterThan(MAX_IMAGE_PIXELS);
    expect(width * height).toBeLessThanOrEqual(MAX_IMAGE_PIXELS * 2);
    await sharp({
      create: { width, height, channels: 3, background: { r: 10, g: 20, b: 30 } },
    })
      .png()
      .toFile(cover);
    const thumb = await ensureCoverThumbnail(cover);
    expect(thumb).toBeTruthy();
    const meta = await sharp(thumb!).metadata();
    expect(Math.max(meta.width ?? 0, meta.height ?? 0)).toBeLessThanOrEqual(640);
  }, 30_000);

  test("covers above twice the pixel limit fail the way Pillow does", async () => {
    const directory = mkdtempSync(join(tmpdir(), "zppz-thumb-"));
    const cover = join(directory, "bomb.png");
    const edge = 13380;
    expect(edge * edge).toBeGreaterThan(MAX_IMAGE_PIXELS * 2);
    await sharp({
      create: { width: edge, height: edge, channels: 3, background: { r: 1, g: 2, b: 3 } },
    })
      .png()
      .toFile(cover);
    await expect(ensureCoverThumbnail(cover)).rejects.toThrow(/pixel limit/);
    expect(readFileSync(cover).byteLength).toBeGreaterThan(0);
  }, 30_000);
});
