import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

import {
  collectCommonCharacters,
  toUnicodeRange,
} from "./generate-heading-fonts.mjs";

const execFileAsync = promisify(execFile);

function parseUnicodeRange(face) {
  const match = face.match(/unicode-range:\s*([^;]+);/);
  const points = new Set();
  if (!match) return points;
  for (const part of match[1].split(",")) {
    const range = part.trim().replace(/^U\+/i, "");
    const [startText, endText] = range.split("-");
    const start = Number.parseInt(startText, 16);
    const end = endText ? Number.parseInt(endText, 16) : start;
    for (let cp = start; cp <= end; cp += 1) points.add(cp);
  }
  return points;
}

describe("heading font subset helpers", () => {
  it("compacts consecutive code points into a unicode-range", () => {
    expect(toUnicodeRange([0x41, 0x42, 0x43, 0x4e00])).toBe("U+41-43,U+4E00");
  });

  it("collects UI strings, content snapshot, kana, punctuation and Latin", async () => {
    const chars = await collectCommonCharacters();
    expect(chars.has("这")).toBe(true);
    expect(chars.has("谱")).toBe(true);
    expect(chars.has("あ")).toBe(true);
    expect(chars.has("ア")).toBe(true);
    expect(chars.has("，")).toBe(true);
    expect(chars.has("A")).toBe(true);
    expect(chars.has("秧")).toBe(true);
  });
});

describe("heading font generation", () => {
  it("emits a common subset with an exact unicode-range and leftover slices", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "zppz-heading-fonts-"));
    try {
      // wawoff2's wasm bindings fail under jsdom, so generate through the same
      // Node CLI that `npm run build` uses.
      await execFileAsync(process.execPath, [
        "scripts/generate-heading-fonts.mjs",
        "--out",
        outDir,
        "--force",
      ], { cwd: join(import.meta.dirname, "..") });
      const commonBytes = (await readFile(join(outDir, "noto-serif-sc-700-common.woff2"))).byteLength;
      const sliceFiles = (await readFile(join(outDir, "noto-serif-sc.css"), "utf8")).match(/noto-serif-sc-700-slice-/g) ?? [];
      expect(commonBytes).toBeGreaterThan(50_000);
      expect(commonBytes).toBeLessThan(350_000);
      expect(sliceFiles.length).toBeGreaterThan(20);

      const css = await readFile(join(outDir, "noto-serif-sc.css"), "utf8");
      expect(css).toContain('font-family: "Noto Serif SC"');
      expect(css).toContain("font-weight: 700");
      expect(css).toContain("font-display: swap");
      expect(css).not.toContain("local(");
      expect(css).toMatch(/noto-serif-sc-700-common\.woff2/);

      const faces = [...css.matchAll(/@font-face\s*\{[^}]+\}/g)].map((match) => match[0]);
      expect(faces.length).toBe(sliceFiles.length + 1);
      for (const face of faces) {
        expect(face).toMatch(/unicode-range:\s*U\+/);
        expect(face).toContain('font-family: "Noto Serif SC"');
        expect(face).toContain("font-weight: 700");
        expect(face).toContain("font-display: swap");
      }

      const commonFace = faces.find((face) => face.includes("noto-serif-sc-700-common.woff2"));
      expect(commonFace).toBeTruthy();
      const commonPoints = parseUnicodeRange(commonFace);
      expect(commonPoints.has(0x8fd9)).toBe(true); // 这
      expect(commonPoints.has(0x9f98)).toBe(false); // 龘 stays on a slice

      const rareFace = faces.find((face) => parseUnicodeRange(face).has(0x9f98));
      expect(rareFace).toBeTruthy();
      expect(rareFace).not.toContain("noto-serif-sc-700-common.woff2");
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  }, 120_000);
});
