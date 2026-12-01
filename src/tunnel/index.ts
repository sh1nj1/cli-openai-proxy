import { takeProxySecret } from "../config.js";
import { localTargetUrl, readTunnelConfig } from "./config.js";
import { TunnelClient, type TunnelClientDeps } from "./client.js";

export { TunnelClient, TunnelConfigError } from "./client.js";
export { readTunnelConfig, localTargetUrl, normalizeCollavreUrl } from "./config.js";
export type { TunnelConfig } from "./config.js";

export interface TunnelSecrets {
  gatewayToken?: string;
  registrationToken?: string;
}

/**
 * Removes the tunnel credentials from process.env. Must run before anything
 * spawns a CLI child (preflight included), like the other proxy-only secrets.
 */
export function captureTunnelSecrets(): TunnelSecrets {
  return {
    gatewayToken: takeProxySecret("COLLAVRE_GATEWAY_TOKEN"),
    registrationToken: takeProxySecret("COLLAVRE_REGISTRATION_TOKEN"),
  };
}

/**
 * Starts the reverse tunnel when COLLAVRE_URL is configured. Returns null when
 * it is not. Configuration errors throw so the operator sees them at boot.
 */
export async function startTunnelFromEnv(options: {
  env: NodeJS.ProcessEnv;
  secrets: TunnelSecrets;
  host: string;
  port: number;
  deps?: Omit<TunnelClientDeps, "localBase">;
}): Promise<TunnelClient | null> {
  const config = readTunnelConfig(options.env, options.secrets);
  if (!config) return null;
  const client = new TunnelClient(config, { ...options.deps, localBase: localTargetUrl(options.host, options.port) });
  await client.start();
  return client;
}
