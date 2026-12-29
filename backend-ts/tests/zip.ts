import { Uint8ArrayReader, Uint8ArrayWriter, ZipReader, ZipWriter } from "@zip.js/zip.js";

export type TestZipEntry = { name: string; data: Buffer | Uint8Array; stored?: boolean };

/** Build a ZIP archive for tests using the same zip.js implementation as production. */
export async function buildZip(entries: TestZipEntry[]): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const writer = new ZipWriter(
    new WritableStream<Uint8Array>({
      write(chunk) {
        chunks.push(chunk);
        size += chunk.byteLength;
      },
    }),
    { dataDescriptor: false, extendedTimestamp: false, lastModDate: new Date() },
  );
  for (const entry of entries) {
    await writer.add(entry.name, new Uint8ArrayReader(entry.data), { level: entry.stored === false ? 6 : 0 });
  }
  await writer.close();
  const result = Buffer.alloc(size);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

export async function readZipEntries(bytes: Uint8Array): Promise<Map<string, Buffer>> {
  const reader = new ZipReader(new Uint8ArrayReader(bytes));
  const entries = await reader.getEntries();
  const result = new Map<string, Buffer>();
  for (const entry of entries) {
    if (entry.directory || !entry.getData) continue;
    result.set(entry.filename, Buffer.from(await entry.getData(new Uint8ArrayWriter())));
  }
  await reader.close();
  return result;
}
