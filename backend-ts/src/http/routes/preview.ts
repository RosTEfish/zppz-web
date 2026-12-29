import { existsSync } from "node:fs";
import { Elysia } from "elysia";
import { ApiError } from "../../core/errors.ts";
import { parseLocalAssetToken } from "../../modules/preview/tokens.ts";
import { getObjectStore } from "../../modules/storage/objectStorage.ts";
import { fileResponse } from "../helpers.ts";
import { signedTokenParam } from "../params.ts";

export function createPreviewRoutes() {
  return new Elysia({ name: "preview-routes" })
    .get(
      "/api/v1/preview-assets/:signed_token",
      ({ params }) => {
        if (getObjectStore().backend !== "local") throw new ApiError(404, "资源不存在");
        try {
          const parsed = parseLocalAssetToken(params.signed_token);
          const pathOnDisk = getObjectStore().pathFor(parsed.key);
          if (!existsSync(pathOnDisk)) throw new ApiError(404, "资源不存在");
          return fileResponse(pathOnDisk, { "cache-control": "private, max-age=60", "accept-ranges": "bytes" }, parsed.mime);
        } catch (error) {
          if (error instanceof Error && error.name === "TimeoutError") throw new ApiError(410, "预览地址已过期");
          throw new ApiError(404, "资源不存在");
        }
      },
      { params: signedTokenParam },
    );
}
