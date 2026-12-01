import { takeProxySecret } from "../config.js";
import { localTargetUrl, readTunnelConfig } from "./config.js";
import { TunnelClient, type TunnelClientDeps } from "./client.js";
import { applyGatewaySettings } from "./gateway-settings.js";

export { TunnelClient, TunnelConfigError } from "./client.js";
export { readTunnelConfig, localTargetUrl, normalizeCollavreUrl } from "./config.js";
export type { TunnelConfig } from "./config.js";

export interface TunnelSecrets {
  registrationToken?: string;
}

/**
 * Removes the tunnel secrets from process.env. Must run before anything
 * spawns a CLI child (preflight included), like the other proxy-only secrets.
 */
export function captureTunnelSecrets(): TunnelSecrets {
  // Taken only to delete it from the env; see PROXY_ONLY_SECRET_VARS.
  takeProxySecret("COLLAVRE_GATEWAY_TOKEN");
  return { registrationToken: takeProxySecret("COLLAVRE_REGISTRATION_TOKEN") };
}

/**
 * Connects to Collavre when COLLAVRE_URL is configured and installs the keys
 * it hands out. Must run before the gateway security init so that init sees
 * them; the caller starts the returned client once the local server listens.
 * Returns null when the tunnel is off. Configuration errors throw so the
 * operator sees them at boot.
 */
export async function prepareTunnelFromEnv(options: {
  env: NodeJS.ProcessEnv;
  secrets: TunnelSecrets;
  host: string;
  port: number;
  perUserWorkers: boolean;
  deps?: Omit<TunnelClientDeps, "localBase">;
}): Promise<TunnelClient | null> {
  const config = readTunnelConfig(options.env, options.secrets);
  if (!config) return null;
  const client = new TunnelClient(config, { ...options.deps, localBase: localTargetUrl(options.host, options.port) });
  const settings = await client.prepare();
  if (settings) {
    applyGatewaySettings(settings, {
      env: options.env,
      perUserWorkers: options.perUserWorkers,
      warn: options.deps?.warn ?? ((m) => console.error(m)),
    });
  }
  return client;
}
