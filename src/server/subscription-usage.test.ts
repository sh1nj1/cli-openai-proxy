import assert from "node:assert/strict";
import { test } from "node:test";
import { runInWorkspace } from "../provision/workspace-context.js";
import { collectSubscriptionUsage } from "./subscription-usage.js";

const row = (label: string, usedPercent: number | null, resetsAt: string | null = null) =>
  ({ label, usedPercent, resetsAt, detail: "private" });

test("reports only aggregate windows, including both endpoints", async () => {
  const reset = new Date(Date.now() + 3600000).toISOString();
  const usage = await collectSubscriptionUsage({
    claude: async () => [row("Current session", 100, reset), row("Current week (all models)", 0), row("Extra usage", 88)],
    codex: async () => [row("5h limit", 12.1), row("Weekly limit", 70), row("Model · Weekly limit", 98)],
  });
  assert.ok(usage && Date.parse(usage.collectedAt));
  assert.deepEqual(usage, {
    collectedAt: usage.collectedAt,
    claude: { fiveHour: { remaining: 0, resetsAt: reset }, weekly: { remaining: 100 } },
    codex: { fiveHour: { remaining: 88 }, weekly: { remaining: 30 } },
  });
});

test("a failed provider does not suppress the other provider", async () => {
  const failed = async () => { throw new Error("private"); };
  const usage = await collectSubscriptionUsage({ claude: failed, codex: async () => [row("Weekly limit", 50)] });
  assert.deepEqual(usage?.codex, { weekly: { remaining: 50 } });
  assert.equal(usage?.claude, undefined);
  assert.equal(await collectSubscriptionUsage({
    claude: async () => [
      row("Current session", 12, "2000-01-01T00:00:00Z"),
      ...[null, NaN, -1, 101].map(value => row("Current week (all models)", value)),
    ],
    codex: failed,
  }), undefined);
});

test("isolated gateway reads both adapters and publishes only sanitized runtime data", async t => {
  const { mkdtemp, mkdir, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir, homedir } = await import("node:os");
  const { join } = await import("node:path");
  const { resolveManagedCodexHomeDir } = await import("@paperclipai/adapter-codex-local/server");
  const { startRuntimeManifest, refreshRuntimeManifest, runtimeManifest, resetRuntimeManifest } = await import("./runtime-manifest.js");
  const { notifyCredentialChange } = await import("../auth/credential-events.js");
  const dir = await mkdtemp(join(tmpdir(), "proxy-quota-"));
  const saved = { ...process.env };
  const env = { HOME: dir, USERPROFILE: dir, PAPERCLIP_HOME: join(dir, "custom"), PROXY_ENVIRONMENT_MODE: "isolated",
    CLAUDE_CODE_OAUTH_TOKEN: "test-token", CLAUDE_CODE_USE_BEDROCK: "0" };
  Object.assign(process.env, env);
  t.after(async () => {
    resetRuntimeManifest();
    for (const key of Object.keys(env)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    await rm(dir, { recursive: true, force: true });
  });
  assert.equal(homedir(), dir);
  const home = resolveManagedCodexHomeDir(process.env, "local");
  assert.ok(home.startsWith(dir));
  await mkdir(home, { recursive: true });
  await writeFile(join(home, "auth.json"), JSON.stringify({ tokens: { access_token: "test-token" } }));
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => Response.json(
    url.includes("anthropic.com")
      ? { five_hour: { utilization: 10 }, seven_day: { utilization: 55 } }
      : { rate_limit: { primary_window: { limit_window_seconds: 18000, used_percent: new Headers(init.headers).get("authorization") === "Bearer shared-token" ? 80 : 30 }, secondary_window: { limit_window_seconds: 604800, used_percent: 75 } } },
  ));
  const scoped = () => runInWorkspace("quota-test", () => collectSubscriptionUsage(undefined, true));
  assert.equal((await scoped())?.codex, undefined);
  startRuntimeManifest({ tools: false, subscriptions: true });
  await refreshRuntimeManifest();
  for (let i = 0; i < 100 && !runtimeManifest()?.subscriptionUsage; i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const usage = runtimeManifest()?.subscriptionUsage;
  assert.deepEqual(usage?.claude, { fiveHour: { remaining: 90 }, weekly: { remaining: 45 } });
  assert.deepEqual(usage?.codex, { fiveHour: { remaining: 70 }, weekly: { remaining: 25 } });
  const shared = resolveManagedCodexHomeDir({ ...process.env, PAPERCLIP_HOME: join(dir, ".paperclip") }, "local");
  assert.ok(shared.startsWith(dir));
  await mkdir(shared, { recursive: true });
  await writeFile(join(shared, "auth.json"), JSON.stringify({ tokens: { access_token: "shared-token", account_id: "test-account" } }));
  assert.deepEqual((await scoped())?.codex, { fiveHour: { remaining: 20 }, weekly: { remaining: 25 } });
  assert.deepEqual((await collectSubscriptionUsage())?.codex, usage?.codex);
  assert.deepEqual(await runInWorkspace("quota-test", async () => (await collectSubscriptionUsage())?.codex), usage?.codex);
  assert.deepEqual((await collectSubscriptionUsage(undefined, true))?.codex, (await scoped())?.codex);
  const reset = Math.floor(Date.now() / 1000) + 600;
  t.mock.method(globalThis, "fetch", async () => Response.json({ rate_limit: {
    primary_window: { limit_window_seconds: 604800, used_percent: 41, reset_at: reset },
    secondary_window: null,
  } }));
  assert.deepEqual((await collectSubscriptionUsage())?.codex, {
    weekly: { remaining: 59, resetsAt: new Date(reset * 1000).toISOString() },
  });
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 401 }));
  assert.equal((await collectSubscriptionUsage())?.codex, undefined);
  notifyCredentialChange();
  assert.equal(runtimeManifest()?.subscriptionUsage, undefined);
});

