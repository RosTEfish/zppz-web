import { Elysia, t } from "elysia";
import { ApiError } from "../../core/errors.ts";
import { SONG_POOL_IDENTITIES } from "../../core/roles.ts";
import { requireUser } from "../../core/session.ts";
import { utcNowSqlite } from "../../core/time.ts";
import { getDb, transaction, type Row } from "../../db/client.ts";
import { enforceSongAllowed } from "../../modules/banlist/service.ts";
import { can, getPhaseStatus } from "../../modules/events/phasePolicy.ts";
import { decodeSongPoolCsv, parseSongPoolCsv, writeSongPoolCsv } from "../../modules/songPool/csv.ts";
import { requireRolesBeforeValidation, requireUserBeforeValidation } from "../authGuard.ts";
import { currentEventId, requireRoles, serializeSong } from "../helpers.ts";
import { songIdParam } from "../params.ts";

function findHeader(headers: string[], names: string[], required = true): string | null {
  const normalized = new Map(headers.filter(Boolean).map((header) => [header.trim(), header]));
  for (const name of names) {
    const found = normalized.get(name);
    if (found) return found;
  }
  if (required) throw new ApiError(400, `CSV 缺少字段：${names[0]}`);
  return null;
}

export function createSongPoolRoutes() {
  return new Elysia({ name: "song-pool-routes" })
    .get("/api/v1/song-pool/me", ({ request }) => {
      const db = getDb();
      const user = requireUser(db, request);
      const eventId = currentEventId(db);
      const songs = db
        .query("SELECT * FROM songs WHERE event_id = ? AND submitted_by_id = ? ORDER BY created_at DESC")
        .all(eventId, user.id) as Array<Record<string, unknown>>;
      return songs.map((song) => serializeSong(db, song));
    })
    .post(
      "/api/v1/song-pool/me",
      ({ request, body }) => {
        const db = getDb();
        const user = requireUser(db, request);
        if (!SONG_POOL_IDENTITIES.has(user.identity)) throw new ApiError(403, "访客身份不参与曲池投曲");
        if (!can(getPhaseStatus(db), "song_pool_edit")) throw new ApiError(409, "当前阶段不能提交曲池");
        const eventId = currentEventId(db);
        const settings = db.query("SELECT * FROM event_settings WHERE event_id = ?").get(eventId) as Record<string, number>;
        const limit = user.identity === "participant" ? settings.participant_song_limit : settings.audience_song_limit;
        const count = (db.query("SELECT COUNT(*) AS n FROM songs WHERE event_id = ? AND submitted_by_id = ?").get(eventId, user.id) as { n: number }).n;
        if (count >= Number(limit)) throw new ApiError(400, `当前身份最多可提交 ${limit} 首曲目`);
        const songName = body.song_name.trim();
        const artist = body.artist.trim();
        const songType = String(body.song_type ?? "A").toUpperCase();
        if (!["A", "B", "C"].includes(songType)) throw new ApiError(422, "song_type is invalid");
        enforceSongAllowed(db, songName, artist, Boolean(body.acknowledge_ban_warning));
        const now = utcNowSqlite();
        db.query("INSERT INTO songs (event_id, submitted_by_id, song_name, artist, song_type, remark, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
          eventId,
          user.id,
          songName,
          artist,
          songType,
          String(body.remark ?? ""),
          now,
          now,
        );
        const song = db.query("SELECT * FROM songs WHERE submitted_by_id = ? ORDER BY id DESC LIMIT 1").get(user.id) as Record<string, unknown>;
        return serializeSong(db, song);
      },
      {
        ...requireUserBeforeValidation(),
        body: t.Object({
          song_name: t.String({ minLength: 1, maxLength: 200 }),
          artist: t.String({ minLength: 1, maxLength: 100 }),
          song_type: t.Optional(t.String({ minLength: 1, maxLength: 1 })),
          remark: t.Optional(t.String({ maxLength: 500 })),
          acknowledge_ban_warning: t.Optional(t.Boolean()),
        }),
      },
    )
    .put(
      "/api/v1/song-pool/me/:song_id",
      ({ request, params, body }) => {
        const db = getDb();
        const user = requireUser(db, request);
        if (!SONG_POOL_IDENTITIES.has(user.identity)) throw new ApiError(403, "访客身份不参与曲池投曲");
        if (!can(getPhaseStatus(db), "song_pool_edit")) throw new ApiError(409, "当前阶段不能修改曲池");
        const song = db.query("SELECT * FROM songs WHERE id = ? AND submitted_by_id = ?").get(Number(params.song_id), user.id) as Record<string, unknown> | null;
        if (!song) throw new ApiError(404, "曲目不存在");
        const songName = body.song_name.trim();
        const artist = body.artist.trim();
        const songType = String(body.song_type ?? "A").toUpperCase();
        if (!["A", "B", "C"].includes(songType)) throw new ApiError(422, "song_type is invalid");
        enforceSongAllowed(db, songName, artist, Boolean(body.acknowledge_ban_warning));
        db.query("UPDATE songs SET song_name=?, artist=?, song_type=?, remark=?, updated_at=? WHERE id=?").run(
          songName,
          artist,
          songType,
          String(body.remark ?? ""),
          utcNowSqlite(),
          song.id,
        );
        return serializeSong(db, db.query("SELECT * FROM songs WHERE id = ?").get(song.id as number) as Record<string, unknown>);
      },
      {
        ...requireUserBeforeValidation(),
        params: songIdParam,
        body: t.Object({
          song_name: t.String({ minLength: 1, maxLength: 200 }),
          artist: t.String({ minLength: 1, maxLength: 100 }),
          song_type: t.Optional(t.String({ minLength: 1, maxLength: 1 })),
          remark: t.Optional(t.String({ maxLength: 500 })),
          acknowledge_ban_warning: t.Optional(t.Boolean()),
        }),
      },
    )
    .delete(
      "/api/v1/song-pool/me/:song_id",
      ({ request, params }) => {
        const db = getDb();
        const user = requireUser(db, request);
        if (!can(getPhaseStatus(db), "song_pool_edit")) throw new ApiError(409, "当前阶段不能删除曲池曲目");
        const song = db.query("SELECT * FROM songs WHERE id = ? AND submitted_by_id = ?").get(Number(params.song_id), user.id) as Record<string, unknown> | null;
        if (!song) throw new ApiError(404, "曲目不存在");
        transaction(db, () => {
          if (db.query("SELECT id FROM submissions WHERE source_song_id = ? LIMIT 1").get(song.id as number)) throw new ApiError(409, "该曲目已有投稿，不能删除");
          db.query("DELETE FROM songs WHERE id = ?").run(song.id);
        });
        return { message: "曲目已删除" };
      },
      { ...requireUserBeforeValidation(), params: songIdParam },
    )
    .get("/api/v1/admin/song-pool", ({ request }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
      const songs = db.query("SELECT * FROM songs WHERE event_id = ? ORDER BY created_at DESC").all(currentEventId(db)) as Array<Record<string, unknown>>;
      return songs.map((song) => serializeSong(db, song, true));
    })
    .post(
      "/api/v1/admin/song-pool/batch-delete",
      ({ request, body }) => {
        const db = getDb();
        requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
        const ids = Array.isArray(body.ids) ? [...new Set(body.ids.map(Number))] : [];
        const songs = ids.map((id) => db.query("SELECT * FROM songs WHERE id = ? AND event_id = ?").get(id, currentEventId(db)) as Record<string, unknown> | null);
        const missing = ids.filter((id, index) => !songs[index]);
        if (missing.length) throw new ApiError(404, `曲目不存在：${missing.join(", ")}`);
        transaction(db, () => {
          const linked = ids.filter((id) => db.query("SELECT id FROM submissions WHERE source_song_id = ?").get(id));
          if (linked.length) throw new ApiError(409, "以下曲目已有投稿，整批未删除");
          for (const id of ids) db.query("DELETE FROM songs WHERE id = ?").run(id);
        });
        return { deleted: ids.length, message: `已删除 ${ids.length} 首曲目` };
      },
      { ...requireRolesBeforeValidation("admin", "pool_editor"), body: t.Object({ ids: t.Array(t.Numeric(), { minItems: 1, maxItems: 500 }) }) },
    )
    .put(
      "/api/v1/admin/song-pool/:song_id",
      ({ request, params, body }) => {
        const db = getDb();
        requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
        const song = db.query("SELECT * FROM songs WHERE id = ? AND event_id = ?").get(Number(params.song_id), currentEventId(db)) as Record<string, unknown> | null;
        if (!song) throw new ApiError(404, "曲目不存在");
        const songName = body.song_name.trim();
        const artist = body.artist.trim();
        enforceSongAllowed(db, songName, artist, Boolean(body.acknowledge_ban_warning));
        db.query("UPDATE songs SET song_name=?, artist=?, song_type=?, remark=?, updated_at=? WHERE id=?").run(songName, artist, String(body.song_type ?? "A").toUpperCase(), String(body.remark ?? ""), utcNowSqlite(), song.id);
        return serializeSong(db, db.query("SELECT * FROM songs WHERE id = ?").get(song.id as number) as Record<string, unknown>, true);
      },
      { ...requireRolesBeforeValidation("admin", "pool_editor"), params: songIdParam, body: t.Object({ song_name: t.String({ minLength: 1, maxLength: 200 }), artist: t.String({ minLength: 1, maxLength: 100 }), song_type: t.Optional(t.String({ minLength: 1, maxLength: 1 })), remark: t.Optional(t.String({ maxLength: 500 })), acknowledge_ban_warning: t.Optional(t.Boolean()) }) },
    )
    .delete(
      "/api/v1/admin/song-pool/:song_id",
      ({ request, params }) => {
        const db = getDb();
        requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
        const song = db.query("SELECT * FROM songs WHERE id = ? AND event_id = ?").get(Number(params.song_id), currentEventId(db)) as Record<string, unknown> | null;
        if (!song) throw new ApiError(404, "曲目不存在");
        transaction(db, () => {
          if (db.query("SELECT id FROM submissions WHERE source_song_id = ?").get(song.id)) throw new ApiError(409, "该曲目已有投稿，不能删除");
          db.query("DELETE FROM songs WHERE id = ?").run(song.id);
        });
        return { message: "曲目已删除" };
      },
      { ...requireRolesBeforeValidation("admin", "pool_editor"), params: songIdParam },
    )
    .get("/api/v1/admin/song-pool/export.csv", async ({ request }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
      const songs = db.query("SELECT * FROM songs WHERE event_id = ? ORDER BY id").all(currentEventId(db)) as Array<Record<string, unknown>>;
      const payload = await writeSongPoolCsv([
        ["曲目ID", "曲名", "曲师", "备注", "分类(A=Pop+术力口,B=通常意义音游核,C=小众宝藏乐曲)"],
        ...songs.map((song) => [song.id as number, String(song.song_name ?? ""), String(song.artist ?? ""), String(song.remark ?? ""), String(song.song_type ?? "")]),
      ]);
      return new Response(payload, { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": "attachment; filename=song-pool.csv" } });
    })
    .post(
      "/api/v1/admin/song-pool/import.csv",
      async ({ request, body }) => {
        const db = getDb();
        requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
        const parsed = await parseSongPoolCsv(decodeSongPoolCsv(Buffer.from(await body.file.arrayBuffer())));
        if (!parsed.headers.length) throw new ApiError(400, "CSV 缺少表头");
        if (!parsed.rows.length) throw new ApiError(400, "CSV 中没有曲目数据");
        const idHeader = findHeader(parsed.headers, ["曲目ID", "id", "ID"])!;
        const nameHeader = findHeader(parsed.headers, ["曲名", "song_name", "songName"])!;
        const artistHeader = findHeader(parsed.headers, ["曲师", "artist"])!;
        const remarkHeader = findHeader(parsed.headers, ["备注", "remark"], false);
        const typeHeader = findHeader(parsed.headers, ["分类(A=Pop+术力口,B=通常意义音游核,C=小众宝藏乐曲)", "分类", "song_type", "songType", "type"], false);
        const parsedRows: Array<{ songId: number; name: string; artist: string; remark: string; songType: string | null }> = [];
        const seenIds = new Set<number>();
        for (const [index, row] of parsed.rows.entries()) {
          const songId = Number((row[idHeader] ?? "").trim());
          if (!Number.isInteger(songId)) throw new ApiError(400, `第 ${index + 2} 行曲目ID无效`);
          if (seenIds.has(songId)) throw new ApiError(400, `第 ${index + 2} 行曲目ID重复：${songId}`);
          seenIds.add(songId);
          const name = (row[nameHeader] ?? "").trim();
          const artist = (row[artistHeader] ?? "").trim();
          if (!name || !artist) throw new ApiError(400, `第 ${index + 2} 行曲名和曲师不能为空`);
          const remark = remarkHeader ? (row[remarkHeader] ?? "").trim() : "";
          const songType = typeHeader ? (row[typeHeader] ?? "").trim().toUpperCase() : null;
          if (songType != null && !["A", "B", "C"].includes(songType)) throw new ApiError(400, `第 ${index + 2} 行分类必须为 A、B 或 C`);
          parsedRows.push({ songId, name, artist, remark, songType });
        }
        const eventId = currentEventId(db);
        const songs = new Map(
          (db.query(`SELECT * FROM songs WHERE event_id = ? AND id IN (${[...seenIds].map(() => "?").join(",")})`).all(eventId, ...seenIds) as Array<Record<string, unknown>>).map((song) => [
            Number(song.id),
            song,
          ]),
        );
        const missing = [...seenIds].filter((id) => !songs.has(id)).sort((a, b) => a - b);
        if (missing.length) throw new ApiError(400, `当前曲池不存在以下曲目ID：${missing.slice(0, 10).join("、")}`);
        transaction(db, () => {
          for (const row of parsedRows) {
            const song = songs.get(row.songId)!;
            db.query("UPDATE songs SET song_name=?, artist=?, remark=?, song_type=?, updated_at=? WHERE id=?").run(
              row.name,
              row.artist,
              remarkHeader ? row.remark : song.remark,
              row.songType ?? song.song_type,
              utcNowSqlite(),
              row.songId,
            );
          }
        });
        return { updated: parsedRows.length, message: `已更新 ${parsedRows.length} 首曲目` };
      },
      { ...requireRolesBeforeValidation("admin", "pool_editor"), body: t.Object({ file: t.File() }) },
    );
}
