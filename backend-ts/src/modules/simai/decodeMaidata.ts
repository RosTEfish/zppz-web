/**
 * Decode maidata.txt the way Python's utf-8-sig, utf-8, shift_jis, gbk order does.
 * The binary codec tables are generated from Python's `shift_jis` and `gbk` codecs
 * (see `scripts/compare_backends.py` for cross-backend fixtures) because TextDecoder's
 * accepted byte boundaries differ from Python's error handling.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

type CodecTable = { singles: Uint16Array; pairs: Uint16Array };

function loadTable(name: string): CodecTable {
  const raw = readFileSync(join(import.meta.dir, name));
  const bytes = new Uint8Array(raw.byteLength);
  bytes.set(raw);
  const view = new Uint16Array(bytes.buffer);
  return { singles: view.subarray(0, 256), pairs: view.subarray(256) };
}

const SHIFT_JIS = loadTable("shiftJisTable.bin");
const GBK = loadTable("gbkTable.bin");

function decodeUtf8(raw: Uint8Array, stripBom: boolean): string | null {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
    return stripBom && text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  } catch {
    return null;
  }
}

function decodeTable(raw: Uint8Array, table: CodecTable): string | null {
  let text = "";
  for (let index = 0; index < raw.length; ) {
    const lead = raw[index]!;
    const single = table.singles[lead]!;
    if (single !== 0xffff) {
      text += String.fromCharCode(single);
      index += 1;
      continue;
    }
    if (index + 1 >= raw.length) return null;
    const pair = table.pairs[(lead << 8) | raw[index + 1]!]!;
    if (pair === 0xffff) return null;
    text += String.fromCharCode(pair);
    index += 2;
  }
  return text;
}

export function decodeMaidataBytes(raw: Uint8Array): string {
  const utf8Sig = decodeUtf8(raw, true);
  if (utf8Sig !== null) return utf8Sig;
  const utf8 = decodeUtf8(raw, false);
  if (utf8 !== null) return utf8;
  const shiftJis = decodeTable(raw, SHIFT_JIS);
  if (shiftJis !== null) return shiftJis;
  const gbk = decodeTable(raw, GBK);
  if (gbk !== null) return gbk;
  throw new Error("maidata.txt 编码无法识别");
}
