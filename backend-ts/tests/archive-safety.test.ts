import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import sharp from "sharp";
import { ArchiveParseError, extractAllArchiveMembers, prepareArchive } from "../src/modules/guessGame/importer.ts";
import { MISSING_SEVENZIP_ERROR, resolveSevenzipBin } from "../src/modules/guessGame/sevenzip.ts";
import { TRACK_MP3 } from "./helpers.ts";

const FIXTURES = join(import.meta.dir, "fixtures");
const MAIDATA = "&title=SevenZip\n&artist=Artist\n&lv_4=13\n&inote_4=(120){1},\n";
const saved7z = { bin: process.env.ZPPZ_7Z_BIN, path: process.env.PATH };

afterEach(() => {
  if (saved7z.bin === undefined) delete process.env.ZPPZ_7Z_BIN;
  else process.env.ZPPZ_7Z_BIN = saved7z.bin;
  process.env.PATH = saved7z.path;
});

function temp(): string {
  return mkdtempSync(join(tmpdir(), "zppz-archive-"));
}

function sevenzip(): string {
  const binary = resolveSevenzipBin();
  expect(binary).toBeTruthy();
  return binary!;
}

async function pngCover(): Promise<Buffer> {
  return sharp({ create: { width: 4, height: 4, channels: 3, background: "#2374d8" } }).png().toBuffer();
}

function writeChartTree(root: string, cover: Buffer): void {
  mkdirSync(join(root, "folder"), { recursive: true });
  mkdirSync(join(root, "notes"), { recursive: true });
  writeFileSync(join(root, "folder", "maidata.txt"), MAIDATA);
  writeFileSync(join(root, "folder", "track.mp3"), TRACK_MP3);
  writeFileSync(join(root, "folder", "bg.png"), cover);
  writeFileSync(join(root, "folder", "README.md"), "notes");
  writeFileSync(join(root, "notes", "extra.txt"), "keep me");
}

function pack(kind: "zip" | "7z", source: string, archive: string, names = ["folder", "notes"]): void {
  const result = Bun.spawnSync([sevenzip(), "a", `-t${kind}`, archive, ...names], { cwd: source, stdout: "pipe", stderr: "pipe" });
  expect(result.exitCode).toBe(0);
}

async function expectRejected(run: () => unknown, pattern: RegExp): Promise<void> {
  try {
    await run();
    throw new Error("expected the archive to be refused");
  } catch (error) {
    expect(error).toBeInstanceOf(ArchiveParseError);
    expect((error as Error).message).toMatch(pattern);
  }
}

/** Stored ZIP with one member. The name is written as given, so `../` and absolute paths can be tested. */
function rawZip(path: string, memberName: string, payload: Buffer): void {
  const name = Buffer.from(memberName);
  const crc = crc32(payload);
  const local = Buffer.alloc(30);
  local.write("PK\x03\x04");
  local.writeUInt16LE(20, 4);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(payload.length, 18);
  local.writeUInt32LE(payload.length, 22);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.write("PK\x01\x02");
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(payload.length, 20);
  central.writeUInt32LE(payload.length, 24);
  central.writeUInt16LE(name.length, 28);
  const header = Buffer.concat([local, name, payload]);
  const directory = Buffer.concat([central, name]);
  const end = Buffer.alloc(22);
  end.write("PK\x05\x06");
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(header.length, 16);
  writeFileSync(path, Buffer.concat([header, directory, end]));
}

