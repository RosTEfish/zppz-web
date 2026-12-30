import { accessSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const MISSING_SEVENZIP_ERROR = "服务器未安装 7z，无法解压 zip、7z 或 rar 压缩包";
const DEFAULT_TIMEOUT_SECONDS = 5 * 60;

export type ListedMember = {
  listedName: string;
  name: string;
  uncompressed: number;
  compressed: number;
  encrypted: boolean;
  symlink: boolean;
  isDirectory: boolean;
};

function which7z(): string | null {
  const configured = (process.env.ZPPZ_7Z_BIN ?? "").trim();
  const candidates = [configured, "/usr/local/bin/7z", Bun.which("7z") ?? ""].filter(Boolean);
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // try next
    }
  }
  return null;
}

export function resolveSevenzipBin(): string | null {
  return which7z();
}

export function requireSevenzipBin(): string {
  const binary = resolveSevenzipBin();
  if (!binary) throw new Error(MISSING_SEVENZIP_ERROR);
  return binary;
}

function timeoutSeconds(explicit?: number | null): number {
  if (explicit != null) return explicit;
  const raw = process.env.SUBMISSION_VALIDATION_TIMEOUT_SECONDS;
  const parsed = raw ? Number.parseInt(raw, 10) : DEFAULT_TIMEOUT_SECONDS;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_TIMEOUT_SECONDS;
}

function runSevenzip(args: string[], timeout?: number | null): { stdout: string; stderr: string; exitCode: number } {
  const binary = requireSevenzipBin();
  const limit = timeoutSeconds(timeout);
  const proc = Bun.spawnSync([binary, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: limit * 1000,
  });
  if (proc.exitedDueToTimeout) {
    throw new Error(`谱面校验超时（超过 ${limit} 秒），请检查压缩包后重新上传`);
  }
  return {
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
    exitCode: proc.exitCode ?? 1,
  };
}

function looksEncrypted(output: string): boolean {
  const lowered = output.toLowerCase();
  return (
    lowered.includes("wrong password") ||
    lowered.includes("cannot open encrypted archive") ||
    lowered.includes("encrypted archive") ||
    lowered.includes("enter password")
  );
}

function parseSize(value: string | undefined): number {
  const parsed = Number.parseInt((value ?? "").trim(), 10);
  return Number.isFinite(parsed) ? Math.max(parsed, 0) : 0;
}

function attributesIndicateSymlink(attributes: string): boolean {
  return attributes
    .trim()
    .split(/\s+/)
    .some((token) => token.startsWith("l") && (token.length === 1 || "rwx-".includes(token[1] ?? "")));
}

function attributesIndicateDirectory(attributes: string): boolean {
  const tokens = attributes.trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return false;
  if (tokens[0] === "D" || tokens[0] === "D.") return true;
  return tokens.some((token) => token.startsWith("d") && (token.length === 1 || "rwx-".includes(token[1] ?? "")));
}

function fieldsIndicateSymlink(fields: Record<string, string>): boolean {
  if ((fields["Symbolic Link"] ?? "").trim()) return true;
  if ((fields["Hard Link"] ?? "").trim() || (fields["Copy Link"] ?? "").trim()) return true;
  return attributesIndicateSymlink(fields.Attributes ?? "");
}

function listedMemberFromFields(fields: Record<string, string>): ListedMember | null {
  const listedName = (fields.Path ?? "").trim();
  if (!listedName) return null;
  const attributes = fields.Attributes ?? "";
  const packedRaw = (fields["Packed Size"] ?? "").trim();
  return {
    listedName,
    name: listedName,
    uncompressed: parseSize(fields.Size),
    compressed: packedRaw ? parseSize(packedRaw) : 0,
    encrypted: (fields.Encrypted ?? "").trim() === "+",
    symlink: fieldsIndicateSymlink(fields),
    isDirectory: (fields.Folder ?? "").trim() === "+" || attributesIndicateDirectory(attributes),
  };
}

