import { copyFileSync, createReadStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { getSettings, type Settings } from "../../core/config.ts";
import { contentDisposition } from "./downloads.ts";

export type ObjectInfo = { size: number; contentType: string };

export type ObjectStore = {
  backend: "local" | "r2";
  pathFor(key: string): string;
  head(key: string): Promise<ObjectInfo>;
  putFile(key: string, path: string, contentType: string, contentDispositionHeader?: string | null): Promise<void>;
  copy(sourceKey: string, targetKey: string, contentType: string, contentDispositionHeader?: string | null): Promise<void>;
  putBytes(key: string, data: Uint8Array | Buffer | string, contentType: string): Promise<void>;
  getBytes(key: string): Promise<Buffer>;
  openStream(key: string): Promise<ReadableStream<Uint8Array>>;
  listKeys(prefix: string): Promise<string[]>;
  delete(key: string): Promise<void>;
  downloadTo(key: string, target: string): Promise<void>;
  createUploadUrl(intentId: string, contentType: string, objectKey?: string | null): Promise<string>;
  createDownloadUrl(key: string, fileName: string): Promise<string | null>;
  createInlineUrl(key: string, contentType: string, expiresIn: number): Promise<string | null>;
  check(): Promise<void>;
};

function confine(key: string): string {
  const root = resolve(getSettings().dataDir);
  const path = resolve(root, key);
  if (path !== root && !path.startsWith(`${root}/`)) throw new Error("object key escapes data directory");
  return path;
}

class LocalObjectStore implements ObjectStore {
  backend = "local" as const;

  pathFor(key: string): string {
    return confine(key);
  }

  async head(key: string): Promise<ObjectInfo> {
    const path = this.pathFor(key);
    if (!existsSync(path) || !statSync(path).isFile()) throw new Error(key);
    return { size: statSync(path).size, contentType: "application/octet-stream" };
  }

  async putFile(key: string, path: string, _contentType = "application/octet-stream", _contentDispositionHeader?: string | null): Promise<void> {
    const target = this.pathFor(key);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(path, target);
  }

  async copy(sourceKey: string, targetKey: string, contentType = "application/octet-stream", contentDispositionHeader?: string | null): Promise<void> {
    await this.putFile(targetKey, this.pathFor(sourceKey), contentType, contentDispositionHeader);
  }

  async putBytes(key: string, data: Uint8Array | Buffer | string, _contentType = "application/octet-stream"): Promise<void> {
    const target = this.pathFor(key);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, data);
  }

  async getBytes(key: string): Promise<Buffer> {
    return readFileSync(this.pathFor(key));
  }

  async openStream(key: string): Promise<ReadableStream<Uint8Array>> {
    await this.head(key);
    return Bun.file(this.pathFor(key)).stream();
  }

  async listKeys(prefix: string): Promise<string[]> {
    const root = resolve(getSettings().dataDir);
    const base = resolve(root, prefix);
    if (base !== root && !base.startsWith(`${root}/`)) return [];
    if (existsSync(base) && statSync(base).isFile()) return [prefix.replace(/\/$/, "")];
    if (!existsSync(base)) return [];
    const keys: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = resolve(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else keys.push(path.slice(root.length + 1).replaceAll("\\", "/"));
      }
    };
    walk(base);
    return keys.sort();
  }

  async delete(key: string): Promise<void> {
    try {
      unlinkSync(this.pathFor(key));
    } catch {
      // missing objects are ignored
    }
  }

  async downloadTo(key: string, target: string): Promise<void> {
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(this.pathFor(key), target);
  }

  async createUploadUrl(intentId: string, _contentType = "application/octet-stream", _objectKey?: string | null): Promise<string> {
    return `${getSettings().apiPrefix}/submissions/upload-intents/${intentId}/content`;
  }

  async createDownloadUrl(): Promise<string | null> {
    return null;
  }

  async createInlineUrl(): Promise<string | null> {
    return null;
  }

  async check(): Promise<void> {
    mkdirSync(getSettings().dataDir, { recursive: true });
  }
}

type R2Settings = Pick<Settings, "r2BucketName" | "r2AccessKeyId" | "r2SecretAccessKey" | "r2AccountId" | "r2Endpoint">;

export class R2ObjectStore implements ObjectStore {
  backend = "r2" as const;
  private client: S3Client;
  private bucket: string;

  constructor(settings: R2Settings = getSettings()) {
    if (!settings.r2BucketName || !settings.r2AccessKeyId || !settings.r2SecretAccessKey || !settings.r2AccountId) {
      throw new Error("R2 object storage is not fully configured");
    }
    this.bucket = settings.r2BucketName;
    this.client = new S3Client({
      region: "auto",
      endpoint: settings.r2Endpoint,
      credentials: { accessKeyId: settings.r2AccessKeyId, secretAccessKey: settings.r2SecretAccessKey },
      // Presigned browser uploads must not carry an SDK-computed empty-body checksum.
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
      maxAttempts: 3,
      requestHandler: { connectionTimeout: 10_000, requestTimeout: 120_000 },
    });
  }

