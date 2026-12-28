/** Format maidata.txt chart bodies using MiaCode-style normalization. */

import {
  ChartNormalizationOptions,
  normalizeChartText,
} from "./chartNormalization.ts";
import { decodeMaidataBytes } from "./decodeMaidata.ts";

const INOTE_PATTERN =
  /(^&inote_([1-7])=)([\s\S]*?)(?=^&[A-Za-z0-9_]+=|(?![\s\S]))/gim;

function stripCrLfEnds(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && (text[start] === "\r" || text[start] === "\n")) start += 1;
  while (end > start && (text[end - 1] === "\r" || text[end - 1] === "\n")) end -= 1;
  return text.slice(start, end);
}

function normalizeInoteBody(body: string, options: ChartNormalizationOptions): string {
  /** Normalize one &inote_N= body; return original body on failure. */
  const stripped = stripCrLfEnds(body);
  if (!stripped.trim()) return body;

  // Charts often omit a trailing E; MiaCode whole-chart path always appends one.
  const result = normalizeChartText(stripped, null, options);
  if (!result.ok || !result.text.trim()) return body;

  // Prefer a leading newline after &inote_N= when the body is multi-line.
  const leading = body.startsWith("\n") || body.startsWith("\r\n") || stripped.includes("\n") ? "\n" : "";
  let text = result.text;
  if (!text.endsWith("\n")) text += "\n";
  return `${leading}${text}`;
}

export function formatMaidataText(
  text: string,
  options: ChartNormalizationOptions | null = null,
): string {
  /** Rewrite every &inote_N= body into MiaCode Format Chart form. */
  const opts = options ?? new ChartNormalizationOptions();
  return text.replace(INOTE_PATTERN, (_match, prefix: string, _n: string, body: string) => {
    return prefix + normalizeInoteBody(body, opts);
  });
}

export function formatMaidataBytes(raw: Uint8Array): Uint8Array {
  /** Decode, format inote bodies, and re-encode as UTF-8. */
  const text = decodeMaidataBytes(raw);
  const formatted = formatMaidataText(text);
  return new TextEncoder().encode(formatted);
}