function parseTechnicalListing(stdout: string): ListedMember[] {
  const members: ListedMember[] = [];
  let current: Record<string, string> = {};
  let inMembers = false;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.replace(/\n$/, "");
    if (line.trim() === "----------") {
      inMembers = true;
      continue;
    }
    if (!inMembers) {
      if (line.startsWith("Encrypted = +")) throw new Error("不支持加密压缩包");
      continue;
    }
    if (!line.trim()) {
      const member = listedMemberFromFields(current);
      if (member) members.push(member);
      current = {};
      continue;
    }
    const split = line.indexOf(" = ");
    if (split >= 0) current[line.slice(0, split)] = line.slice(split + 3);
  }
  const member = listedMemberFromFields(current);
  if (member) members.push(member);
  return members;
}

export function listArchiveMembers(path: string, timeout?: number | null): ListedMember[] {
  const completed = runSevenzip(["l", "-slt", "-p-", "-y", "-sccUTF-8", path], timeout);
  const output = `${completed.stdout}\n${completed.stderr}`;
  if (looksEncrypted(output) && completed.exitCode !== 0) throw new Error("不支持加密压缩包");
  if (completed.exitCode !== 0) throw new Error((completed.stderr || completed.stdout || "7z 无法读取压缩包").trim());
  const members = parseTechnicalListing(completed.stdout);
  if (members.some((member) => member.encrypted)) throw new Error("不支持加密压缩包");
  return members;
}

function rejectUnsafeExtractedTree(root: string): void {
  const resolvedRoot = resolve(root);
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) throw new Error("archive cannot contain symbolic links");
      const resolved = resolve(path);
      if (resolved !== resolvedRoot && !resolved.startsWith(`${resolvedRoot}/`)) throw new Error("压缩包包含不安全路径");
      if (stat.isDirectory()) walk(path);
    }
  };
  walk(root);
}

function locateExtractedMember(root: string, member: ListedMember): string {
  const normalized = member.name.replaceAll("\\", "/").split("/").filter(Boolean);
  const candidates = [
    join(root, ...normalized),
    join(root, member.listedName),
    join(root, member.listedName.replaceAll("\\", "/")),
    join(root, member.listedName.replaceAll("/", "\\")),
  ];
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    const stat = lstatSync(candidate);
    if (stat.isSymbolicLink() || stat.isFile()) return candidate;
  }
  throw new Error(`压缩包无法读取 ${member.name.split("/").at(-1)}`);
}

export function extractListedMembers(
  path: string,
  members: ListedMember[],
  destination: string,
  maxMemberBytes: number,
  timeout?: number | null,
): Record<string, string> {
  mkdirSync(destination, { recursive: true });
  const extracted: Record<string, string> = {};
  const rawRoot = mkdtempSync(join(tmpdir(), "zppz-7z-extract-"));
  try {
    const completed = runSevenzip(["x", path, `-o${rawRoot}`, "-p-", "-y", "-sccUTF-8"], timeout);
    const output = `${completed.stdout}\n${completed.stderr}`;
    if (looksEncrypted(output)) throw new Error("不支持加密压缩包");
    if (completed.exitCode !== 0) throw new Error((completed.stderr || completed.stdout || "7z 解压失败").trim());
    rejectUnsafeExtractedTree(rawRoot);
    for (const member of members) {
      const source = locateExtractedMember(rawRoot, member);
      const stat = lstatSync(source);
      if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("archive cannot contain symbolic links");
      if (stat.size > maxMemberBytes || (member.uncompressed && stat.size > member.uncompressed)) {
        throw new Error(`${member.name.split("/").at(-1)} 大小超出限制`);
      }
      const target = join(destination, "members", ...member.name.replaceAll("\\", "/").split("/").filter(Boolean));
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(source, target);
      extracted[member.name] = target;
    }
  } finally {
    rmSync(rawRoot, { recursive: true, force: true });
  }
  return extracted;
}
