// Build the heading webfont as one common Noto Serif SC 700 subset plus
// unicode-range slices for every remaining glyph in the same chinese-simplified
// file. Pages download the common subset; a slice is fetched only when a
// heading actually uses a character outside that subset.
//
// Production database content is not available in CI or the Docker image
// build, so the common set is regenerated from repository strings, a committed
// snapshot of public archive/event headings, and a broad Latin/kana/punctuation
// repertoire. Characters outside that set still resolve to Noto Serif SC via
// the slices.

import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as fontkit from "fontkit";
import subsetFont from "subset-font";
import wawoff2 from "wawoff2";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SOURCE_WOFF2 = resolve(
  root,
  "node_modules/@fontsource/noto-serif-sc/files/noto-serif-sc-chinese-simplified-700-normal.woff2",
);
const CONTENT_CHARS_PATH = resolve(root, "fonts/heading-content-chars.txt");
const DEFAULT_OUT_DIR = resolve(root, "src/generated/heading-fonts");
const CSS_FILE = "noto-serif-sc.css";
const COMMON_FILE = "noto-serif-sc-700-common.woff2";
const SLICE_TARGET_BYTES = 30 * 1024;
const SOURCE_SCAN_EXTENSIONS = new Set([".ts", ".tsx", ".css", ".html", ".json", ".svg", ".txt", ".md"]);

function addRange(chars, start, end) {
  for (let cp = start; cp <= end; cp += 1) chars.add(String.fromCodePoint(cp));
}

function addText(chars, text) {
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp >= 0x20 && cp !== 0x7f) chars.add(ch);
  }
}

async function walkFiles(dir, files = []) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "generated" || entry.name === "node_modules") continue;
      await walkFiles(path, files);
    } else {
      files.push(path);
    }
  }
  return files;
}

export function toUnicodeRange(codepoints) {
  const sorted = [...new Set(codepoints)].sort((left, right) => left - right);
  if (!sorted.length) return "";
  const parts = [];
  let start = sorted[0];
  let prev = sorted[0];
  const hex = (cp) => cp.toString(16).toUpperCase();
  for (let index = 1; index <= sorted.length; index += 1) {
    const cp = sorted[index];
    if (cp === prev + 1) {
      prev = cp;
      continue;
    }
    parts.push(start === prev ? `U+${hex(start)}` : `U+${hex(start)}-${hex(prev)}`);
    start = cp;
    prev = cp;
  }
  return parts.join(",");
}

export async function collectCommonCharacters({
  sourceRoot = resolve(root, "src"),
  extraFiles = [resolve(root, "index.html")],
  contentCharsPath = CONTENT_CHARS_PATH,
} = {}) {
  const chars = new Set();
  addRange(chars, 0x20, 0x7e);
  addRange(chars, 0xa0, 0xff);
  addRange(chars, 0x2000, 0x206f);
  addRange(chars, 0x3000, 0x303f);
  addRange(chars, 0x3040, 0x309f);
  addRange(chars, 0x30a0, 0x30ff);
  addRange(chars, 0x31f0, 0x31ff);
  addRange(chars, 0xff00, 0xffef);

  for (const file of await walkFiles(sourceRoot)) {
    if (!SOURCE_SCAN_EXTENSIONS.has(extname(file))) continue;
    addText(chars, await readFile(file, "utf8"));
  }
  for (const file of extraFiles) {
    addText(chars, await readFile(file, "utf8"));
  }
  addText(chars, await readFile(contentCharsPath, "utf8"));
  return chars;
}

function fontFace({ file, unicodeRange }) {
  return [
    "@font-face {",
    '  font-family: "Noto Serif SC";',
    "  font-style: normal;",
    "  font-weight: 700;",
    "  font-display: swap;",
    `  src: url("./${file}") format("woff2");`,
    `  unicode-range: ${unicodeRange};`,
    "}",
  ].join("\n");
}

async function subsetToWoff2(ttf, codepoints) {
  const text = codepoints.map((cp) => String.fromCodePoint(cp)).join("");
  return Buffer.from(await subsetFont(ttf, text, { targetFormat: "woff2" }));
}

