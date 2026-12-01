/**
 * Which local routes a relayed job may reach.
 *
 * The tunnel is an inbound channel from a remote system into this host, so it
 * is default-deny: only the routes Collavre actually drives are reachable. The
 * proxy's own API_KEYS / AUTH_ADMIN_KEYS checks still apply behind this.
 */
const RELAYED_ROUTES: RegExp[] = [
  /^\/health$/,
  /^\/health\/ready$/,
  /^\/v1\/models$/,
  /^\/v1\/chat\/completions$/,
  /^\/v1\/auth\/[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/,
  /^\/v1\/provision$/,
  /^\/v1\/provision\/[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/,
];

const ALLOWED_METHODS = new Set(["GET", "POST", "DELETE", "PUT", "PATCH"]);

export type PathDecision =
  | { allowed: true; pathname: string; search: string }
  | { allowed: false; reason: string };

/**
 * Validates a job's method and request target. Only an origin-form target
 * ("/path?query") is accepted; anything that could re-point the request at
 * another host, or whose pathname changes under URL normalization (dot
 * segments, encoded slashes, backslashes), is refused outright.
 */
export function checkJobTarget(method: string, target: string): PathDecision {
  if (!ALLOWED_METHODS.has(method)) return { allowed: false, reason: `method ${method} not allowed` };
  if (typeof target !== "string" || !target.startsWith("/") || target.startsWith("//")) {
    return { allowed: false, reason: "target must be an origin-form path" };
  }
  if (/[\\\s#]/.test(target) || /%2f|%5c|%2e/i.test(target)) {
    return { allowed: false, reason: "target contains forbidden characters" };
  }
  const queryAt = target.indexOf("?");
  const rawPath = queryAt === -1 ? target : target.slice(0, queryAt);
  const parsed = new URL(target, "http://relay.invalid");
  if (parsed.host !== "relay.invalid" || parsed.pathname !== rawPath) {
    return { allowed: false, reason: "target is not in normalized form" };
  }
  const pathname = parsed.pathname;
  if (RELAYED_ROUTES.some((re) => re.test(pathname))) {
    return { allowed: true, pathname, search: parsed.search };
  }
  return { allowed: false, reason: `route ${pathname} is not relayed` };
}
