import { basename, resolve } from "node:path";
import { Elysia, t } from "elysia";
import { ApiError } from "../../core/errors.ts";
import { getSettings } from "../../core/config.ts";
import { getDb } from "../../db/client.ts";
import { ensureCoverThumbnail } from "../../modules/assets/sync.ts";
import { chartPreviewManifest } from "../../modules/preview/service.ts";
import { MAX_BATCH_FILES, parseCsvIds, requireDownloadToken } from "../../modules/storage/downloads.ts";
import { setDownloadConfirmationCookie } from "../cookies.ts";
import { fileResponse } from "../helpers.ts";
import { chartIdParam, requestOrigin } from "../params.ts";
import { archiveBatchDownload, archiveBatchMetadata, archiveChartDownload, archiveChartMetadata, serializeArchiveChart } from "../remaining.ts";

export function createArchiveRoutes() {
  return new Elysia({ name: "archive-routes" })
    .get("/api/v1/guess-archive/editions", () => {
      const db = getDb();
      const rows = db
        .query("SELECT events.id, events.name, events.slug, COUNT(guess_charts.id) AS chart_count FROM events LEFT JOIN guess_charts ON guess_charts.event_id = events.id WHERE events.is_current = 0 GROUP BY events.id ORDER BY events.id DESC")
        .all();
      return rows;
    })
    .get(
      "/api/v1/guess-archive/charts",
      ({ query }) => {
        const db = getDb();
        const eventId = query.event_id;
        const rows = (
          eventId
            ? db.query("SELECT guess_charts.* FROM guess_charts JOIN events ON events.id = guess_charts.event_id WHERE events.is_current = 0 AND guess_charts.event_id = ? ORDER BY guess_charts.id").all(Number(eventId))
            : db.query("SELECT guess_charts.* FROM guess_charts JOIN events ON events.id = guess_charts.event_id WHERE events.is_current = 0 ORDER BY events.id DESC, guess_charts.id").all()
        ) as Array<Record<string, unknown>>;
        const payloads = rows.map((row) => serializeArchiveChart(db, row));
        const submitterId = query.submitter_user_id;
        if (submitterId == null) return payloads;
        return payloads.filter((row) => row.submitter_user_id === Number(submitterId));
      },
      { query: t.Object({ event_id: t.Optional(t.Numeric()), submitter_user_id: t.Optional(t.Numeric()) }) },
    )
    .get(
      "/api/v1/guess-archive/charts/:chart_id",
      ({ params }) => {
        const db = getDb();
        const chart = db.query("SELECT guess_charts.* FROM guess_charts JOIN events ON events.id = guess_charts.event_id WHERE guess_charts.id = ? AND events.is_current = 0").get(Number(params.chart_id)) as Record<string, unknown> | null;
        if (!chart) throw new ApiError(404, "谱面不存在");
        return serializeArchiveChart(db, chart);
      },
      { params: chartIdParam },
    )
    .get(
      "/api/v1/guess-archive/charts/:chart_id/cover",
      ({ params }) => {
        const db = getDb();
        const chart = db.query("SELECT * FROM guess_charts WHERE id = ?").get(Number(params.chart_id)) as Record<string, unknown> | null;
        if (!chart?.cover_path) throw new ApiError(404, "谱面封面不存在");
        return fileResponse(resolve(getSettings().assetsDir, "guess-covers", basename(String(chart.cover_path))), { "cache-control": "public, max-age=31536000, immutable" });
      },
      { params: chartIdParam },
    )
    .get(
      "/api/v1/guess-archive/charts/download.zip",
      async ({ query, cookie }) => {
        const db = getDb();
        const ids = parseCsvIds(query.ids ?? null, { required: true, maxItems: MAX_BATCH_FILES, emptyDetail: "请至少选择一张谱面", limitDetail: `一次最多选择 ${MAX_BATCH_FILES} 张谱面` })!;
        const charts = ids
          .map((id) => db.query("SELECT guess_charts.* FROM guess_charts JOIN events ON events.id = guess_charts.event_id WHERE guess_charts.id = ? AND events.is_current = 0").get(id) as Record<string, unknown> | null)
          .filter((row): row is Record<string, unknown> => Boolean(row));
        const token = requireDownloadToken(query.download_token ?? null);
        const response = await archiveBatchDownload(db, charts, ids.filter((id) => !charts.some((chart) => Number(chart.id) === id)));
        setDownloadConfirmationCookie(cookie, token);
        return response;
      },
      { query: t.Object({ ids: t.String(), download_token: t.Optional(t.String()) }) },
    )
    .get(
      "/api/v1/guess-archive/charts/download-metadata",
      async ({ query }) => {
        const db = getDb();
        const ids = parseCsvIds(query.ids ?? null, { required: true, maxItems: MAX_BATCH_FILES, emptyDetail: "请至少选择一张谱面", limitDetail: `一次最多选择 ${MAX_BATCH_FILES} 张谱面` })!;
        const charts = ids
          .map((id) => db.query("SELECT guess_charts.* FROM guess_charts JOIN events ON events.id = guess_charts.event_id WHERE guess_charts.id = ? AND events.is_current = 0").get(id) as Record<string, unknown> | null)
          .filter((row): row is Record<string, unknown> => Boolean(row));
        return archiveBatchMetadata(db, charts, ids.filter((id) => !charts.some((chart) => Number(chart.id) === id)), ids);
      },
      { query: t.Object({ ids: t.String() }) },
    )
    .get(
      "/api/v1/guess-archive/charts/:chart_id/cover-thumb",
      async ({ params }) => {
        const db = getDb();
        const chart = db.query("SELECT * FROM guess_charts WHERE id = ?").get(Number(params.chart_id)) as Record<string, unknown> | null;
        if (!chart?.cover_path) throw new ApiError(404, "谱面封面不存在");
        const file = resolve(getSettings().assetsDir, "guess-covers", basename(String(chart.cover_path)));
        const thumb = await ensureCoverThumbnail(file);
        return fileResponse(thumb || file, { "cache-control": "public, max-age=31536000, immutable" });
      },
      { params: chartIdParam },
    )
    .get(
      "/api/v1/guess-archive/charts/:chart_id/download",
      async ({ params }) => {
        const db = getDb();
        const chart = db.query("SELECT guess_charts.* FROM guess_charts JOIN events ON events.id = guess_charts.event_id WHERE guess_charts.id = ? AND events.is_current = 0").get(Number(params.chart_id)) as Record<string, unknown> | null;
        if (!chart) throw new ApiError(404, "谱面不存在");
        return archiveChartDownload(db, chart);
      },
      { params: chartIdParam },
    )
    .get(
      "/api/v1/guess-archive/charts/:chart_id/download-metadata",
      async ({ params }) => {
        const db = getDb();
        const chart = db.query("SELECT guess_charts.* FROM guess_charts JOIN events ON events.id = guess_charts.event_id WHERE guess_charts.id = ? AND events.is_current = 0").get(Number(params.chart_id)) as Record<string, unknown> | null;
        if (!chart) throw new ApiError(404, "谱面不存在");
        return archiveChartMetadata(db, chart);
      },
      { params: chartIdParam },
    )
    .get(
      "/api/v1/guess-archive/charts/:chart_id/preview-manifest",
      async ({ request, params, set }) => {
        const db = getDb();
        const chart = db.query("SELECT guess_charts.* FROM guess_charts JOIN events ON events.id = guess_charts.event_id WHERE guess_charts.id = ? AND events.is_current = 0").get(Number(params.chart_id)) as Record<string, unknown> | null;
        if (!chart) throw new ApiError(404, "谱面不存在");
        set.headers["cache-control"] = "private, no-store";
        return chartPreviewManifest(db, chart, requestOrigin(request));
      },
      { params: chartIdParam },
    );
}
