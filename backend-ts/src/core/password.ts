import { createHash, createHmac } from "node:crypto";
import bcrypt from "bcryptjs";

const V2_RE =
  /^\$bcrypt-sha256\$v=(?<version>\d+),t=(?<ident>2b),r=(?<rounds>\d{1,2})\$(?<salt>[^$]{22})\$(?<digest>[^$]{31})$/;
const V1_RE =
  /^\$bcrypt-sha256\$(?<ident>2[ab]),(?<rounds>\d{1,2})\$(?<salt>[^$]{22})\$(?<digest>[^$]{31})$/;
const FINAL_SALT_CHARS = new Set([".", "O", "e", "u"]);

export async function hashPassword(password: string): Promise<string> {
  return Bun.password.hash(password);
}

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  if (storedHash.startsWith("$bcrypt-sha256$")) {
    return verifyPasslibBcryptSha256(password, storedHash);
  }
  if (storedHash.startsWith("$argon2")) {
    try {
      return await Bun.password.verify(password, storedHash);
    } catch {
      return false;
    }
  }
  if (storedHash.startsWith("$2a$") || storedHash.startsWith("$2b$") || storedHash.startsWith("$2y$")) {
    const normalized = storedHash.startsWith("$2y$") ? `$2b$${storedHash.slice(4)}` : storedHash;
    try {
      return bcrypt.compareSync(password, normalized);
    } catch {
      return false;
    }
  }
  return false;
}

export async function verifyAndUpdatePassword(
  password: string,
  storedHash: string,
): Promise<{ ok: boolean; updatedHash: string | null }> {
  const ok = await verifyPassword(password, storedHash);
  if (!ok) return { ok: false, updatedHash: null };
  if (storedHash.startsWith("$bcrypt-sha256$") || storedHash.startsWith("$2a$") || storedHash.startsWith("$2b$") || storedHash.startsWith("$2y$")) {
    return { ok: true, updatedHash: await hashPassword(password) };
  }
  return { ok: true, updatedHash: null };
}

function parsePasslibBcryptSha256(
  storedHash: string,
): { version: number; ident: string; rounds: number; salt: string; digest: string } | null {
  let match = V2_RE.exec(storedHash);
  let version = 2;
  if (!match) {
    match = V1_RE.exec(storedHash);
    version = 1;
  }
  if (!match?.groups) return null;
  if (version === 2 && Number(match.groups.version) !== 2) return null;
  const roundsText = match.groups.rounds ?? "";
  if (roundsText.length > 1 && roundsText.startsWith("0")) return null;
  const rounds = Number(roundsText);
  if (!(rounds >= 4 && rounds <= 31)) return null;
  return {
    version,
    ident: match.groups.ident ?? "2b",
    rounds,
    salt: match.groups.salt ?? "",
    digest: match.groups.digest ?? "",
  };
}

function passlibSecret(password: string, version: number, salt: string): Buffer | null {
  const secret = Buffer.from(password, "utf8");
  if (secret.includes(0)) return null;
  let digest: Buffer;
  if (version === 1) {
    digest = createHash("sha256").update(secret).digest();
  } else {
    if (![...salt].every((char) => char.charCodeAt(0) < 128)) return null;
    if (!FINAL_SALT_CHARS.has(salt.at(-1) ?? "")) return null;
    digest = createHmac("sha256", Buffer.from(salt, "ascii")).update(secret).digest();
  }
  return Buffer.from(digest.toString("base64"), "ascii");
}

export function verifyPasslibBcryptSha256(password: string, storedHash: string): boolean {
  const parsed = parsePasslibBcryptSha256(storedHash);
  if (!parsed) return false;
  const prehashed = passlibSecret(password, parsed.version, parsed.salt);
  if (!prehashed) return false;
  const embedded = `$${parsed.ident}$${String(parsed.rounds).padStart(2, "0")}$${parsed.salt}${parsed.digest}`;
  try {
    return bcrypt.compareSync(prehashed.toString("ascii"), embedded);
  } catch {
    return false;
  }
}
