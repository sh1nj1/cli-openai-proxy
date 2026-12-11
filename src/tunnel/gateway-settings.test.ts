import { describe, it, afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  applyGatewaySettings,
  MAX_TIMER_MS,
  parseGatewaySettings,
  parseTunnelTiming,
  type GatewaySettings,
} from "./gateway-settings.js";
import { resetCapturedProxySecrets, takeProxySecret } from "../config.js";

const SECRET = "s".repeat(32);

function settings(overrides: Partial<GatewaySettings> = {}): GatewaySettings {
  return {
    adminKey: "adm",
    completionKey: "cmp",
    identitySecret: SECRET,
    workspaceMode: "shared",
    provisioning: true,
    tunnel: null,
    ...overrides,
  };
}

describe("parseGatewaySettings", () => {
  it("maps the wire format", () => {
    assert.deepEqual(
      parseGatewaySettings({
        admin_key: " adm ",
        completion_key: "cmp",
        identity_secret: SECRET,
        workspace_mode: "per_user",
        provisioning: true,
      }),
      settings({ workspaceMode: "per_user" }),
    );
  });

  it("treats missing optional fields as absent and anything but per_user as shared", () => {
    assert.deepEqual(parseGatewaySettings({ admin_key: "adm", completion_key: " ", workspace_mode: "x" }), {
      adminKey: "adm",
      completionKey: null,
      identitySecret: null,
      workspaceMode: "shared",
      provisioning: false,
      tunnel: null,
    });
  });

  it("maps Collavre's job timing", () => {
    assert.deepEqual(
      parseGatewaySettings({ admin_key: "adm", tunnel: { heartbeat_ms: 10_000, liveness_ms: 60_000 } })?.tunnel,
      { heartbeatMs: 10_000, livenessMs: 60_000 },
    );
  });

  it("rejects bodies without an admin key", () => {
    for (const body of [null, "x", {}, { admin_key: "" }, { admin_key: 1 }]) {
      assert.equal(parseGatewaySettings(body), null);
    }
  });
});

describe("parseTunnelTiming", () => {
  it("ignores timing it cannot honour, so the defaults apply", () => {
    for (const value of [
      undefined,
      "x",
      {},
      { heartbeat_ms: 10_000 },
      { heartbeat_ms: "10000", liveness_ms: 60_000 },
      { heartbeat_ms: 10_000, liveness_ms: 1.5 },
      { heartbeat_ms: 0, liveness_ms: 60_000 },
      { heartbeat_ms: 999, liveness_ms: 60_000 },
      { heartbeat_ms: 10_000, liveness_ms: 10_000 },
      { heartbeat_ms: MAX_TIMER_MS + 1, liveness_ms: MAX_TIMER_MS + 2 },
    ]) {
      assert.equal(parseTunnelTiming(value), null, JSON.stringify(value));
    }
  });
});

describe("applyGatewaySettings", () => {
  const keys = ["API_KEYS", "AUTH_ADMIN_KEYS", "USER_API_KEYS", "USER_IDENTITY_HMAC_SECRET"];
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const key of keys) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    resetCapturedProxySecrets();
  });
  afterEach(() => {
    resetCapturedProxySecrets();
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  function apply(s: GatewaySettings, env: NodeJS.ProcessEnv = {}, perUserWorkers = false): string[] {
    const warnings: string[] = [];
    applyGatewaySettings(s, { env, perUserWorkers, warn: (m) => warnings.push(m) });
    return warnings;
  }

  it("adds the keys next to operator-configured ones and enables provisioning", () => {
    process.env.API_KEYS = "other, cmp";
    process.env.AUTH_ADMIN_KEYS = "ops";
    const env: NodeJS.ProcessEnv = {};
    assert.match(apply(settings(), env).join("\n"), /AUTH_TRUST_COMPLETION_CALLERS=1/);
    assert.equal(takeProxySecret("API_KEYS"), "other,cmp");
    assert.equal(takeProxySecret("AUTH_ADMIN_KEYS"), "ops,adm");
    assert.equal(process.env.API_KEYS, undefined);
    assert.equal(env.PROVISION_SYNC, "1");
    assert.equal(env.AUTH_TRUST_COMPLETION_CALLERS, undefined);
  });

  it("trusts completion callers when Collavre is the only one", () => {
    process.env.API_KEYS = "cmp";
    const env: NodeJS.ProcessEnv = {};
    assert.deepEqual(apply(settings(), env), []);
    assert.equal(env.AUTH_TRUST_COMPLETION_CALLERS, "1");
  });

  it("keeps an explicit AUTH_TRUST_COMPLETION_CALLERS", () => {
    const env: NodeJS.ProcessEnv = { AUTH_TRUST_COMPLETION_CALLERS: "0" };
    assert.deepEqual(apply(settings(), env), []);
    assert.equal(env.AUTH_TRUST_COMPLETION_CALLERS, "0");
  });

  it("withholds trust when completions are open or per-user keys exist", () => {
    const open: NodeJS.ProcessEnv = {};
    assert.match(apply(settings({ completionKey: null }), open).join("\n"), /Claude login stays refused/);
    assert.equal(open.AUTH_TRUST_COMPLETION_CALLERS, undefined);

    resetCapturedProxySecrets();
    process.env.USER_API_KEYS = "[]";
    const perUser: NodeJS.ProcessEnv = {};
    apply(settings(), perUser);
    assert.equal(perUser.AUTH_TRUST_COMPLETION_CALLERS, undefined);
  });

  it("keeps an explicit PROVISION_SYNC and skips a missing completion key", () => {
    const env: NodeJS.ProcessEnv = { PROVISION_SYNC: "0" };
    apply(settings({ completionKey: null, provisioning: true }), env);
    assert.equal(env.PROVISION_SYNC, "0");
    assert.equal(takeProxySecret("API_KEYS"), undefined);
  });

  it("leaves provisioning alone when Collavre does not ask for it", () => {
    const env: NodeJS.ProcessEnv = {};
    apply(settings({ provisioning: false }), env);
    assert.equal(env.PROVISION_SYNC, undefined);
  });

  it("installs the identity secret on a solo gateway so agents get their own workspace", () => {
    assert.deepEqual(apply(settings()), []);
    assert.equal(takeProxySecret("USER_IDENTITY_HMAC_SECRET"), SECRET);
  });

  it("installs the identity secret with per-user workers, replacing a stale value", () => {
    process.env.USER_IDENTITY_HMAC_SECRET = "stale".repeat(8);
    const warnings = apply(settings({ workspaceMode: "per_user" }), {}, true);
    assert.equal(takeProxySecret("USER_IDENTITY_HMAC_SECRET"), SECRET);
    assert.match(warnings.join("\n"), /differs from Collavre/);

    assert.deepEqual(apply(settings({ workspaceMode: "per_user" }), {}, true), []);
  });

  it("skips a missing identity secret and warns when Collavre expects per-user workspaces", () => {
    const warnings = apply(settings({ identitySecret: null, workspaceMode: "per_user" }));
    assert.equal(takeProxySecret("USER_IDENTITY_HMAC_SECRET"), undefined);
    assert.match(warnings.join("\n"), /USER_WORKER_MODE is off/);
  });
});
