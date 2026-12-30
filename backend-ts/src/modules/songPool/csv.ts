import { Readable } from "node:stream";
import ExcelJS from "exceljs";
import { ApiError } from "../../core/errors.ts";

export function decodeSongPoolCsv(raw: Buffer): string {
  for (const encoding of ["utf-8", "gbk", "shift_jis"] as const) {
    try {
      const decoder = new TextDecoder(encoding === "utf-8" ? "utf-8" : encoding, { fatal: true });
      const text = decoder.decode(raw);
      return text.replace(/^\uFEFF/, "");
    } catch {
      continue;
    }
  }
  throw new ApiError(400, "CSV 编码无法识别，请使用 UTF-8、GBK 或 Shift-JIS");
}

export async function parseSongPoolCsv(text: string): Promise<{ headers: string[]; rows: Record<string, string>[] }> {
  const workbook = new ExcelJS.Workbook();
  await workbook.csv.read(Readable.from([text]));
  const sheet = workbook.worksheets[0];
  if (!sheet || sheet.rowCount < 1) return { headers: [], rows: [] };
  const headerRow = sheet.getRow(1);
  const headers: string[] = [];
  headerRow.eachCell({ includeEmpty: false }, (cell, col) => {
    headers[col - 1] = String(cell.value ?? "").trim();
  });
  const compactHeaders = headers.filter((header) => header);
  if (!compactHeaders.length) return { headers: [], rows: [] };
  const rows: Record<string, string>[] = [];
  sheet.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return;
    const record: Record<string, string> = {};
    let empty = true;
    compactHeaders.forEach((header, index) => {
      const value = row.getCell(index + 1).value;
      const textValue = value == null ? "" : String(value);
      record[header] = textValue;
      if (textValue.trim()) empty = false;
    });
    if (!empty) rows.push(record);
  });
  return { headers: compactHeaders, rows };
}

export async function writeSongPoolCsv(rows: Array<Array<string | number>>): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("songs");
  for (const row of rows) sheet.addRow(row);
  const body = Buffer.from(await workbook.csv.writeBuffer({ formatterOptions: { rowDelimiter: "\r\n" } }));
  const text = body.toString("utf8");
  const withNewline = text.endsWith("\r\n") ? text : `${text}\r\n`;
  return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(withNewline, "utf8")]);
}
