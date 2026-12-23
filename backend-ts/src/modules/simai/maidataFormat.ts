/** Format maidata.txt chart bodies using MiaCode-style normalization. */

import {
  ChartNormalizationOptions,
  normalizeChartText,
} from "./chartNormalization.ts";

const INOTE_PATTERN =
  /(^&inote_([1-7])=)([\s\S]*?)(?=^&[A-Za-z0-9_]+=|(?![\s\S]))/gim;

function decodeWith(raw: Uint8Array, encoding: string): string | null {
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(raw);
  } catch {
    return null;
  }
}

function decodeUtf8Sig(raw: Uint8Array): string | null {
  const text = decodeWith(raw, "utf-8");
  if (text === null) return null;
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function decodeMaidata(raw: Uint8Array): string {
  const utf8Sig = decodeUtf8Sig(raw);
  if (utf8Sig !== null) return utf8Sig;
  const utf8 = decodeWith(raw, "utf-8");
  if (utf8 !== null) return utf8;
  const shiftJis = decodeWith(raw, "shift_jis");
  if (shiftJis !== null) return shiftJis;
  const gbk = decodeWith(raw, "gbk");
  if (gbk !== null) return gbk;
  throw new Error("maidata.txt 编码无法识别");
}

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
  const text = decodeMaidata(raw);
  const formatted = formatMaidataText(text);
  return new TextEncoder().encode(formatted);
}