async function packSlices(ttf, codepoints, targetBytes) {
  const slices = [];
  let index = 0;
  while (index < codepoints.length) {
    let count = Math.min(48, codepoints.length - index);
    let bestCount = 0;
    let bestBuffer = null;
    while (index + count <= codepoints.length) {
      const buffer = await subsetToWoff2(ttf, codepoints.slice(index, index + count));
      if (buffer.byteLength > targetBytes && bestCount > 0) break;
      bestCount = count;
      bestBuffer = buffer;
      if (buffer.byteLength >= targetBytes * 0.85 || index + count === codepoints.length) break;
      const next = Math.min(codepoints.length - index, Math.ceil(count * 1.45));
      if (next === count) break;
      count = next;
    }
    if (!bestBuffer) {
      bestCount = 1;
      bestBuffer = await subsetToWoff2(ttf, codepoints.slice(index, index + 1));
    }
    slices.push({
      codepoints: codepoints.slice(index, index + bestCount),
      buffer: bestBuffer,
    });
    index += bestCount;
  }
  return slices;
}

async function hashInputs(commonChars) {
  const hash = createHash("sha256");
  hash.update(await readFile(SOURCE_WOFF2));
  hash.update([...commonChars].sort().join(""));
  hash.update(await readFile(fileURLToPath(import.meta.url)));
  return hash.digest("hex");
}

export async function generateHeadingFonts({
  outDir = DEFAULT_OUT_DIR,
  force = false,
} = {}) {
  const requested = await collectCommonCharacters();
  const inputHash = await hashInputs(requested);
  const stampPath = join(outDir, ".stamp");
  if (!force) {
    try {
      const stamp = (await readFile(stampPath, "utf8")).trim();
      const cssStat = await stat(join(outDir, CSS_FILE));
      if (stamp === inputHash && cssStat.size > 0) {
        const css = await readFile(join(outDir, CSS_FILE), "utf8");
        const sliceCount = [...css.matchAll(/noto-serif-sc-700-slice-/g)].length;
        const commonBytes = (await stat(join(outDir, COMMON_FILE))).size;
        return {
          skipped: true,
          outDir,
          commonBytes,
          sliceCount,
          commonCharacters: requested.size,
          inputHash,
        };
      }
    } catch {
      // Cache miss: regenerate.
    }
  }

  const sourceWoff2 = await readFile(SOURCE_WOFF2);
  const ttf = Buffer.from(await wawoff2.decompress(Uint8Array.from(sourceWoff2)));
  const font = fontkit.create(ttf);
  const cmap = new Set(font.characterSet);

  const commonCodepoints = [...requested]
    .map((ch) => ch.codePointAt(0))
    .filter((cp) => cmap.has(cp))
    .sort((left, right) => left - right);
  const commonSet = new Set(commonCodepoints);
  const remaining = [...cmap]
    .filter((cp) => cp >= 0x20 && !commonSet.has(cp))
    .sort((left, right) => left - right);

  const commonBuffer = await subsetToWoff2(ttf, commonCodepoints);
  const slices = await packSlices(ttf, remaining, SLICE_TARGET_BYTES);

  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  await writeFile(join(outDir, COMMON_FILE), commonBuffer);

  const cssParts = [
    "/* Generated by frontend/scripts/generate-heading-fonts.mjs. Do not edit. */",
    fontFace({ file: COMMON_FILE, unicodeRange: toUnicodeRange(commonCodepoints) }),
  ];
  for (const [sliceIndex, slice] of slices.entries()) {
    const file = `noto-serif-sc-700-slice-${String(sliceIndex).padStart(2, "0")}.woff2`;
    await writeFile(join(outDir, file), slice.buffer);
    cssParts.push(fontFace({ file, unicodeRange: toUnicodeRange(slice.codepoints) }));
  }
  await writeFile(join(outDir, CSS_FILE), `${cssParts.join("\n\n")}\n`);
  await writeFile(stampPath, `${inputHash}\n`);

  const sliceSizes = slices.map((slice) => slice.buffer.byteLength);
  return {
    skipped: false,
    outDir,
    commonBytes: commonBuffer.byteLength,
    commonCharacters: commonCodepoints.length,
    sliceCount: slices.length,
    sliceBytes: sliceSizes.reduce((sum, size) => sum + size, 0),
    sliceMinBytes: Math.min(...sliceSizes),
    sliceMaxBytes: Math.max(...sliceSizes),
    inputHash,
  };
}

const invokedDirectly = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) {
  const outFlag = process.argv.indexOf("--out");
  const outDir = outFlag >= 0 ? resolve(process.argv[outFlag + 1]) : DEFAULT_OUT_DIR;
  const result = await generateHeadingFonts({ outDir, force: process.argv.includes("--force") });
  const action = result.skipped ? "reused cached" : "generated";
  console.log(
    `${action} heading fonts in ${result.outDir}: common ${result.commonCharacters} chars / `
    + `${result.commonBytes} bytes, ${result.sliceCount} slices`,
  );
}
