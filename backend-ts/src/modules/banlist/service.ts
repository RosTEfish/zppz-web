import { createHash } from "node:crypto";
import ExcelJS from "exceljs";
import { WRatio } from "fuzzball";
import type { Database } from "bun:sqlite";
import { ApiError } from "../../core/errors.ts";
import { casefold } from "../../core/casefold.ts";
import { formatNaiveJson, utcNowSqlite } from "../../core/time.ts";
import { transaction } from "../../db/client.ts";
import { SlidingWindowLimiter } from "../../core/windowLimiter.ts";

export const MAX_BAN_FILE_BYTES = 10 * 1024 * 1024;
const MATCH_TITLE_THRESHOLD = 85;
const MATCH_ARTIST_THRESHOLD = 70;
const MATCH_TITLE_EXACT_ARTIST_THRESHOLD = 80;
const SEARCH_LIMIT = 50;
export const BAN_PARSER_VERSION = 2;
const TITLE_HEADERS = new Set(["曲名", "songname", "title"]);
const ARTIST_HEADERS = new Set(["作者", "artist", "author"]);
const REMARK_HEADERS = new Set(["备注", "remark", "note"]);

const QUERY_RATE_WINDOW_SECONDS = 30;
const QUERY_RATE_LIMIT = 60;
const QUERY_RATE_MAX_USERS = 10_000;
const queryLimiter = new SlidingWindowLimiter({ windowSeconds: QUERY_RATE_WINDOW_SECONDS, maxKeys: QUERY_RATE_MAX_USERS });

export function resetQueryRateLimits(): void {
  queryLimiter.reset();
}

export function normalizeText(value: string | null | undefined): string {
  const normalized = casefold(String(value ?? "").normalize("NFKC"));
  return [...normalized].filter((char) => /\p{L}|\p{N}/u.test(char)).join("");
}

export function enforceQueryRateLimit(userId: number, now = Date.now() / 1000): void {
  const key = String(userId);
  if (queryLimiter.retryAfter(key, QUERY_RATE_LIMIT, now) != null) {
    throw new ApiError(429, "查重请求过于频繁，请稍后再试");
  }
  queryLimiter.record(key, now);
}

export async function parseBanWorkbook(raw: Buffer): Promise<{ entries: Array<{ roundLabel: string; songName: string; artist: string; remark: string; rowNumber: number }>; issues: string[] }> {
  if (!raw.length) throw new Error("Ban 曲 Excel 文件为空");
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(raw as unknown as ArrayBuffer);
  } catch {
    throw new Error("无法读取 Ban 曲 Excel 文件，请上传有效的 .xlsx 文件");
  }
  const sheet = workbook.worksheets[0];
  if (!sheet) throw new Error("无法读取 Ban 曲 Excel 文件，请上传有效的 .xlsx 文件");
  const rows: string[][] = [];
  sheet.eachRow({ includeEmpty: true }, (row) => {
    // `text` also reads rich text, links and formula results.
    rows.push(Array.from({ length: row.cellCount }, (_, index) => row.getCell(index + 1).text.trim()));
  });
  if (rows.length < 2) throw new Error("Excel 中未找到有效的 Ban 曲区块，请确认第 1 行为赛事名称，第 2 行为曲名、作者、备注");
  const roundRow = rows[0]!;
  const headerRow = rows[1]!;
  const columnCount = Math.max(roundRow.length, headerRow.length);
  const blocks: Array<[number, string]> = [];
  for (let start = 0; start < Math.max(0, columnCount - 2); start += 1) {
    const roundLabel = roundRow[start] ?? "";
    const headers = [0, 1, 2].map((offset) => normalizeText(headerRow[start + offset] ?? ""));
    if (roundLabel.startsWith("#") && TITLE_HEADERS.has(headers[0]!) && ARTIST_HEADERS.has(headers[1]!) && REMARK_HEADERS.has(headers[2]!)) {
      blocks.push([start, roundLabel]);
    }
  }
  if (!blocks.length) throw new Error("Excel 中未找到有效的 Ban 曲区块，请确认第 1 行为赛事名称，第 2 行为曲名、作者、备注");
  const entries = [];
  const issues: string[] = [];
  for (const [start, roundLabel] of blocks) {
    const seen = new Set<string>();
    for (let index = 2; index < rows.length; index += 1) {
      const row = rows[index]!;
      const title = row[start] ?? "";
      const artist = row[start + 1] ?? "";
      const remark = row[start + 2] ?? "";
      if (!title && !artist && !remark) continue;
      const rowNumber = index + 1;
      if (!title || !artist) {
        issues.push(`第 ${rowNumber} 行（${roundLabel}）缺少曲名或作者`);
        continue;
      }
      const key = `${normalizeText(title)}||${normalizeText(artist)}`;
      if (seen.has(key)) issues.push(`第 ${rowNumber} 行（${roundLabel}）与同届已有曲目重复：${title} / ${artist}`);
      seen.add(key);
      entries.push({ roundLabel, songName: title, artist, remark, rowNumber });
    }
  }
  if (!entries.length) throw new Error("Excel 中没有解析到有效的 Ban 曲目");
  return { entries, issues };
}

