import { describe, expect, test } from "bun:test";
import { hashPassword, verifyAndUpdatePassword, verifyPassword, verifyPasslibBcryptSha256 } from "../src/core/password.ts";

const LEGACY_BCRYPT_2B = "$2b$04$W1vMpZb09cFHMyzA7AYD2OysHeQo2o9sqF5ZIJe8eSZ4AO3ipasfq";
const PASSLIB_BCRYPT_SHA256_V2 = "$bcrypt-sha256$v=2,t=2b,r=4$EDJ48AaOtkhYDdlHWxtpMO$oADsn4LmtxWoY9BgkZyBeSKUddIdHyu";
const PASSLIB_BCRYPT_SHA256_V2_DOCS = "$bcrypt-sha256$v=2,t=2b,r=12$n79VH.0Q2TMWmt3Oqt9uku$Kq4Noyk3094Y2QlB8NdRT8SvGiI4ft2";
const PASSLIB_BCRYPT_SHA256_V1 = "$bcrypt-sha256$2b,4$tMyvWlBgnT7fFtCUHwRlIu$1U/czUh/B1YZgfj3TbKkPKczEoHyUn.";
const PASSWORD = "secret123";

describe("password compatibility", () => {
  test("legacy passlib bcrypt-sha256 v2 verifies without Bun.password", async () => {
    expect(verifyPasslibBcryptSha256(PASSWORD, PASSLIB_BCRYPT_SHA256_V2)).toBe(true);
    expect(await verifyPassword(PASSWORD, PASSLIB_BCRYPT_SHA256_V2)).toBe(true);
    expect(await verifyPassword("wrong", PASSLIB_BCRYPT_SHA256_V2)).toBe(false);
    expect(await Bun.password.verify(PASSWORD, PASSLIB_BCRYPT_SHA256_V2)).toBe(false);
  });

  test("passlib docs vector and v1 verify", async () => {
    expect(await verifyPassword("password", PASSLIB_BCRYPT_SHA256_V2_DOCS)).toBe(true);
    expect(await verifyPassword(PASSWORD, PASSLIB_BCRYPT_SHA256_V1)).toBe(true);
  });

  test("plain bcrypt still verifies and upgrades", async () => {
    const result = await verifyAndUpdatePassword(PASSWORD, LEGACY_BCRYPT_2B);
    expect(result.ok).toBe(true);
    expect(result.updatedHash?.startsWith("$argon2id$")).toBe(true);
  });

  test("new hashes are argon2id and are not rewritten", async () => {
    const stored = await hashPassword(PASSWORD);
    expect(stored.startsWith("$argon2id$")).toBe(true);
    const result = await verifyAndUpdatePassword(PASSWORD, stored);
    expect(result).toEqual({ ok: true, updatedHash: null });
  });

  test("malformed bcrypt-sha256 hashes fail closed", async () => {
    expect(await verifyPassword(PASSWORD, "$bcrypt-sha256$v=2,t=2b,r=04$EDJ48AaOtkhYDdlHWxtpMO$oADsn4LmtxWoY9BgkZyBeSKUddIdHyu")).toBe(
      false,
    );
  });
});
