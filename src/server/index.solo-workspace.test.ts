import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { resetCapturedProxySecrets } from "../config.js";
import { resetRequestIdentityForTests } from "../isolation/request-identity.js";
import { shutdownProvisioning } from "../provision/sync.js";
import { createApp } from "./index.js";
import { PROVISION_PREFIX } from "./provision-routes.js";

const SECRET = "s".repeat(40);
const ADMIN = "admin-key-123456";
const VARS = [
  "PROXY_ENVIRONMENT_MODE",
  "AUTH_ADMIN_KEYS",
  "USER_IDENTITY_HMAC_SECRET",
  "USER_API_KEYS",
  "PROVISION_SYNC",
  "PROVISION_STATE_DIR",
  "PROVISION_SKILLS_DIR",
  "PROVISION_WORKSPACE_ROOT",
] as const;

function signed(workspaceId: string | undefined, options: { secret?: string; userId?: string } = {}) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const userId = options.userId ?? "agent-5";
  const payload = workspaceId === undefined
    ? ["v1", "GET", PROVISION_PREFIX, timestamp, "tenant-a", userId]
    : ["v2", "GET", PROVISION_PREFIX, timestamp, "tenant-a", userId, workspaceId];
  const headers: Record<string, string> = {
    "x-cli-proxy-tenant-id": "tenant-a",
    "x-cli-proxy-user-id": userId,
    "x-cli-proxy-identity-timestamp": timestamp,
    "x-cli-proxy-identity-signature": createHmac("sha256", options.secret ?? SECRET)
      .update(payload.join("\n"))
      .digest("hex"),
  };
  if (workspaceId !== undefined) headers["x-cli-proxy-workspace-id"] = workspaceId;
  return headers;
}

describe("solo gateway agent workspaces", () => {
  const saved = new Map<string, string | undefined>();
  let dir: string;
  let server: Server | undefined;

  beforeEach(() => {
    for (const name of VARS) saved.set(name, process.env[name]);
    dir = mkdtempSync(path.join(tmpdir(), "solo-ws-"));
    process.env.AUTH_ADMIN_KEYS = ADMIN;
    process.env.PROVISION_SYNC = "1";
    process.env.PROVISION_STATE_DIR = path.join(dir, "state");
    process.env.PROVISION_SKILLS_DIR = path.join(dir, "skills");
    process.env.PROVISION_WORKSPACE_ROOT = path.join(dir, "workspaces");
    delete process.env.PROXY_ENVIRONMENT_MODE;
    delete process.env.USER_IDENTITY_HMAC_SECRET;
    delete process.env.USER_API_KEYS;
    resetCapturedProxySecrets();
    resetRequestIdentityForTests();
  });

  afterEach(async () => {
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
    await shutdownProvisioning();
    for (const name of VARS) {
      const value = saved.get(name);
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    resetCapturedProxySecrets();
    resetRequestIdentityForTests();
    rmSync(dir, { recursive: true, force: true });
  });

  async function status(headers: Record<string, string> = {}) {
    if (!server) {
      server = createApp().listen(0);
      await new Promise<void>((resolve) => server!.once("listening", () => resolve()));
    }
    const port = (server.address() as AddressInfo).port;
    const response = await fetch(`http://127.0.0.1:${port}${PROVISION_PREFIX}`, {
      headers: { authorization: `Bearer ${ADMIN}`, ...headers },
    });
    return { status: response.status, body: (await response.json()) as Record<string, any> };
  }

  test("gateway rejects an unknown environment mode at startup", () => {
    process.env.PROXY_ENVIRONMENT_MODE = "invalid";
    assert.throws(() => createApp(), /PROXY_ENVIRONMENT_MODE must be local or isolated/);
  });

  test("local mode refuses to start without a signing secret", () => {
    process.env.PROXY_ENVIRONMENT_MODE = "local";
    assert.throws(() => createApp(), /Local mode requires a solo gateway with USER_IDENTITY_HMAC_SECRET/);
  });

  test("local mode requires a signed v2 workspace and refuses legacy fallback", async () => {
    process.env.PROXY_ENVIRONMENT_MODE = "local";
    process.env.USER_IDENTITY_HMAC_SECRET = SECRET;
    assert.equal((await status()).status, 401);
    assert.equal((await status(signed(undefined))).status, 401);
    assert.equal((await status(signed("agent-5"))).body.workspace_id, "agent-5");
  });

  test("each signed agent workspace answers from its own state", async () => {
    process.env.USER_IDENTITY_HMAC_SECRET = SECRET;
    const codex = await status(signed("agent-5"));
    const claude = await status(signed("agent-6", { userId: "agent-6" }));
    assert.equal(codex.status, 200);
    assert.equal(codex.body.workspace_id, "agent-5");
    assert.equal(claude.body.workspace_id, "agent-6");
  });

  test("requests without identity headers keep the legacy HOME", async () => {
    process.env.USER_IDENTITY_HMAC_SECRET = SECRET;
    const legacy = await status();
    assert.equal(legacy.status, 200);
    assert.equal(legacy.body.workspace_id, null);
  });

  test("a valid v1 signature without a workspace stays in the legacy HOME", async () => {
    process.env.USER_IDENTITY_HMAC_SECRET = SECRET;
    process.env.PROXY_ENVIRONMENT_MODE = "isolated";
    const legacy = await status(signed(undefined));
    assert.equal(legacy.status, 200);
    assert.equal(legacy.body.workspace_id, null);
  });

  test("a bad signature is refused instead of falling back to the shared HOME", async () => {
    process.env.USER_IDENTITY_HMAC_SECRET = SECRET;
    const forged = await status(signed("agent-5", { secret: "x".repeat(40) }));
    assert.equal(forged.status, 401);
    assert.equal(forged.body.error.code, "invalid_workspace_identity");
  });

  test("without an identity secret the workspace header is ignored", async () => {
    const ignored = await status(signed("agent-5"));
    assert.equal(ignored.status, 200);
    assert.equal(ignored.body.workspace_id, null);
  });

  test("mapped user keys still require worker routing", () => {
    process.env.USER_API_KEYS = JSON.stringify([
      { key: "user-key-12345678", tenantId: "tenant-a", userId: "user-a" },
    ]);
    assert.throws(() => createApp(), /USER_API_KEYS requires active per-user worker routing/);
  });
});