export async function createBanImport(db: Database, fileName: string, raw: Buffer, uploadedById: number | null, autoPublish = false) {
  if (raw.length > MAX_BAN_FILE_BYTES) throw new Error("Ban 曲 Excel 文件不能超过 10 MB");
  const digest = createHash("sha256").update(raw).digest("hex");
  const findExisting = () =>
    db.query("SELECT * FROM ban_imports WHERE file_sha256 = ? AND parser_version = ? ORDER BY id DESC LIMIT 1").get(digest, BAN_PARSER_VERSION) as Record<string, unknown> | null;
  const existing = findExisting();
  if (existing) return existing;
  const { entries, issues } = await parseBanWorkbook(raw);
  return transaction(db, () => {
    const raced = findExisting();
    if (raced) return raced;
    const now = utcNowSqlite();
    db.query(
      "INSERT INTO ban_imports (file_name, file_sha256, parser_version, status, entry_count, issue_count, preview_json, uploaded_by_id, created_at, updated_at) VALUES (?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?)",
    ).run(fileName.slice(0, 255) || "banlist.xlsx", digest, BAN_PARSER_VERSION, entries.length, issues.length, JSON.stringify({ issues }), uploadedById, now, now);
    const record = db.query("SELECT * FROM ban_imports WHERE file_sha256 = ? ORDER BY id DESC LIMIT 1").get(digest) as Record<string, unknown>;
    // The same workbook read by a newer parser keeps the aliases administrators confirmed.
    const previous = db.query("SELECT id FROM ban_imports WHERE file_sha256 = ? AND id != ? ORDER BY parser_version DESC, id DESC LIMIT 1").get(digest, Number(record.id)) as { id: number } | null;
    for (const item of entries) {
      db.query(
        "INSERT INTO ban_entries (import_id, round_label, song_name, artist, remark, normalized_song_name, normalized_artist, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(Number(record.id), item.roundLabel, item.songName, item.artist, item.remark, normalizeText(item.songName), normalizeText(item.artist), now, now);
    }
    if (previous) {
      db.query(
        `INSERT OR IGNORE INTO ban_aliases (entry_id, song_name, artist, normalized_song_name, normalized_artist, source, confirmed_by_id, confirmed_at, created_at, updated_at)
         SELECT target.id, alias.song_name, alias.artist, alias.normalized_song_name, alias.normalized_artist, alias.source, alias.confirmed_by_id, alias.confirmed_at, ?1, ?1
         FROM ban_aliases AS alias
         JOIN ban_entries AS source ON source.id = alias.entry_id AND source.import_id = ?2
         JOIN ban_entries AS target ON target.import_id = ?3 AND target.round_label = source.round_label
           AND target.normalized_song_name = source.normalized_song_name AND target.normalized_artist = source.normalized_artist`,
      ).run(now, previous.id, Number(record.id));
    }
    if (autoPublish) publishBanImport(db, Number(record.id));
    return db.query("SELECT * FROM ban_imports WHERE id = ?").get(record.id as number) as Record<string, unknown>;
  });
}

export function publishBanImport(db: Database, importId: number) {
  const record = db.query("SELECT * FROM ban_imports WHERE id = ?").get(importId) as Record<string, unknown> | null;
  if (!record) throw new ApiError(404, "Ban 曲导入版本不存在");
  if (Number(record.entry_count) <= 0) throw new ApiError(409, "没有可发布的 Ban 曲目");
  transaction(db, () => {
    db.query("UPDATE ban_imports SET status = 'superseded' WHERE status = 'published'").run();
    db.query("UPDATE ban_imports SET status = 'published', published_at = ?, updated_at = ? WHERE id = ?").run(utcNowSqlite(), utcNowSqlite(), importId);
  });
  return db.query("SELECT * FROM ban_imports WHERE id = ?").get(importId) as Record<string, unknown>;
}

function activeImport(db: Database) {
  return db.query("SELECT * FROM ban_imports WHERE status = 'published' ORDER BY published_at DESC, id DESC LIMIT 1").get() as Record<string, unknown> | null;
}

function similarity(left: string, right: string): number {
  if (!left || !right) return 0;
  return Math.round(WRatio(left, right) * 10) / 10;
}

function matchPayload(entry: Record<string, unknown>, matchType: string, score: number | null, reason: string) {
  return {
    entry_id: entry.id,
    title: entry.song_name,
    artist: entry.artist,
    round: entry.round_label,
    note: entry.remark,
    match_type: matchType,
    score,
    reason,
  };
}

export function checkSong(db: Database, title: string, artist: string) {
  const active = activeImport(db);
  if (!active) return { status: "unavailable", matches: [], import_id: null };
  const entries = db.query("SELECT * FROM ban_entries WHERE import_id = ? ORDER BY id").all(active.id as number) as Array<Record<string, unknown>>;
  const titleKey = normalizeText(title);
  const artistKey = normalizeText(artist);
  const exact = [];
  const fuzzy = new Map<number, Record<string, unknown>>();
  for (const entry of entries) {
    const aliases = db
      .query("SELECT * FROM ban_aliases WHERE entry_id = ? AND confirmed_at IS NOT NULL")
      .all(entry.id as number) as Array<Record<string, unknown>>;
    const variants: Array<[string, string, string]> = [[String(entry.normalized_song_name), String(entry.normalized_artist), "fuzzy"]];
    for (const alias of aliases) variants.push([String(alias.normalized_song_name), String(alias.normalized_artist), "alias"]);
    for (const [entryTitle, entryArtist, variantType] of variants) {
      if (entryTitle === titleKey && entryArtist === artistKey) {
        exact.push(matchPayload(entry, variantType === "alias" ? "alias" : "exact", 100, variantType === "fuzzy" ? "曲名和作者均完全匹配" : "命中管理员确认的曲目别名"));
        break;
      }
      const titleScore = similarity(titleKey, entryTitle);
      const artistScore = similarity(artistKey, entryArtist);
      if ((titleScore >= MATCH_TITLE_THRESHOLD && artistScore >= MATCH_ARTIST_THRESHOLD) || (titleKey === entryTitle && artistScore >= MATCH_TITLE_EXACT_ARTIST_THRESHOLD)) {
        const score = Math.round((titleScore * 0.6 + artistScore * 0.4) * 10) / 10;
        let reason = `曲名相似度 ${titleScore.toFixed(1)}%，作者相似度 ${artistScore.toFixed(1)}%`;
        if (variantType === "alias") reason = `与管理员确认的别名相似，${reason}`;
        const previous = fuzzy.get(Number(entry.id));
        if (!previous || score > Number(previous.score ?? 0)) fuzzy.set(Number(entry.id), matchPayload(entry, "fuzzy", score, reason));
      }
    }
  }
  if (exact.length) return { status: "exact", matches: exact, import_id: active.id };
  const matches = [...fuzzy.values()].sort((a, b) => Number(b.score ?? 0) - Number(a.score ?? 0)).slice(0, 5);
  return { status: matches.length ? "review" : "clear", matches, import_id: active.id };
}

export function enforceSongAllowed(db: Database, title: string, artist: string, acknowledge = false) {
  const result = checkSong(db, title, artist);
  if (result.status === "exact") {
    const first = (result.matches[0] ?? {}) as Record<string, unknown>;
    throw new ApiError(409, `该曲目命中往届 Ban 曲：${first.title ?? title} / ${first.artist ?? artist}（${first.round ?? "历史赛事"}）`);
  }
  if (result.status === "review" && !acknowledge) {
    throw new ApiError(409, "该曲目疑似命中往届 Ban 曲，请确认不是同一首曲目后再继续");
  }
  return result;
}

export function searchBanEntries(db: Database, title = "", artist = "", limit = SEARCH_LIMIT) {
  const active = activeImport(db);
  if (!active) return { items: [], import_id: null };
  const titleKey = normalizeText(title);
  const artistKey = normalizeText(artist);
  const entries = db.query("SELECT * FROM ban_entries WHERE import_id = ?").all(active.id as number) as Array<Record<string, unknown>>;
  const scored = [];
  for (const entry of entries) {
    const titleScore = titleKey ? (titleKey === entry.normalized_song_name ? 100 : titleKey.includes(String(entry.normalized_song_name)) || String(entry.normalized_song_name).includes(titleKey) ? 92 : similarity(titleKey, String(entry.normalized_song_name))) : 0;
    const artistScore = artistKey ? (artistKey === entry.normalized_artist ? 100 : artistKey.includes(String(entry.normalized_artist)) || String(entry.normalized_artist).includes(artistKey) ? 92 : similarity(artistKey, String(entry.normalized_artist))) : 0;
    const score = titleKey && artistKey ? titleScore * 0.6 + artistScore * 0.4 : titleKey ? titleScore : artistScore;
    if (score >= 60) scored.push({ ...matchPayload(entry, "search", Math.round(score * 10) / 10, "搜索匹配"), score });
  }
  return { items: scored.sort((a, b) => Number(b.score) - Number(a.score)).slice(0, limit), import_id: active.id };
}

export function serializeImport(record: Record<string, unknown>) {
  return {
    id: record.id,
    file_name: record.file_name,
    file_sha256: record.file_sha256,
    status: record.status,
    entry_count: record.entry_count,
    issue_count: record.issue_count,
    uploaded_by_id: record.uploaded_by_id,
    published_at: record.published_at ? formatNaiveJson(String(record.published_at)) : null,
    created_at: formatNaiveJson(String(record.created_at)),
  };
}

export function serializePreview(db: Database, record: Record<string, unknown>) {
  const entries = db.query("SELECT * FROM ban_entries WHERE import_id = ? ORDER BY id").all(record.id as number);
  let issues: string[] = [];
  try {
    issues = (JSON.parse(String(record.preview_json || "{}")) as { issues?: string[] }).issues ?? [];
  } catch {
    issues = [];
  }
  return { ...serializeImport(record), issues, entries };
}
