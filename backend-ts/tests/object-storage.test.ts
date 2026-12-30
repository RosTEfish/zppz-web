import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { R2ObjectStore } from "../src/modules/storage/objectStorage.ts";

type RecordedRequest = {
  method: string;
  path: string;
  headers: IncomingMessage["headers"];
  body: Buffer;
};

type S3Stub = { server: Server; endpoint: string; requests: RecordedRequest[] };

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function startS3Stub(): Promise<S3Stub> {
  const requests: RecordedRequest[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      requests.push({
        method: req.method ?? "",
        path: new URL(req.url ?? "/", "http://127.0.0.1").pathname,
        headers: req.headers,
        body: Buffer.concat(chunks),
      });
      res.writeHead(200, { ETag: '"stub-etag"' });
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("S3 stub failed to bind");
  return { server, endpoint: `http://127.0.0.1:${address.port}`, requests };
}

describe("R2 object storage", () => {
  test("putFile streams the file body with content metadata under Bun", async () => {
    // The regression this guards is the AWS SDK Node HTTP handler rejecting
    // Bun.file(path) (a Blob) as a PutObject Body under Bun.
    const stub = await startS3Stub();
    const dir = mkdtempSync(join(tmpdir(), "zppz-r2-put-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "member.zip");
    const payload = Buffer.concat([Buffer.from("PK\u0003\u0004chart-bytes-"), Buffer.from([0x00, 0xff, 0x7f, 0x80]), Buffer.from("end")]);
    writeFileSync(path, payload);

    const store = new R2ObjectStore({
      r2BucketName: "test-bucket",
      r2AccessKeyId: "test-access-key",
      r2SecretAccessKey: "test-secret-key",
      r2AccountId: "test-account",
      r2Endpoint: stub.endpoint,
    });

    await store.putFile("events/1/charts/member.zip", path, "application/zip", 'attachment; filename="chart.zip"');

    expect(stub.requests).toHaveLength(1);
    const request = stub.requests[0]!;
    expect(request.method).toBe("PUT");
    expect(request.path).toBe("/test-bucket/events/1/charts/member.zip");
    expect(request.headers["content-length"]).toBe(String(payload.length));
    expect(request.headers["content-type"]).toBe("application/zip");
    expect(request.headers["content-disposition"]).toBe('attachment; filename="chart.zip"');
    expect(request.body.equals(payload)).toBe(true);
  });
});
