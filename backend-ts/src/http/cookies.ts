import { getSettings } from "../core/config.ts";

export function sessionCookieHeader(token: string | null): string {
  const settings = getSettings();
  const parts = token
    ? [
        `${settings.sessionCookieName}=${token}`,
        "HttpOnly",
        `Max-Age=${settings.sessionExpireHours * 3600}`,
        "Path=/",
        "SameSite=lax",
      ]
    : [
        `${settings.sessionCookieName}=""`,
        `expires=${new Date().toUTCString()}`,
        "HttpOnly",
        "Max-Age=0",
        "Path=/",
        "SameSite=lax",
      ];
  if (settings.secureCookies) parts.push("Secure");
  return parts.join("; ");
}

export function setSessionCookie(set: { headers: Record<string, unknown> }, token: string | null): void {
  set.headers["set-cookie"] = sessionCookieHeader(token);
}
