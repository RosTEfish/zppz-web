import { createHmac, timingSafeEqual } from "node:crypto";
import { getSettings } from "../../core/config.ts";

function b64url(data: Buffer): string {
  return data.toString("base64url");
}

export function signPreviewToken(key: string, mime: string, expiresAt: Date): string {
  const payload = Buffer.from(JSON.stringify({ exp: Math.floor(expiresAt.getTime() / 1000), key, mime }), "utf8");
  // Python json.dumps(..., separators=(",", ":"), sort_keys=True)
  const sorted = Buffer.from(
    JSON.stringify({ exp: Math.floor(expiresAt.getTime() / 1000), key, mime }, Object.keys({ exp: 1, key: 1, mime: 1 }).sort()),
    "utf8",
  );
  void payload;
  const encoded = Buffer.from(sorted.toString("utf8")).toString("base64url");
  const signature = createHmac("sha256", getSettings().secretKey).update(encoded).digest();
  return `${encoded}.${b64url(signature)}`;
}

export function parseLocalAssetToken(token: string): { key: string; mime: string } {
  try {
    const [encodedText, signatureText] = token.split(".", 2);
    if (!encodedText || !signatureText) throw new Error("invalid");
    const expected = createHmac("sha256", getSettings().secretKey).update(encodedText).digest();
    const supplied = Buffer.from(signatureText, "base64url");
    if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) throw new Error("invalid");
    const payload = JSON.parse(Buffer.from(encodedText, "base64url").toString("utf8")) as { key: string; mime: string; exp: number };
    if (Number(payload.exp) < Math.floor(Date.now() / 1000)) {
      const error = new Error("expired");
      error.name = "TimeoutError";
      throw error;
    }
    return { key: String(payload.key), mime: String(payload.mime) };
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") throw error;
    throw new Error("invalid preview asset token");
  }
}
