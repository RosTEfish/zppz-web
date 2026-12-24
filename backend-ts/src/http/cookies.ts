import type { Cookie } from "elysia";
import { getSettings } from "../core/config.ts";

type CookieJar = Record<string, Cookie<unknown>>;

export function setSessionCookie(cookie: CookieJar, token: string | null): void {
  const settings = getSettings();
  const jar = cookie[settings.sessionCookieName];
  if (!jar) return;
  jar.set({
    value: token ?? "",
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: token ? settings.sessionExpireHours * 3600 : 0,
    secure: settings.secureCookies,
  });
}
