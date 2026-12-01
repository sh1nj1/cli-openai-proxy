import { hostname } from "os";
import path from "path";
import { homedir } from "os";

/**
 * Reverse-tunnel configuration.
 *
 * The tunnel lets a proxy behind an inbound-closed network serve a Collavre
 * instance by dialing out to it. Nothing here is required: an unset
 * COLLAVRE_URL leaves the proxy a plain HTTP server, exactly as before.
 */
export interface TunnelConfig {
  /** Collavre origin the proxy dials, without a trailing slash. */
  collavreUrl: string;
  /** Long-lived gateway credential supplied directly by the operator. */
  gatewayToken?: string;
  /** One-time token exchanged for a credential on first start. */
  registrationToken?: string;
  /** Where an exchanged credential is persisted (mode 0600). */
  credentialFile: string;
  /** Display name reported to Collavre at registration. */
  name: string;
  /** Jobs run at once; the poll asks for at most the free slots. */
  maxConcurrency: number;
  /** Whether /v1/auth/* and /v1/provision* may be relayed. */
  allowAdmin: boolean;
  /** Server-side long-poll hold, in seconds. */
  pollWaitSeconds: number;
}

export const DEFAULT_MAX_CONCURRENCY = 4;
export const DEFAULT_POLL_WAIT_SECONDS = 25;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

function truthy(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  return ["1", "true", "yes", "enabled"].includes(raw.trim().toLowerCase());
}

function falsy(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  return ["0", "false", "no", "disabled"].includes(raw.trim().toLowerCase());
}

function positiveInt(raw: string | undefined, fallback: number, max: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return Math.min(parsed, max);
}

/**
 * Validates and normalizes the Collavre URL.
 *
 * The tunnel carries prompts and, for admin routes, credentials, so plain HTTP
 * is refused unless the target is loopback (local development) or the operator
 * explicitly opts in with TUNNEL_ALLOW_INSECURE.
 */
export function normalizeCollavreUrl(raw: string, allowInsecure = false): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error(`COLLAVRE_URL is not a valid URL: ${raw}`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`COLLAVRE_URL must be http(s): ${raw}`);
  }
  if (url.username || url.password) {
    throw new Error("COLLAVRE_URL must not embed credentials");
  }
  if (url.protocol === "http:" && !allowInsecure && !LOOPBACK_HOSTS.has(url.hostname)) {
    throw new Error(
      "COLLAVRE_URL must use https (set TUNNEL_ALLOW_INSECURE=true to override for a trusted network)",
    );
  }
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/+$/, "");
}

/**
 * Reads tunnel settings from the environment. Returns null when COLLAVRE_URL is
 * unset (tunnel disabled). Secrets are passed in rather than read here because
 * the caller removes them from process.env at boot (see takeProxySecret).
 */
export function readTunnelConfig(
  env: NodeJS.ProcessEnv,
  secrets: { gatewayToken?: string; registrationToken?: string },
): TunnelConfig | null {
  const rawUrl = env.COLLAVRE_URL?.trim();
  if (!rawUrl) return null;

  const collavreUrl = normalizeCollavreUrl(rawUrl, truthy(env.TUNNEL_ALLOW_INSECURE));
  const gatewayToken = secrets.gatewayToken?.trim() || undefined;
  const registrationToken = secrets.registrationToken?.trim() || undefined;
  const credentialFile =
    env.TUNNEL_CREDENTIAL_FILE?.trim() ||
    path.join(homedir(), ".cli-openai-proxy", "tunnel-credential.json");

  return {
    collavreUrl,
    gatewayToken,
    registrationToken,
    credentialFile,
    name: env.TUNNEL_NAME?.trim() || hostname(),
    maxConcurrency: positiveInt(env.TUNNEL_MAX_CONCURRENCY, DEFAULT_MAX_CONCURRENCY, 64),
    // Admin relay defaults on: Collavre drives CLI login and provisioning
    // through it. The proxy still demands AUTH_ADMIN_KEYS on those routes.
    allowAdmin: !falsy(env.TUNNEL_ALLOW_ADMIN),
    pollWaitSeconds: positiveInt(env.TUNNEL_POLL_WAIT_SECONDS, DEFAULT_POLL_WAIT_SECONDS, 60),
  };
}

/** Loopback origin the relay replays jobs against. */
export function localTargetUrl(host: string, port: number): string {
  const trimmed = host.trim();
  if (trimmed === "" || trimmed === "0.0.0.0") return `http://127.0.0.1:${port}`;
  if (trimmed === "::" || trimmed === "[::]") return `http://[::1]:${port}`;
  const bracketed = trimmed.includes(":") && !trimmed.startsWith("[") ? `[${trimmed}]` : trimmed;
  return `http://${bracketed}:${port}`;
}
