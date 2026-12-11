import { test, describe, afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

import { createApp } from "./index.js";
import { resetCapturedProxySecrets } from "../config.js";
import { engineRegistry } from "../auth/registry.js";
import type { EngineAuthDescriptor, EngineAuthStatus } from "../auth/types.js";
import { resetEngineProbe, warmEngineProbe } from "./health.js";
import {
  refreshRuntimeManifest,
  resetRuntimeManifest,
  runtimeManifestDeps,
  setRuntimeSlotsMax,
  type ExecFileLike,
} from "./runtime-manifest.js";

const savedExecFile = runtimeManifestDeps.execFile;
const savedPlatform = runtimeManifestDeps.platform;

/** Seeds the runtime snapshot from canned CLI output instead of the host's real binaries. */
async function seedRuntime(): Promise<void> {
  runtimeManifestDeps.platform = () => "linux";
  const outputs: Record<string, string> = {
    "claude --version": "2.1.3 (Claude Code)",
    "nvidia-smi --query-gpu=name,memory.total --format=csv,noheader,nounits": "NVIDIA RTX 4090, 24576",
    "git --version": "git version 2.47.1",
  };
  runtimeManifestDeps.execFile = ((file, args, _options, callback) => {
    const out = outputs[[file, ...args].join(" ")];
    queueMicrotask(() => out === undefined
      ? callback(new Error("ENOENT"), "", "")
      : callback(null, out, ""));
  }) as ExecFileLike;
  await refreshRuntimeManifest();
}

const savedResolve = engineRegistry.resolve;
const savedIds = engineRegistry.ids;

/** Keeps the suite off the real CLIs — a probe here would spawn `codex login status`. */
function stubEngines(states: Record<string, EngineAuthStatus["state"]>): void {
  engineRegistry.ids = () => Object.keys(states);
  engineRegistry.resolve = (engine: string): EngineAuthDescriptor | null =>
    Object.hasOwn(states, engine)
      ? ({ engine, flows: [], checkStatus: async () => ({ state: states[engine] }) } as unknown as EngineAuthDescriptor)
      : null;
}

/** node:test runs with strict TS; the health bodies are asserted field by field. */
const jsonOf = async (res: Response): Promise<any> => await res.json();

async function serve(fn: (base: string, server: Server) => Promise<void>): Promise<void> {
  const app = createApp();
  const server = app.listen(0);
  try {
    await new Promise<void>(resolve => server.once("listening", () => resolve()));
    const { port } = server.address() as AddressInfo;
    await fn(`http://127.0.0.1:${port}`, server);
  } finally {
    server.close();
  }
}

describe("health endpoints", () => {
  beforeEach(() => {
    resetEngineProbe();
    resetCapturedProxySecrets();
    resetRuntimeManifest();
  });

  afterEach(() => {
    resetRuntimeManifest();
    runtimeManifestDeps.execFile = savedExecFile;
    runtimeManifestDeps.platform = savedPlatform;
    resetEngineProbe();
    resetCapturedProxySecrets();
    delete process.env.API_KEYS;
    delete process.env.AUTH_ADMIN_KEYS;
    engineRegistry.resolve = savedResolve;
    engineRegistry.ids = savedIds;
  });

  test("liveness answers unauthenticated and reveals nothing about the install", async () => {
    process.env.API_KEYS = "sk-health-liveness";
    stubEngines({ codex: "authenticated" });
    await serve(async base => {
      const res = await fetch(`${base}/health`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("cache-control"), "no-store");
      const body = await jsonOf(res);
      assert.deepEqual(Object.keys(body).sort(), ["capabilities", "role", "status", "uptimeSeconds"]);
      assert.equal(body.status, "ok");
      // A build constant, not install state: same answer on every deployment.
      assert.deepEqual(body.capabilities, { agentWorkspaces: true });
    });
  });

  // The reason liveness and readiness are separate paths at all: launchd, the
  // docker healthcheck and both installers restart on a failure here, and a
  // logged-out CLI is not something a restart fixes.
  test("liveness stays 200 when every engine is logged out", async () => {
    stubEngines({ codex: "unauthenticated", claude: "unauthenticated" });
    await warmEngineProbe();
    await serve(async base => {
      assert.equal((await fetch(`${base}/health`)).status, 200);
    });
  });

  test("readiness without a key gives the rollup and nothing more", async () => {
    process.env.API_KEYS = "sk-health-ready";
    stubEngines({ codex: "authenticated", claude: "unknown" });
    await warmEngineProbe();
    await serve(async base => {
      const res = await fetch(`${base}/health/ready`);
      assert.equal(res.status, 200, "an unauthenticated monitor must still be able to poll");
      const body = await jsonOf(res);
      assert.deepEqual(body, { status: "degraded", engines: { ready: 1, total: 2 } });
    });
  });

  test("readiness with a valid key names each engine", async () => {
    process.env.API_KEYS = "sk-health-detail";
    stubEngines({ codex: "authenticated", claude: "unknown" });
    await warmEngineProbe();
    await serve(async base => {
      const res = await fetch(`${base}/health/ready`, {
        headers: { Authorization: "Bearer sk-health-detail" },
      });
      assert.equal(res.status, 200);
      const body = await jsonOf(res);
      assert.equal(body.status, "degraded");
      assert.equal(body.engines.mode, "host");
      assert.equal(body.engines.stale, false);
      assert.equal(body.engines.items.codex.state, "authenticated");
      assert.equal(body.engines.items.claude.state, "unknown");
      assert.equal(body.features.apiKeyAuth, true);
      assert.equal(typeof body.version, "string");
      assert.equal(typeof body.usage.totalRequests, "number");
    });
  });

  test("readiness stays reachable and reports the login state when every engine is logged out", async () => {
    stubEngines({ codex: "unauthenticated", claude: "unauthenticated" });
    await warmEngineProbe();
    await serve(async base => {
      const res = await fetch(`${base}/health/ready`);
      assert.equal(res.status, 200);
      const body = await jsonOf(res);
      assert.equal(body.status, "degraded");
      assert.equal(body.engines.items.codex.state, "unauthenticated");
      assert.equal(body.engines.items.claude.state, "unauthenticated");
    });
  });

  test("an all-unknown host is degraded at 200, not down", async () => {
    stubEngines({ codex: "unknown", claude: "unknown" });
    await warmEngineProbe();
    await serve(async base => {
      const res = await fetch(`${base}/health/ready`);
      assert.equal(res.status, 200);
      assert.equal((await jsonOf(res)).status, "degraded");
    });
  });

  test("under per-user routing readiness refuses to answer for the host's engines", async () => {
    stubEngines({ codex: "unauthenticated" });
    await warmEngineProbe();
    const app = createApp();
    app.locals.userWorkerRouting = true;
    const server = app.listen(0);
    try {
      await new Promise<void>(resolve => server.once("listening", () => resolve()));
      const { port } = server.address() as AddressInfo;
      const res = await fetch(`http://127.0.0.1:${port}/health/ready`);
      assert.equal(res.status, 200);
      const body = await jsonOf(res);
      assert.equal(body.status, "ok");
      assert.equal(body.engines.mode, "per-user");
      assert.equal(body.engines.ready, undefined, "the gateway's own engines are not the answer here");
    } finally {
      server.close();
    }
  });
  test("an admin caller gets the runtime manifest with live slots", async () => {
    process.env.API_KEYS = "sk-health-runtime";
    process.env.AUTH_ADMIN_KEYS = "sk-health-admin";
    stubEngines({ claude: "authenticated" });
    await warmEngineProbe();
    await seedRuntime();
    setRuntimeSlotsMax(4);
    await serve(async base => {
      const body = await jsonOf(await fetch(`${base}/health/ready`, {
        headers: { Authorization: "Bearer sk-health-admin" },
      }));
      assert.equal(body.runtime.schema, 1);
      assert.match(body.runtime.collectedAt, /^\d{4}-\d\d-\d\dT/);
      assert.deepEqual(Object.keys(body.runtime).sort(), [
        "collectedAt", "cpuCount", "engines", "gpus", "labels", "memoryGb", "os", "schema", "slots", "tools",
      ]);
      assert.deepEqual(body.runtime.engines, { claude: "2.1.3" });
      assert.deepEqual(body.runtime.tools, { git: "2.47.1" });
      assert.deepEqual(body.runtime.gpus, [{ model: "NVIDIA RTX 4090", vramMiB: 24576 }]);
      assert.deepEqual(body.runtime.slots, { active: 0, max: 4 });
      const completion = await jsonOf(await fetch(`${base}/health/ready`, {
        headers: { Authorization: "Bearer sk-health-runtime" },
      }));
      assert.equal(completion.engines.mode, "host");
      assert.equal("runtime" in completion, false);
    });
  });

  test("an unauthenticated caller never sees the runtime manifest", async () => {
    process.env.API_KEYS = "sk-health-runtime-anon";
    stubEngines({ claude: "authenticated" });
    await warmEngineProbe();
    await seedRuntime();
    await serve(async base => {
      const body = await jsonOf(await fetch(`${base}/health/ready`));
      assert.deepEqual(body, { status: "ok", engines: { ready: 1, total: 1 } });
    });
  });

  test("runtime is omitted, not blocked on, before the first collection lands", async () => {
    stubEngines({ claude: "authenticated" });
    await warmEngineProbe();
    await serve(async base => {
      const body = await jsonOf(await fetch(`${base}/health/ready`));
      assert.equal(body.engines.mode, "host");
      assert.equal("runtime" in body, false);
    });
  });

  test("per-user mode includes runtime for an admin caller only", async () => {
    process.env.API_KEYS = "sk-health-runtime-per-user";
    process.env.AUTH_ADMIN_KEYS = "sk-health-admin-per-user";
    stubEngines({ claude: "authenticated" });
    await seedRuntime();
    const app = createApp();
    app.locals.userWorkerRouting = true;
    const server = app.listen(0);
    try {
      await new Promise<void>(resolve => server.once("listening", () => resolve()));
      const { port } = server.address() as AddressInfo;
      const trusted = await jsonOf(await fetch(`http://127.0.0.1:${port}/health/ready`, {
        headers: { Authorization: "Bearer sk-health-admin-per-user" },
      }));
      assert.equal(trusted.engines.mode, "per-user");
      assert.equal(trusted.runtime.schema, 1);
      assert.deepEqual(trusted.runtime.engines, { claude: "2.1.3" });
      const anonymous = await jsonOf(await fetch(`http://127.0.0.1:${port}/health/ready`));
      assert.equal("runtime" in anonymous, false);
    } finally {
      server.close();
    }
  });
});