test("local Codex uses the host login and the reported duration, even for a single weekly window", async t => {
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const home = await mkdtemp(join(tmpdir(), "local-codex-"));
  const saved = process.env;
  process.env = { ...saved, CODEX_HOME: home, PROXY_ENVIRONMENT_MODE: "local", CLAUDE_CODE_USE_BEDROCK: "1" };
  t.after(async () => {
    process.env = saved;
    await rm(home, { recursive: true, force: true });
  });
  await writeFile(join(home, "auth.json"), JSON.stringify({ tokens: { access_token: "local-token" } }));
  const primary_window = { limit_window_seconds: 604800, used_percent: 57 };
  const rate_limit = { primary_window, secondary_window: null as typeof primary_window | null };
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer local-token");
    return Response.json({ rate_limit });
  });
  const read = async () => (await collectSubscriptionUsage(undefined, true))?.codex;
  assert.deepEqual(await read(), { weekly: { remaining: 43 } });
  rate_limit.secondary_window = { limit_window_seconds: 18000, used_percent: 12 };
  assert.deepEqual(await read(), { weekly: { remaining: 43 }, fiveHour: { remaining: 88 } });
  primary_window.limit_window_seconds = 86400;
  assert.deepEqual(await read(), { fiveHour: { remaining: 88 } });
});

