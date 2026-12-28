/** Probe audio duration and maidata formatting for scripts/compare_backends.py. */

import { readFileSync } from "node:fs";
import { audioDuration } from "../modules/guessGame/importer.ts";
import { formatMaidataBytes } from "../modules/simai/maidataFormat.ts";

type AudioRequest = { path: string; name: string };
type MaidataRequest = { id: string; path: string };

const mode = process.argv[2];
const payload = JSON.parse(await Bun.stdin.text()) as { audio?: AudioRequest[]; maidata?: MaidataRequest[] };

if (mode === "audio") {
  const results = [];
  for (const item of payload.audio ?? []) {
    try {
      const duration = await audioDuration(item.path, item.name);
      results.push({ path: item.path, name: item.name, ok: true, duration });
    } catch (error) {
      results.push({
        path: item.path,
        name: item.name,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  console.log(JSON.stringify(results));
} else if (mode === "maidata") {
  const results = [];
  for (const item of payload.maidata ?? []) {
    try {
      const formatted = formatMaidataBytes(readFileSync(item.path));
      results.push({ id: item.id, ok: true, hex: Buffer.from(formatted).toString("hex") });
    } catch (error) {
      results.push({
        id: item.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  console.log(JSON.stringify(results));
} else {
  console.error("usage: bun src/cli/mediaProbe.ts audio|maidata");
  process.exit(2);
}
