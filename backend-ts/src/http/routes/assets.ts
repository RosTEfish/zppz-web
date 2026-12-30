import { existsSync } from "node:fs";
import { basename, resolve } from "node:path";
import { Elysia } from "elysia";
import { ApiError } from "../../core/errors.ts";
import { getSettings } from "../../core/config.ts";
import { contentDisposition } from "../../modules/storage/downloads.ts";
import { fileResponse, latestFile } from "../helpers.ts";
import { fileParam } from "../params.ts";
import { listBackgrounds } from "./support.ts";

export function createAssetsRoutes() {
  return new Elysia({ name: "assets-routes" })
    .get("/api/v1/assets/rule", () => {
      const file = latestFile("rules", new Set([".pdf"]));
      return { available: Boolean(file), file_name: file ? file.split("/").at(-1) : "", url: file ? "/api/v1/assets/rule/download" : "" };
    })
    .get("/api/v1/assets/backgrounds", () => listBackgrounds())
    .get("/api/v1/assets/rule/download", () => {
      const file = latestFile("rules", new Set([".pdf"]));
      if (!file) throw new ApiError(404, "暂无规则文件");
      return fileResponse(file, { "cache-control": "no-cache", "content-encoding": "identity", "content-disposition": contentDisposition(basename(file)) }, "application/pdf");
    })
    .get("/api/v1/assets/rule/view", () => {
      const file = latestFile("rules", new Set([".pdf"]));
      if (!file) throw new ApiError(404, "暂无规则文件");
      return fileResponse(file, { "cache-control": "no-cache", "content-encoding": "identity" }, "application/pdf");
    })
    .get("/api/v1/assets/banlist", () => {
      const file = latestFile("banlists", new Set([".xlsx", ".xls", ".csv"]));
      return { available: Boolean(file), file_name: file ? basename(file) : "", url: file ? "/api/v1/assets/banlist/download" : "" };
    })
    .get("/api/v1/assets/banlist/download", () => {
      const file = latestFile("banlists", new Set([".xlsx", ".xls", ".csv"]));
      if (!file) throw new ApiError(404, "暂无 banlist 文件");
      const suffix = basename(file).toLowerCase();
      const mediaType = suffix.endsWith(".xlsx")
        ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        : suffix.endsWith(".xls")
          ? "application/vnd.ms-excel"
          : "text/csv; charset=utf-8";
      return fileResponse(file, { "cache-control": "public, max-age=300", "content-encoding": "identity", "content-disposition": contentDisposition(basename(file)) }, mediaType);
    })
    .get("/api/v1/assets/backgrounds/:file_name", ({ params }) => {
      const file = resolve(getSettings().assetsDir, "backgrounds", basename(params.file_name));
      if (!existsSync(file)) throw new ApiError(404, "背景不存在");
      return fileResponse(file, { "cache-control": "public, max-age=31536000, immutable", "content-encoding": "identity" });
    }, { params: fileParam })
    .get("/api/v1/assets/guess-covers/:file_name", ({ params }) => {
      const safe = basename(params.file_name);
      const file = resolve(getSettings().assetsDir, "guess-covers", safe);
      if (safe !== params.file_name || !existsSync(file)) throw new ApiError(404, "猜谱封面不存在");
      return fileResponse(file, { "cache-control": "public, max-age=31536000, immutable", "content-encoding": "identity" });
    }, { params: fileParam });
}