function zipSymlink(path: string, cover: Buffer): void {
  const members: Array<{ name: string; data: Buffer; mode: number }> = [
    { name: "folder/maidata.txt", data: Buffer.from(MAIDATA), mode: 0o100644 },
    { name: "folder/track.mp3", data: TRACK_MP3, mode: 0o100644 },
    { name: "folder/bg.png", data: cover, mode: 0o100644 },
    { name: "folder/link", data: Buffer.from("/tmp/outside"), mode: 0o120777 },
  ];
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const member of members) {
    const name = Buffer.from(member.name);
    const packed = deflateRawSync(member.data);
    const crc = crc32(member.data);
    const local = Buffer.alloc(30);
    local.write("PK\x03\x04");
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(member.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.write("PK\x01\x02");
    central.writeUInt16LE(0x0314, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(member.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE((member.mode << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, packed);
    centrals.push(central, name);
    offset += local.length + name.length + packed.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.write("PK\x05\x06");
  end.writeUInt16LE(members.length, 8);
  end.writeUInt16LE(members.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  writeFileSync(path, Buffer.concat([...locals, directory, end]));
}

describe("archive safety", () => {
  test("zip, 7z and rar charts extract through 7z", async () => {
    const cover = await pngCover();
    for (const kind of ["zip", "7z", "rar"] as const) {
      const dir = temp();
      const archive = join(dir, `chart.${kind}`);
      if (kind === "rar") writeFileSync(archive, readFileSync(join(FIXTURES, "chart.rar")));
      else {
        const source = join(dir, "src");
        writeChartTree(source, cover);
        pack(kind, source, archive);
      }
      const prepared = await prepareArchive(archive, join(dir, "out"));
      expect(["SevenZip", "Rar Song"]).toContain(prepared.parsed.title);
      expect(prepared.parsed.hasReadme).toBe(true);
      expect(prepared.members["folder/maidata.txt"]).toBeTruthy();
      expect(readFileSync(prepared.members["folder/README.md"]!, "utf8")).toMatch(/notes|submitter notes/);
      expect(prepared.members["notes/extra.txt"]).toBeTruthy();
      const extracted = extractAllArchiveMembers(archive, join(dir, "members"));
      expect(existsSync(extracted["folder/maidata.txt"]!)).toBe(true);
    }
  });

  test("a missing 7z fails without another extractor", async () => {
    const dir = temp();
    const archive = join(dir, "chart.zip");
    const source = join(dir, "src");
    writeChartTree(source, await pngCover());
    pack("zip", source, archive);
    // Bun.which keeps the PATH from process start, so the missing binary is checked in a child.
    const child = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `import { prepareArchive } from ${JSON.stringify(join(import.meta.dir, "../src/modules/guessGame/importer.ts"))};
         import { resolveSevenzipBin } from ${JSON.stringify(join(import.meta.dir, "../src/modules/guessGame/sevenzip.ts"))};
         if (resolveSevenzipBin() !== null) throw new Error("7z was still found");
         try { await prepareArchive(${JSON.stringify(archive)}, ${JSON.stringify(join(dir, "out"))}); throw new Error("accepted"); }
         catch (error) { console.error(error instanceof Error ? error.message : error); process.exit(2); }`,
      ],
      { env: { ...process.env, PATH: dir, ZPPZ_7Z_BIN: join(dir, "no-7z") }, stdout: "pipe", stderr: "pipe" },
    );
    expect(child.exitCode).toBe(2);
    expect(child.stderr.toString()).toContain("未安装 7z");
    expect(MISSING_SEVENZIP_ERROR.startsWith("服务器未安装 7z")).toBe(true);
  });

  test("parent and absolute member paths are refused before extraction", async () => {
    const dir = temp();
    const traversal = join(dir, "trav.zip");
    rawZip(traversal, "../evil.txt", Buffer.from("x"));
    await expectRejected(() => extractAllArchiveMembers(traversal, join(dir, "out")), /不安全路径|绝对路径/);
    expect(existsSync(join(dir, "evil.txt"))).toBe(false);
    expect(existsSync(join(dir, "out", "members"))).toBe(false);

    const absolute = join(dir, "abs.zip");
    rawZip(absolute, "/tmp/maidata.txt", Buffer.from(MAIDATA));
    await expectRejected(() => extractAllArchiveMembers(absolute, join(dir, "abs-out")), /绝对路径|不安全路径/);
  });

  test("zip and rar symbolic links are refused", async () => {
    const dir = temp();
    const zip = join(dir, "link.zip");
    zipSymlink(zip, await pngCover());
    await expectRejected(() => prepareArchive(zip, join(dir, "zip-out")), /symbolic links/);

    const rar = join(dir, "link.rar");
    writeFileSync(rar, readFileSync(join(FIXTURES, "symlink.rar")));
    await expectRejected(() => extractAllArchiveMembers(rar, join(dir, "rar-out")), /symbolic links/);
  });

  test("encrypted zip, 7z and rar archives are refused", async () => {
    const dir = temp();
    const plain = join(dir, "plain");
    mkdirSync(plain);
    writeFileSync(join(plain, "secret.txt"), "secret");
    const encryptedZip = join(dir, "enc.zip");
    const encrypted7z = join(dir, "enc.7z");
    expect(Bun.spawnSync([sevenzip(), "a", "-psecret", encryptedZip, "secret.txt"], { cwd: plain }).exitCode).toBe(0);
    expect(Bun.spawnSync([sevenzip(), "a", "-psecret", "-mhe=on", encrypted7z, "secret.txt"], { cwd: plain }).exitCode).toBe(0);
    const encryptedRar = join(dir, "enc.rar");
    writeFileSync(encryptedRar, readFileSync(join(FIXTURES, "encrypted.rar")));
    for (const archive of [encryptedZip, encrypted7z, encryptedRar]) {
      await expectRejected(() => extractAllArchiveMembers(archive, join(dir, `out-${archive}`)), /加密/);
    }
  });

  test("a high compression ratio and an oversized maidata are refused", async () => {
    const dir = temp();
    const cover = await pngCover();
    const bomb = join(dir, "bomb.zip");
    const bombSource = join(dir, "bomb-src");
    mkdirSync(join(bombSource, "folder"), { recursive: true });
    writeFileSync(join(bombSource, "folder", "maidata.txt"), "a".repeat(50_000));
    writeFileSync(join(bombSource, "folder", "track.mp3"), TRACK_MP3);
    writeFileSync(join(bombSource, "folder", "bg.png"), cover);
    pack("zip", bombSource, bomb, ["folder"]);
    await expectRejected(() => extractAllArchiveMembers(bomb, join(dir, "bomb-out")), /压缩倍率过高/);

    const huge = join(dir, "huge.zip");
    const hugeSource = join(dir, "huge-src");
    mkdirSync(hugeSource);
    writeFileSync(join(hugeSource, "maidata.txt"), Buffer.alloc(1024 * 1024 + 8, 97));
    writeFileSync(join(hugeSource, "track.mp3"), TRACK_MP3);
    writeFileSync(join(hugeSource, "bg.png"), cover);
    expect(Bun.spawnSync([sevenzip(), "a", "-tzip", "-mx=0", huge, "maidata.txt", "track.mp3", "bg.png"], { cwd: hugeSource }).exitCode).toBe(0);
    await expectRejected(() => prepareArchive(huge, join(dir, "huge-out")), /大小超出限制/);
  });

  test("backslash member names stay readable", async () => {
    const dir = temp();
    const path = join(dir, "backslash.zip");
    const plain = join(dir, "plain.zip");
    const source = join(dir, "src");
    writeChartTree(source, await pngCover());
    pack("zip", source, plain, ["folder"]);
    writeFileSync(path, Buffer.from(readFileSync(plain).toString("latin1").replaceAll("folder/", "folder\\"), "latin1"));
    const members = extractAllArchiveMembers(path, join(dir, "out"));
    expect(members["folder/maidata.txt"]).toBeTruthy();
    expect(readFileSync(members["folder/maidata.txt"]!, "utf8")).toContain("&title=SevenZip");
    const prepared = await prepareArchive(path, join(dir, "prepared"));
    expect(prepared.parsed.title).toBe("SevenZip");
    expect(prepared.parsed.publicFiles.map((file) => file.memberName)).toEqual(["folder/maidata.txt", "folder/track.mp3", "folder/bg.png"]);
  });

  test("more than 2048 files are refused", async () => {
    const dir = temp();
    const source = join(dir, "many");
    mkdirSync(source);
    for (let index = 0; index < 2049; index += 1) writeFileSync(join(source, `f${index}.txt`), "x");
    const archive = join(dir, "many.zip");
    expect(Bun.spawnSync([sevenzip(), "a", "-tzip", "-mx=0", archive, "."], { cwd: source }).exitCode).toBe(0);
    await expectRejected(() => extractAllArchiveMembers(archive, join(dir, "out")), /文件数量不能超过 2048/);
    expect(readdirSync(dir).includes("out")).toBe(false);
  });
});