test("missing credentials and local CLI unavailability omit usage", async t => {
  const { mkdtemp, mkdir, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "proxy-no-quota-"));
  const saved = { ...process.env };
  const env = {
    HOME: dir, USERPROFILE: dir, PATH: dir, CODEX_HOME: dir, PAPERCLIP_HOME: dir,
    PROXY_ENVIRONMENT_MODE: "isolated", CLAUDE_CONFIG_DIR: "",
    CLAUDE_CODE_OAUTH_TOKEN: "", CLAUDE_CODE_USE_BEDROCK: "0", ANTHROPIC_API_KEY: "",
  };
  Object.assign(process.env, env);
  t.after(async () => {
    for (const key of Object.keys(env)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    await rm(dir, { recursive: true, force: true });
  });
  assert.equal(await collectSubscriptionUsage(), undefined);
  // A host login on disk describes unscoped completions only.
  await mkdir(join(dir, ".claude"));
  await writeFile(join(dir, ".claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "disk-token" } }));
  t.mock.method(globalThis, "fetch", async () => Response.json({ five_hour: { utilization: 25 } }));
  assert.deepEqual((await collectSubscriptionUsage())?.claude, { fiveHour: { remaining: 75 } });
  assert.equal(await collectSubscriptionUsage(undefined, true), undefined);
  process.env.CLAUDE_CODE_OAUTH_TOKEN = "env-token";
  assert.deepEqual((await collectSubscriptionUsage(undefined, true))?.claude, { fiveHour: { remaining: 75 } });
  process.env.ANTHROPIC_API_KEY = "host-key";
  assert.equal(await collectSubscriptionUsage(), undefined);
  process.env.ANTHROPIC_API_KEY = process.env.CLAUDE_CODE_OAUTH_TOKEN = "";
  process.env.PROXY_ENVIRONMENT_MODE = "local";
  process.env.CLAUDE_CODE_USE_BEDROCK = "1";
  assert.equal(await collectSubscriptionUsage(), undefined);
});

test("a provisioned Claude run supplies quota when polling is forbidden", async t => {
  const { PaperclipRunner } = await import("../adapter/paperclip-runner.js");
  const { setCredential, clearAllCredentials } = await import("../auth/token-store.js");
  const { startRuntimeManifest, refreshRuntimeManifest, runtimeManifest, resetRuntimeManifest } = await import("./runtime-manifest.js");
  const { TRUST_COMPLETION_CALLERS_VAR } = await import("../config.js");
  const saved = { ...process.env };
  const env = { [TRUST_COMPLETION_CALLERS_VAR]: "1", ANTHROPIC_API_KEY: "", CLAUDE_CODE_USE_BEDROCK: "0",
    PROXY_ENVIRONMENT_MODE: "isolated", HOME: "/nonexistent-quota-test", PAPERCLIP_HOME: "/nonexistent-quota-test" };
  Object.assign(process.env, env);
  t.after(() => {
    resetRuntimeManifest();
    clearAllCredentials();
    for (const key of Object.keys(env)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
  const warnings: string[] = [];
  t.mock.method(console, "warn", (...args: string[]) => warnings.push(args.join(" ")));
  setCredential("claude", { envVar: "CLAUDE_CODE_OAUTH_TOKEN", value: "test-token" });
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 403 }));
  startRuntimeManifest({ tools: false, subscriptions: true, signedWorkspaces: true });
  await refreshRuntimeManifest();
  await collectSubscriptionUsage(undefined, true);
  assert.ok(warnings.includes("[usage] Claude quota unavailable 403"));
  t.mock.method(globalThis, "fetch", async () => { throw new Error("secret"); });
  await collectSubscriptionUsage(undefined, true);
  assert.ok(warnings.includes("[usage] Claude quota unavailable request failed"));
  assert.ok(!warnings.join("").includes("secret"));
  const runner = new PaperclipRunner(async ctx => {
    await ctx.onLog("stdout", JSON.stringify({ type: "rate_limit_event", rate_limit_info: {
      status: "allowed_warning", rateLimitType: "five_hour", utilization: 0.82,
      resetsAt: Math.floor(Date.now() / 1000) + 600,
    } }) + "\n");
    return { exitCode: 0, signal: null, timedOut: false };
  }, { engine: "cli", command: "claude" }, { engine: "claude" });
  await runner.start("test", {});
  assert.equal(runtimeManifest()?.subscriptionUsage?.claude?.fiveHour?.remaining, 18);
  clearAllCredentials();
  assert.equal(runtimeManifest()?.subscriptionUsage, undefined);
});