  pathFor(key: string): string {
    return key;
  }

  async head(key: string): Promise<ObjectInfo> {
    const response = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
    return { size: Number(response.ContentLength ?? 0), contentType: response.ContentType || "application/octet-stream" };
  }

  async putFile(key: string, path: string, contentType: string, contentDispositionHeader?: string | null): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: createReadStream(path),
        ContentLength: statSync(path).size,
        ContentType: contentType,
        ContentDisposition: contentDispositionHeader ?? undefined,
      }),
    );
  }

  async copy(sourceKey: string, targetKey: string, contentType: string, contentDispositionHeader?: string | null): Promise<void> {
    await this.client.send(
      new CopyObjectCommand({
        Bucket: this.bucket,
        Key: targetKey,
        CopySource: `${this.bucket}/${sourceKey.split("/").map(encodeURIComponent).join("/")}`,
        MetadataDirective: "REPLACE",
        ContentType: contentType,
        ContentDisposition: contentDispositionHeader ?? undefined,
      }),
    );
  }

  async putBytes(key: string, data: Uint8Array | Buffer | string, contentType: string): Promise<void> {
    await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: data, ContentType: contentType }));
  }

  async getBytes(key: string): Promise<Buffer> {
    const response = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    const bytes = await response.Body?.transformToByteArray();
    return Buffer.from(bytes ?? []);
  }

  async openStream(key: string): Promise<ReadableStream<Uint8Array>> {
    const response = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    if (!response.Body) throw new Error(`empty R2 response for ${key}`);
    return response.Body.transformToWebStream() as ReadableStream<Uint8Array>;
  }

  async listKeys(prefix: string): Promise<string[]> {
    const keys: string[] = [];
    let token: string | undefined;
    do {
      const response = await this.client.send(
        new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, ContinuationToken: token }),
      );
      for (const item of response.Contents ?? []) {
        if (item.Key) keys.push(item.Key);
      }
      token = response.IsTruncated ? response.NextContinuationToken : undefined;
    } while (token);
    return keys;
  }

  async delete(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  async downloadTo(key: string, target: string): Promise<void> {
    mkdirSync(dirname(target), { recursive: true });
    await Bun.write(target, new Response(await this.openStream(key)));
  }

  async createUploadUrl(_intentId: string, contentType: string, objectKey?: string | null): Promise<string> {
    if (!objectKey) throw new Error("object_key is required for R2 uploads");
    return getSignedUrl(
      this.client,
      new PutObjectCommand({ Bucket: this.bucket, Key: objectKey, ContentType: contentType }),
      { expiresIn: getSettings().r2UploadUrlTtlSeconds, signableHeaders: new Set(["content-type"]) },
    );
  }

  async createDownloadUrl(key: string, fileName: string): Promise<string | null> {
    return getSignedUrl(
      this.client,
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ResponseContentDisposition: contentDisposition(fileName),
      }),
      { expiresIn: getSettings().r2DownloadUrlTtlSeconds },
    );
  }

  async createInlineUrl(key: string, contentType: string, expiresIn: number): Promise<string | null> {
    return getSignedUrl(
      this.client,
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ResponseContentType: contentType,
        ResponseContentDisposition: "inline",
      }),
      { expiresIn },
    );
  }

  async check(): Promise<void> {
    await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
    const key = `healthchecks/${crypto.randomUUID().replaceAll("-", "")}`;
    await this.putBytes(key, "ok", "text/plain");
    try {
      const info = await this.head(key);
      if (info.size !== 2) throw new Error("R2 storage check returned an unexpected object size");
    } finally {
      await this.delete(key);
    }
  }
}

let cached: ObjectStore | null = null;

export function resetObjectStore(): void {
  cached = null;
}

export function setObjectStore(store: ObjectStore | null): void {
  cached = store;
}

export function getObjectStore(): ObjectStore {
  if (cached) return cached;
  const backend = getSettings().objectStorageBackend;
  if (backend !== "r2" && backend !== "local") throw new Error(`unsupported OBJECT_STORAGE_BACKEND: ${backend}`);
  cached = backend === "r2" ? new R2ObjectStore() : new LocalObjectStore();
  return cached;
}

export async function materializedObject(key: string, suffix = ""): Promise<{ path: string; cleanup: () => void }> {
  const store = getObjectStore();
  if (store.backend === "local") return { path: store.pathFor(key), cleanup: () => undefined };
  const dir = mkdtempSync(join(tmpdir(), "zppz-object-"));
  const path = join(dir, `object${suffix}`);
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  try {
    await store.downloadTo(key, path);
  } catch (error) {
    cleanup();
    throw error;
  }
  return { path, cleanup };
}
