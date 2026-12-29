import { existsSync } from "node:fs";
import { basename, extname, resolve } from "node:path";
import { getSettings } from "../../core/config.ts";
import { ApiError } from "../../core/errors.ts";
import type { Row } from "../../db/client.ts";

export function listBackgrounds() {
  const dir = resolve(getSettings().assetsDir, "backgrounds");
  if (!existsSync(dir)) return [];
  return [...new Bun.Glob("*").scanSync({ cwd: dir })]
    .filter((name) => [".png", ".jpg", ".jpeg", ".webp", ".gif"].includes(extname(name).toLowerCase()))
    .sort()
    .map((file_name) => ({ file_name, url: `/api/v1/assets/backgrounds/${file_name}` }));
}

export function chartCoverFile(chart: Row): string {
  const file = resolve(getSettings().assetsDir, "guess-covers", basename(String(chart.cover_path)));
  if (!/\.(png|jpe?g|webp)$/i.test(file) || !existsSync(file)) throw new ApiError(404, "谱面封面不存在");
  return file;
}
