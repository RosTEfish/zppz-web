import { Elysia, t } from "elysia";
import { ApiError } from "../../core/errors.ts";
import { requireUser } from "../../core/session.ts";
import { utcNowSqlite } from "../../core/time.ts";
import { getDb, type Row } from "../../db/client.ts";
import {
  checkSong,
  createBanImport,
  enforceQueryRateLimit,
  normalizeText,
  publishBanImport,
  searchBanEntries,
  serializeImport,
  serializePreview,
} from "../../modules/banlist/service.ts";
import { requireRolesBeforeValidation, requireUserBeforeValidation } from "../authGuard.ts";
import { requireRoles } from "../helpers.ts";
import { importIdParam } from "../params.ts";

export function createBanlistRoutes() {
  return new Elysia({ name: "banlist-routes" })
    .post(
      "/api/v1/banlist/check",
      ({ request, body, set }) => {
        const db = getDb();
        const user = requireUser(db, request);
        enforceQueryRateLimit(user.id);
        set.headers["cache-control"] = "private, max-age=15";
        return checkSong(db, body.title, body.artist);
      },
      { ...requireUserBeforeValidation(), body: t.Object({ title: t.String({ minLength: 1, maxLength: 200 }), artist: t.String({ minLength: 1, maxLength: 200 }) }) },
    )
    .get(
      "/api/v1/banlist/search",
      ({ request, query, set }) => {
        const db = getDb();
        const user = requireUser(db, request);
        const title = query.title ?? "";
        const artist = query.artist ?? "";
        if (title.trim().length + artist.trim().length < 2) throw new ApiError(422, "至少输入两个字符后再搜索");
        enforceQueryRateLimit(user.id);
        set.headers["cache-control"] = "private, max-age=15";
        return searchBanEntries(db, title, artist);
      },
      { ...requireUserBeforeValidation(), query: t.Object({ title: t.Optional(t.String({ maxLength: 200 })), artist: t.Optional(t.String({ maxLength: 200 })) }) },
    )
    .get("/api/v1/admin/banlist", ({ request }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin"]);
      return (db.query("SELECT * FROM ban_imports ORDER BY created_at DESC, id DESC").all() as Array<Record<string, unknown>>).map(serializeImport);
    })
    .post(
      "/api/v1/admin/banlist/import",
      async ({ request, body }) => {
        const db = getDb();
        const user = requireUser(db, request);
        requireRoles(user, ["admin"]);
        const file = body.file;
        if (!file.name.toLowerCase().endsWith(".xlsx")) throw new ApiError(422, "请上传 .xlsx 格式的 Ban 曲文件");
        const raw = Buffer.from(await file.arrayBuffer());
        if (raw.length > 10 * 1024 * 1024) throw new ApiError(413, "Ban 曲 Excel 文件不能超过 10 MB");
        try {
          const record = await createBanImport(db, file.name, raw, user.id);
          return serializePreview(db, record);
        } catch (error) {
          throw new ApiError(400, error instanceof Error ? error.message : String(error));
        }
      },
      { ...requireRolesBeforeValidation("admin"), body: t.Object({ file: t.File() }) },
    )
    .get(
      "/api/v1/admin/banlist/:import_id/preview",
      ({ request, params }) => {
        const db = getDb();
        requireRoles(requireUser(db, request), ["admin"]);
        const record = db.query("SELECT * FROM ban_imports WHERE id = ?").get(Number(params.import_id)) as Record<string, unknown> | null;
        if (!record) throw new ApiError(404, "Ban 曲导入版本不存在");
        return serializePreview(db, record);
      },
      { ...requireRolesBeforeValidation("admin"), params: importIdParam },
    )
    .post(
      "/api/v1/admin/banlist/:import_id/publish",
      ({ request, params }) => {
        const db = getDb();
        requireRoles(requireUser(db, request), ["admin"]);
        return serializeImport(publishBanImport(db, Number(params.import_id)));
      },
      { ...requireRolesBeforeValidation("admin"), params: importIdParam },
    )
    // Admin-confirmed aliases feed the historical ban-matching data, and Python
    // still exposes this endpoint; keep it while that data is in use.
    .post(
      "/api/v1/admin/banlist/aliases",
      ({ request, body }) => {
        const db = getDb();
        const user = requireUser(db, request);
        requireRoles(user, ["admin"]);
        const entry = db.query("SELECT * FROM ban_entries WHERE id = ?").get(body.entry_id);
        if (!entry) throw new ApiError(404, "Ban 曲记录不存在");
        const now = utcNowSqlite();
        db.query(
          "INSERT OR IGNORE INTO ban_aliases (entry_id, song_name, artist, normalized_song_name, normalized_artist, source, confirmed_by_id, confirmed_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'admin', ?, ?, ?, ?)",
        ).run(body.entry_id, body.title.trim(), body.artist.trim(), normalizeText(body.title), normalizeText(body.artist), user.id, now, now, now);
        return { message: "Ban 曲别名已确认", entry_id: body.entry_id };
      },
      { ...requireRolesBeforeValidation("admin"), body: t.Object({ entry_id: t.Integer(), title: t.String({ minLength: 1, maxLength: 200 }), artist: t.String({ minLength: 1, maxLength: 200 }) }) },
    );
}
