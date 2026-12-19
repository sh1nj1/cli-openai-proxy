import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { localClaudeUsage } from "./local-claude-usage.js";
import { collectSubscriptionUsage } from "./subscription-usage.js";

const reply = (rate_limits: unknown, available = true, id = "get_usage") => JSON.stringify({
  type: "control_response", response: { request_id: id, subtype: "success",
    response: { rate_limits_available: available, rate_limits } },
});

test("ignore unrelated frames and unsupported plans, keep partial aggregate windows", async () => {
  assert.deepEqual(await localClaudeUsage(async () =>
    ["noise", "null", reply({}, true, "initialize"), reply({}, false)].join("\n")), []);
  assert.deepEqual(await localClaudeUsage(async () => reply({ seven_day: { utilization: 0 } })), [
    { label: "Current session", usedPercent: null, resetsAt: null },
    { label: "Current week (all models)", usedPercent: 0, resetsAt: null },
  ]);
});

test("only local logins can fall back to Claude control requests", { skip: process.platform === "win32" }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "local-usage-"));
  const saved = process.env;
  process.env = { HOME: dir, PATH: dir, CLAUDE_CONFIG_DIR: dir, PROXY_ENVIRONMENT_MODE: "local",
    AUTH_ADMIN_KEYS: "private", CODEX_HOME: dir, PAPERCLIP_HOME: dir };
  t.after(async () => { process.env = saved; await rm(dir, { recursive: true, force: true }); });
  assert.deepEqual(await localClaudeUsage(), []);
  const reset = new Date(Date.now() + 3600000).toISOString();
  const output = reply({ five_hour: { utilization: 2, resets_at: reset }, seven_day: { utilization: 38 },
    seven_day_opus: { utilization: 50 }, account: "private" });
  await writeFile(join(dir, "claude"), `#!/bin/sh
set -e
test -z "$AUTH_ADMIN_KEYS"
read -r init
read -r usage
case "$init:$usage" in *initialize*get_usage*) echo '${output}' ;; *) exit 1 ;; esac
`, { mode: 0o700 });
  const read = async () => (await collectSubscriptionUsage(undefined, true))?.claude;
  const expected = { fiveHour: { remaining: 98, resetsAt: reset }, weekly: { remaining: 62 } };
  assert.deepEqual(await read(), expected);
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 401 }));
  await writeFile(join(dir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "expired" } }));
  assert.deepEqual(await read(), expected);
  process.env.CLAUDE_CODE_OAUTH_TOKEN = "shared";
  assert.equal(await read(), undefined);
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  process.env.PROXY_ENVIRONMENT_MODE = "isolated";
  assert.equal(await read(), undefined);
});
