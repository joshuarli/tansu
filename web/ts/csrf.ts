const COOKIE = "__Host-tansu_csrf=";

/** The value for the `X-Tansu-CSRF` header, or null when the browser has no session. */
export function csrfToken(cookieHeader: string): string | null {
  const cookie = cookieHeader.split(";").map((part) => part.trim()).find((part) => part.startsWith(COOKIE));
  const value = cookie?.slice(COOKIE.length) ?? "";
  return value === "" ? null : decodeURIComponent(value);
}
