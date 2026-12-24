import type { Cookie } from "elysia";
import { getSettings } from "../core/config.ts";
import { DOWNLOAD_CONFIRMATION_SECONDS, DOWNLOAD_COOKIE_PREFIX } from "../modules/storage/downloads.ts";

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

export function setDownloadConfirmationCookie(cookie: CookieJar, token: string | null): void {
  if (!token) return;
  const jar = cookie[`${DOWNLOAD_COOKIE_PREFIX}${token}`];
  if (!jar) return;
  jar.set({
    value: "1",
    maxAge: DOWNLOAD_CONFIRMATION_SECONDS,
    path: "/",
    sameSite: "lax",
    secure: getSettings().secureCookies,
  });
}
