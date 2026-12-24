import { readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { formatNaiveJson } from "../core/time.ts";
import { getSettings } from "../core/config.ts";
import { getDb } from "../db/client.ts";
import { getObjectStore } from "../modules/storage/objectStorage.ts";
import { buildZip, zipResponse } from "./zipHelpers.ts";
import { isExtractedStorage, loadManifest, materializedMembers } from "../modules/storage/chartStorage.ts";
import { buildPublicPackage } from "../modules/guessGame/importer.ts";

export function loveBucket(level: string, override?: unknown): "below_14" | "at_least_14" {
  if (override === "below_14" || override === "at_least_14") return override;
  const match = String(level ?? "").normalize("NFKC").match(/\d+(?:\.\d+)?/);
  if (!match) return "at_least_14";
  return Number(match[0]) < 14 ? "below_14" : "at_least_14";
}

export function chartVisible(chart: Record<string, unknown>, publicOnly: boolean): boolean {
  if (!publicOnly) return true;
  return ["admin", "j", "exhibition"].includes(String(chart.source_submission_type));
}

export function serializeChart(db: ReturnType<typeof getDb>, chart: Record<string, unknown>, userId: number | null, includePrivate = false) {
  const votes = db.query("SELECT vote_type, COUNT(*) AS n FROM guess_votes WHERE chart_id = ? GROUP BY vote_type").all(chart.id as number) as Array<{
    vote_type: string;
    n: number;
  }>;
  const counts = { love: 0, funny: 0 };
  for (const row of votes) counts[row.vote_type as "love" | "funny"] = row.n;
  const myVotes = userId
    ? (db.query("SELECT vote_type FROM guess_votes WHERE chart_id = ? AND user_id = ?").all(chart.id as number, userId) as Array<{ vote_type: string }>).map(
        (row) => row.vote_type,
      )
    : [];
  const duration =
    chart.source_submission_id && ["normal", "j", "exhibition"].includes(String(chart.source_submission_type))
      ? ((db.query("SELECT track_duration_seconds FROM submissions WHERE id = ?").get(chart.source_submission_id as number) as { track_duration_seconds: number | null } | null)
          ?.track_duration_seconds ?? null)
      : null;
  const coverStem = chart.cover_path ? basename(String(chart.cover_path)).replace(/\.[^.]+$/, "") : "";
  const payload: Record<string, unknown> = {
    id: chart.id,
    title: chart.title,
    author: chart.author,
    level: chart.level,
    lane: chart.lane,
    guess_group_key: chart.guess_group_key,
    source_submission_type: chart.source_submission_type,
    source_level_slot: chart.source_level_slot,
    cover_path: chart.cover_path ? `/api/v1/guess-game/charts/${chart.id}/cover?v=${coverStem}` : "",
    cover_thumb_path: chart.cover_path ? `/api/v1/guess-game/charts/${chart.id}/cover-thumb?v=${coverStem}` : "",
    is_self_selected: Boolean(chart.is_self_selected),
    track_duration_seconds: duration,
    is_long_track: Boolean(duration != null && Number(duration) > 240),
    plays: chart.plays,
    created_at: formatNaiveJson(String(chart.created_at)),
    love_votes: counts.love,
    funny_votes: counts.funny,
    my_votes: myVotes,
    love_vote_bucket: loveBucket(String(chart.level), chart.love_vote_bucket_override),
  };
  if (includePrivate) {
    payload.designer = chart.designer;
    payload.source_submission_id = chart.source_submission_id;
    payload.storage_path = chart.storage_path;
    payload.cover_path = chart.cover_path;
    payload.love_vote_bucket_override = chart.love_vote_bucket_override;
    delete payload.cover_thumb_path;
  }
  return payload;
}

export async function chartZip(db: ReturnType<typeof getDb>, charts: Array<Record<string, unknown>>, missing: number[], fileName: string) {
  const entries = [];
  for (const chart of charts) {
    const storage = String(chart.storage_path || "");
    if (isExtractedStorage(storage)) {
      const manifest = await loadManifest(storage);
      const materialized = await materializedMembers(manifest);
      const files: Record<string, string> = {};
      for (const [output, member] of manifest.publicFiles) if (materialized.files[member]) files[output] = materialized.files[member]!;
      const tmp = resolve(getSettings().dataDir, "tmp", `${chart.id}.zip`);
      await buildPublicPackage(tmp, files);
      entries.push({ name: `${chart.id}-${chart.title}.zip`.replace(/[\\/:*?"<>|]/g, "_"), data: readFileSync(tmp), stored: true });
      materialized.cleanup();
    } else if (storage) {
      try {
        entries.push({ name: `${chart.id}.zip`, data: await getObjectStore().getBytes(storage), stored: true });
      } catch {
        missing.push(Number(chart.id));
      }
    }
  }
  if (missing.length) entries.push({ name: "_下载报告.txt", data: Buffer.from(`缺少谱面：${missing.join(", ")}`), stored: false });
  return zipResponse(await buildZip(entries), fileName);
}
