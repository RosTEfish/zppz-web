import { ApiError } from "../../core/errors.ts";
import { TRACK_VALUES } from "../../../../shared/contracts.ts";

export { TRACK_VALUES };

export function normalizeTrack(track: unknown, fallback = "normal"): string {
  const value = String(track || fallback).trim().toLowerCase();
  if (!(TRACK_VALUES as readonly string[]).includes(value)) throw new ApiError(422, "投稿类型必须为 normal、j 或 exhibition");
  return value;
}

/** Parse the `tracks` comma list or single `track` query value into a unique track filter. */
export function parseTracks(tracks: string | null | undefined, track: string | null | undefined): string[] | null {
  if (tracks != null) {
    const selected: string[] = [];
    for (const item of tracks.split(",")) {
      const value = item.trim().toLowerCase();
      if (!value) continue;
      if (!(TRACK_VALUES as readonly string[]).includes(value)) throw new ApiError(422, "投稿类型必须为 normal、j 或 exhibition");
      if (!selected.includes(value)) selected.push(value);
    }
    if (!selected.length) throw new ApiError(422, "请至少选择一个赛道");
    return selected;
  }
  if (track) return [normalizeTrack(track)];
  return null;
}
