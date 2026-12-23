import { readdir, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";

const root = resolve(import.meta.dirname, "..");
const manifest = JSON.parse(await readFile(resolve(root, "dist/.vite/manifest.json"), "utf8"));
const entry = manifest["index.html"];
if (!entry?.file) throw new Error("Vite manifest does not contain the index entry");

async function sizeOf(file) {
  const path = resolve(root, "dist", file);
  const [bytes, contents] = await Promise.all([stat(path).then((value) => value.size), readFile(path)]);
  return { bytes, gzipBytes: gzipSync(contents).byteLength };
}

function format(bytes) {
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

const entrySize = await sizeOf(entry.file);
const rawLimit = 500 * 1024;
const gzipLimit = 160 * 1024;
if (entrySize.bytes > rawLimit || entrySize.gzipBytes > gzipLimit) {
  throw new Error(
    `Entry bundle ${format(entrySize.bytes)} raw / ${format(entrySize.gzipBytes)} gzip exceeds `
    + `the ${format(rawLimit)} raw / ${format(gzipLimit)} gzip budget`,
  );
}
console.log(`Entry bundle ${format(entrySize.bytes)} raw / ${format(entrySize.gzipBytes)} gzip is within budget`);

const javascriptFiles = [...new Set(Object.values(manifest).map((item) => item.file).filter((file) => file?.endsWith(".js")))];
for (const file of javascriptFiles) {
  const size = await sizeOf(file);
  if (size.bytes > rawLimit || size.gzipBytes > gzipLimit) {
    throw new Error(
      `JavaScript chunk ${file} ${format(size.bytes)} raw / ${format(size.gzipBytes)} gzip exceeds `
      + `the ${format(rawLimit)} raw / ${format(gzipLimit)} gzip budget`,
    );
  }
}

const chunkReport = await Promise.all(
  Object.entries(manifest)
    .filter(([, item]) => item.file?.endsWith(".js") && !item.isEntry)
    .map(async ([source, item]) => ({ source, ...(await sizeOf(item.file)) })),
);
chunkReport.sort((left, right) => right.bytes - left.bytes);
console.log("JavaScript chunk report (raw / gzip):");
for (const chunk of chunkReport) {
  console.log(`  ${chunk.source}: ${format(chunk.bytes)} / ${format(chunk.gzipBytes)}`);
}

async function walk(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...await walk(path));
    else files.push(path);
  }
  return files;
}

const distDir = resolve(root, "dist");
const fontFiles = (await walk(distDir)).filter((file) => /\.(?:woff2|woff)$/i.test(file));
const sansFonts = fontFiles.filter((file) => /noto-sans/i.test(file));
if (sansFonts.length) {
  throw new Error(`Noto Sans webfonts must not be emitted: ${sansFonts.join(", ")}`);
}

const headingWoff2 = [];
for (const file of fontFiles) {
  if (!file.endsWith(".woff2") || !/noto-serif-sc-700-(?:common|slice-)/i.test(file)) continue;
  const contents = await readFile(file);
  headingWoff2.push({ file, bytes: contents.byteLength });
}
const leftoverSingleFile = fontFiles.filter((file) => /chinese-simplified/i.test(file));
if (leftoverSingleFile.length) {
  throw new Error(`The unsplit chinese-simplified heading font must not be emitted: ${leftoverSingleFile.join(", ")}`);
}

const commonFonts = headingWoff2.filter((item) => /noto-serif-sc-700-common/i.test(item.file));
const sliceFonts = headingWoff2.filter((item) => /noto-serif-sc-700-slice-/i.test(item.file));
const commonLimit = 350 * 1024;
const sliceLimit = 48 * 1024;
if (commonFonts.length !== 1 || commonFonts[0].bytes > commonLimit) {
  throw new Error(
    `Heading common subset must be a single Noto Serif SC woff2 within ${format(commonLimit)}; `
    + `found ${commonFonts.length} file(s)`
    + (commonFonts.length ? `, ${format(commonFonts[0].bytes)}` : ""),
  );
}
if (sliceFonts.length < 20) {
  throw new Error(`Heading font slices are missing; found ${sliceFonts.length}`);
}
const oversizedSlices = sliceFonts.filter((item) => item.bytes > sliceLimit);
if (oversizedSlices.length) {
  throw new Error(
    `Heading font slices must stay within ${format(sliceLimit)}: `
    + oversizedSlices.map((item) => `${item.file} ${format(item.bytes)}`).join(", "),
  );
}
console.log(
  `Heading common subset ${format(commonFonts[0].bytes)} with ${sliceFonts.length} slices `
  + `(max ${format(Math.max(...sliceFonts.map((item) => item.bytes)))})`,
);
