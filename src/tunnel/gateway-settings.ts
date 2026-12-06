import {
  addProxySecretKeys,
  setProxySecret,
  takeProxySecret,
  TRUST_COMPLETION_CALLERS_VAR,
} from "../config.js";

/**
 * Settings Collavre hands the proxy over the authenticated tunnel
 * (GET /gateway_tunnel/config). They replace the keys an operator used to copy
 * by hand from the gateway form into API_KEYS, AUTH_ADMIN_KEYS and
 * USER_IDENTITY_HMAC_SECRET, where a single typo broke the gateway.
 */
export interface GatewaySettings {
  adminKey: string;
  completionKey: string | null;
  identitySecret: string | null;
  workspaceMode: "shared" | "per_user";
  provisioning: boolean;
  /** Null when this Collavre predates the timing contract: built-in defaults apply. */
  tunnel: TunnelTiming | null;
}

/**
 * Job timing Collavre sets, so the proxy's heartbeat always fits the liveness
 * window Collavre judges a running job by.
 */
export interface TunnelTiming {
  /** Upload silence after which a running job sends an empty heartbeat batch. */
  heartbeatMs: number;
  /** Collavre fails a running job with no event or heartbeat for this long. */
  livenessMs: number;
}

const MIN_HEARTBEAT_MS = 1_000;
/** Largest delay setTimeout honours; Node fires anything above it after 1 ms. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

function positiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

/** Null for a missing or unusable timing block; the defaults then apply. */
export function parseTunnelTiming(value: unknown): TunnelTiming | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const heartbeatMs = positiveInteger(raw.heartbeat_ms);
  const livenessMs = positiveInteger(raw.liveness_ms);
  if (heartbeatMs === null || livenessMs === null) return null;
  if (heartbeatMs < MIN_HEARTBEAT_MS || heartbeatMs > MAX_TIMER_MS || livenessMs <= heartbeatMs) return null;
  return { heartbeatMs, livenessMs };
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** Returns null for a body that does not carry at least an admin key. */
export function parseGatewaySettings(body: unknown): GatewaySettings | null {
  if (!body || typeof body !== "object") return null;
  const raw = body as Record<string, unknown>;
  const adminKey = optionalString(raw.admin_key);
  if (!adminKey) return null;
  return {
    adminKey,
    completionKey: optionalString(raw.completion_key),
    identitySecret: optionalString(raw.identity_secret),
    workspaceMode: raw.workspace_mode === "per_user" ? "per_user" : "shared",
    provisioning: raw.provisioning === true,
    tunnel: parseTunnelTiming(raw.tunnel),
  };
}

/**
 * Installs the settings as proxy-only secrets. Must run before the gateway
 * security init reads them. Keys are added to any the operator configured so
 * other callers keep working; the identity secret must equal Collavre's, so it
 * replaces a stale env value. An explicit PROVISION_SYNC or
 * AUTH_TRUST_COMPLETION_CALLERS still wins.
 */
export function applyGatewaySettings(
  settings: GatewaySettings,
  options: { env: NodeJS.ProcessEnv; perUserWorkers: boolean; warn: (message: string) => void },
): void {
  // Read before Collavre's key is merged in: it decides who else can call.
  const otherCallers = hasOtherCompletionCallers(settings.completionKey);
  addProxySecretKeys("AUTH_ADMIN_KEYS", [settings.adminKey]);
  if (settings.completionKey) addProxySecretKeys("API_KEYS", [settings.completionKey]);

  // Both modes need it: workers route users by it, and a solo gateway uses it
  // to give each Collavre agent its own workspace HOME.
  if (settings.identitySecret) {
    const configured = takeProxySecret("USER_IDENTITY_HMAC_SECRET")?.trim();
    if (configured && configured !== settings.identitySecret) {
      options.warn("[tunnel] USER_IDENTITY_HMAC_SECRET differs from Collavre's identity secret; using Collavre's");
    }
    setProxySecret("USER_IDENTITY_HMAC_SECRET", settings.identitySecret);
  }
  if (settings.workspaceMode === "per_user" && !options.perUserWorkers) {
    options.warn("[tunnel] Collavre expects per-user workspaces but USER_WORKER_MODE is off; requests share one workspace");
  }

  if (settings.provisioning && options.env.PROVISION_SYNC === undefined) options.env.PROVISION_SYNC = "1";

  // Collavre both provisions credentials (admin key) and writes every prompt
  // (completion key), so "completion callers are as trusted as the admin" holds
  // by construction. It stops holding once anyone else can reach completions.
  if (options.env[TRUST_COMPLETION_CALLERS_VAR] === undefined) {
    if (settings.completionKey && !otherCallers) {
      options.env[TRUST_COMPLETION_CALLERS_VAR] = "1";
    } else {
      options.warn(
        `[tunnel] completion callers other than Collavre can reach this proxy; Claude login stays ` +
          `refused until ${TRUST_COMPLETION_CALLERS_VAR}=1 is set explicitly`,
      );
    }
  }
}

/** True when completions are open or accept a key that is not Collavre's. */
function hasOtherCompletionCallers(collavreKey: string | null): boolean {
  if (!collavreKey) return true;
  const keys = (takeProxySecret("API_KEYS") ?? "").split(",").map((key) => key.trim()).filter(Boolean);
  return keys.some((key) => key !== collavreKey) || Boolean(takeProxySecret("USER_API_KEYS")?.trim());
}
