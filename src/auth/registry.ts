/**
 * Engine → auth-flow registry. Mirrors paperclip-registry's role for runs: one
 * place that maps a caller-visible engine name to the CLI-specific machinery,
 * so routes stay engine-agnostic and a new CLI is one entry.
 */

import { CodexApiKeySession, commandRunner } from "./adapters/codex-api-key.js";
import { CodexCustomApiKeySession } from "./adapters/codex-custom-api-key.js";
import { CodexDeviceAuthSession } from "./adapters/codex-device-auth.js";
import { ClaudeApiKeySession } from "./adapters/claude-api-key.js";
import { CLAUDE_OAUTH_TOKEN_ENV, ClaudeSetupTokenSession } from "./adapters/claude-setup-token.js";
import { getProvisionedGateway, hasCredential, hasInjectableCredential } from "./token-store.js";
import { TRUST_COMPLETION_CALLERS_VAR, trustsCompletionCallers } from "../config.js";
import type { EngineAuthDescriptor, EngineAuthStatus } from "./types.js";

const STATUS_TIMEOUT_MS = 15_000;

const firstLine = (text: string): string => text.trim().split("\n")[0]?.trim() ?? "";

async function claudeStatus(): Promise<EngineAuthStatus> {
  if (hasInjectableCredential("claude")) {
    return { state: "authenticated", source: "provisioned" };
  }
  if (process.env[CLAUDE_OAUTH_TOKEN_ENV] || process.env.ANTHROPIC_API_KEY) {
    return { state: "authenticated", source: "host", detail: "credential supplied via environment" };
  }
  try {
    const { exitCode, stdout } = await commandRunner.run(
      "claude", ["auth", "status", "--json"], null, STATUS_TIMEOUT_MS,
    );
    if (exitCode === 0 || exitCode === 1) {
      const status: { loggedIn?: unknown } | null = JSON.parse(stdout);
      if (exitCode === 0 && status?.loggedIn === true) return { state: "authenticated", source: "host" };
      if (exitCode === 1 && status?.loggedIn === false) return { state: "unauthenticated" };
    }
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") {
      return { state: "unknown", detail: "claude CLI not found on the service PATH" };
    }
  }
  return { state: "unknown", detail: "`claude auth status` did not report a login state" };
}

/**
 * codex exposes a real check, so its status is definitive — but only when the CLI
 * actually answered. A run that timed out or was killed produces no verdict, and
 * reporting that as `unauthenticated` would send the caller through a login flow
 * it may not need.
 */
async function codexStatus(): Promise<EngineAuthStatus> {
  try {
    const result = await commandRunner.run("codex", ["login", "status"], null, STATUS_TIMEOUT_MS);
    // codex reports status on stderr in some versions, stdout in others.
    const detail = firstLine(result.stdout) || firstLine(result.stderr) || undefined;
    if (result.exitCode === 0) return { state: "authenticated", source: "host", detail };
    // A null code means the CLI was signalled rather than exiting on its own, so
    // it never reported anything. runCommand rejects the timeout it causes itself;
    // this covers a kill from outside this process.
    if (result.exitCode === null) {
      return { state: "unknown", detail: detail ?? "`codex login status` was terminated before it reported" };
    }
    return { state: "unauthenticated", detail };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      state: "unknown",
      // A raw "spawn codex ENOENT" reads like a proxy bug; name the actual
      // operator problem (the CLI is missing from the service PATH) instead.
      detail: message.includes("ENOENT") ? "codex CLI not found on the service PATH" : message,
    };
  }
}

/**
 * Unlike claude and codex, this engine has no host-side credential to be unsure
 * about: a custom gateway exists only if it was provisioned through this API, so
 * "not provisioned" is a definitive `unauthenticated` rather than `unknown`.
 */
async function codexCustomStatus(): Promise<EngineAuthStatus> {
  const gateway = getProvisionedGateway("codex_custom");
  if (gateway) {
    return { state: "authenticated", source: "provisioned", detail: `routing to ${gateway.baseUrl}` };
  }
  // Held but unusable: the key can only reach the CLI through a completion
  // child's environment, and that injection is withheld until the operator
  // declares those callers trusted. Saying "authenticated" here would advertise
  // a credential no run can spend.
  if (hasCredential("codex_custom") && !trustsCompletionCallers()) {
    return {
      state: "unauthenticated",
      detail:
        `A gateway is provisioned but withheld from runs: set ${TRUST_COMPLETION_CALLERS_VAR}=1 ` +
        "to declare that every completion caller may read it.",
    };
  }
  return {
    state: "unauthenticated",
    detail: "No gateway provisioned. Submit an API key and `base_url` through this API.",
  };
}

const REGISTRY: Record<string, EngineAuthDescriptor> = {
  claude: {
    engine: "claude",
    flows: [
      {
        // paste-code stays first: it was this engine's only flow before api-key
        // existed, and the default is what a caller naming no flow still gets.
        flow: "paste-code",
        // `claude setup-token` prints its token instead of persisting it, so the
        // proxy must hold it and inject it into every run.
        injectsCredential: true,
        createSession: () => new ClaudeSetupTokenSession(),
      },
      {
        flow: "api-key",
        // Same custody as paste-code: the claude CLI has no api-key login
        // command, so the proxy holds the key and injects it as ANTHROPIC_API_KEY.
        injectsCredential: true,
        createSession: () => new ClaudeApiKeySession(),
      },
    ],
    checkStatus: claudeStatus,
  },
  codex: {
    engine: "codex",
    flows: [
      // api-key stays first: it was this engine's only flow before device-code
      // existed, and the default is what a caller naming no flow still gets.
      { flow: "api-key", createSession: () => new CodexApiKeySession() },
      // ChatGPT subscription login. Both flows end in ~/.codex, written by the CLI.
      { flow: "device-code", createSession: () => new CodexDeviceAuthSession() },
    ],
    checkStatus: codexStatus,
  },
  codex_custom: {
    engine: "codex_custom",
    flows: [
      {
        flow: "api-key",
        // No `codex login` equivalent exists for a custom provider: its table in
        // config.toml reads the key from an env var, so the proxy holds it and
        // injects it per run — the same custody as the claude flows.
        injectsCredential: true,
        // The endpoint is the caller's choice, so the key alone is not a
        // complete submission.
        requiresBaseUrl: true,
        createSession: () => new CodexCustomApiKeySession(),
      },
    ],
    checkStatus: codexCustomStatus,
  },
};

export const AUTH_ENGINE_IDS: string[] = Object.keys(REGISTRY);

function lookup(engine: string): EngineAuthDescriptor | null {
  return Object.hasOwn(REGISTRY, engine) ? REGISTRY[engine]! : null;
}

/**
 * Mutable holder wrapping the lookup. Callers go through this object so tests can
 * substitute a fake engine: ESM module namespace properties are read-only, so a
 * plain object property is the only injection seam (same pattern as runnerFactory).
 */
export const engineRegistry: {
  resolve: (engine: string) => EngineAuthDescriptor | null;
  ids: () => string[];
} = {
  resolve: lookup,
  ids: () => AUTH_ENGINE_IDS,
};

export function resolveEngine(engine: string): EngineAuthDescriptor | null {
  return engineRegistry.resolve(engine);
}
