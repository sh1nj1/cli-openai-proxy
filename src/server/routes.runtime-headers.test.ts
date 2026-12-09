import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";

import { createApp } from "./index.js";
import { resetCapturedProxySecrets } from "../config.js";
import { engineRegistry } from "../auth/registry.js";
import { runnerFactory } from "../adapter/paperclip-registry.js";
import { PaperclipRunner, type AdapterExecute } from "../adapter/paperclip-runner.js";
import { runJob, type TunnelEvent } from "../tunnel/job-runner.js";
import {
  activeCompletionCount,
  refreshRuntimeManifest,
  resetRuntimeManifest,
  runtimeManifestDeps,
  type ExecFileLike,
} from "./runtime-manifest.js";

const savedCreate = runnerFactory.create;
const savedExecFile = runtimeManifestDeps.execFile;
const savedIds = engineRegistry.ids;

const deltaLine = JSON.stringify({
  type: "stream_event",
  event: { type: "content_block_delta", delta: { type: "text_delta", text: "Yo" } },
  session_id: "s", uuid: "u",
}) + "\n";
const resultLine = JSON.stringify({
  type: "result", subtype: "success", is_error: false, result: "Yo",
  session_id: "s", total_cost_usd: 0, duration_ms: 1, duration_api_ms: 1,
  num_turns: 1, usage: { input_tokens: 3, output_tokens: 1 }, modelUsage: {},
}) + "\n";

/** A runner that answers "Yo" after `gate` resolves, without spawning any CLI. */
function stubRunner(gate: Promise<void> = Promise.resolve()): void {
  const execute: AdapterExecute = async (ctx) => {
    await gate;
    await ctx.onLog("stdout", deltaLine);
    await ctx.onLog("stdout", resultLine);
    return { exitCode: 0, signal: null, timedOut: false, sessionId: "s", usage: { inputTokens: 3, outputTokens: 1 } };
  };
  runnerFactory.create = () => new PaperclipRunner(execute, { engine: "cli" });
}

async function seedEngineVersions(outputs: Record<string, string>): Promise<void> {
  engineRegistry.ids = () => ["claude", "codex", "codex_custom"];
  runtimeManifestDeps.execFile = ((file, args, _options, callback) => {
    const out = outputs[[file, ...args].join(" ")];
    queueMicrotask(() => out === undefined ? callback(new Error("ENOENT"), "", "") : callback(null, out, ""));
  }) as ExecFileLike;
  await refreshRuntimeManifest();
}

async function serve(fn: (base: string) => Promise<void>): Promise<void> {
  const server = createApp().listen(0);
  try {
    await new Promise<void>(resolve => server.once("listening", () => resolve()));
    await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    server.close();
  }
}

const chat = (base: string, model: string, stream: boolean) =>
  fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, stream, messages: [{ role: "user", content: "hi" }] }),
  });

describe("X-Runtime-Engine headers", () => {
  beforeEach(() => {
    resetCapturedProxySecrets();
    resetRuntimeManifest();
  });

  afterEach(() => {
    resetRuntimeManifest();
    runnerFactory.create = savedCreate;
    runtimeManifestDeps.execFile = savedExecFile;
    engineRegistry.ids = savedIds;
    resetCapturedProxySecrets();
  });

  test("a non-streaming response names the engine and its version", async () => {
    await seedEngineVersions({ "claude --version": "2.1.3 (Claude Code)" });
    stubRunner();
    await serve(async base => {
      const res = await chat(base, "paperclip/claude_local", false);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("x-runtime-engine"), "claude");
      assert.equal(res.headers.get("x-runtime-engine-version"), "2.1.3");
      const body = await res.json() as { choices: Array<{ message: { content: string } }> };
      assert.equal(body.choices[0]!.message.content, "Yo");
    });
  });

  test("a streaming response carries them on the flushed SSE head", async () => {
    await seedEngineVersions({ "codex --version": "codex-cli 0.61.0" });
    stubRunner();
    await serve(async base => {
      const res = await chat(base, "paperclip/codex_local/gpt-5", true);
      assert.equal(res.headers.get("content-type"), "text/event-stream");
      assert.equal(res.headers.get("x-runtime-engine"), "codex");
      assert.equal(res.headers.get("x-runtime-engine-version"), "0.61.0");
      assert.match(await res.text(), /data: \[DONE\]/);
    });
  });

  test("the engine is the registered engine name, and the version header is omitted when unknown", async () => {
    stubRunner();
    await serve(async base => {
      const res = await chat(base, "paperclip/codex_custom/provider/model", false);
      assert.equal(res.headers.get("x-runtime-engine"), "codex_custom");
      assert.equal(res.headers.has("x-runtime-engine-version"), false);
      await res.arrayBuffer();
    });
  });

  test("an unknown model gets no runtime headers", async () => {
    await serve(async base => {
      const res = await chat(base, "paperclip/nope", false);
      assert.equal(res.status, 404);
      assert.equal(res.headers.has("x-runtime-engine"), false);
      await res.arrayBuffer();
    });
  });

  test("slots.active counts a completion while it is in flight", async () => {
    let release!: () => void;
    stubRunner(new Promise<void>(resolve => { release = resolve; }));
    await serve(async base => {
      const pending = chat(base, "paperclip/claude_local", false);
      for (let i = 0; i < 50 && activeCompletionCount() === 0; i += 1) {
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      assert.equal(activeCompletionCount(), 1);
      release();
      await (await pending).arrayBuffer();
      for (let i = 0; i < 50 && activeCompletionCount() !== 0; i += 1) {
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      assert.equal(activeCompletionCount(), 0);
    });
  });

  test("the reverse tunnel relays both headers in the streamed head event", async () => {
    await seedEngineVersions({ "claude --version": "2.1.3 (Claude Code)" });
    stubRunner();
    await serve(async base => {
      const events: TunnelEvent[] = [];
      const outcome = await runJob(
        {
          id: "runtime-headers",
          method: "POST",
          path: "/v1/chat/completions",
          headers: { "content-type": "application/json" },
          body_base64: Buffer.from(JSON.stringify({
            model: "paperclip/claude_local", stream: true, messages: [{ role: "user", content: "hi" }],
          })).toString("base64"),
        },
        { localBase: base, postEvents: async (_id, batch) => { events.push(...batch); return "ok"; } },
      );
      assert.equal(outcome, "completed");
      const head = events.find(e => e.type === "head") as { headers: Record<string, string> };
      assert.equal(head.headers["x-runtime-engine"], "claude");
      assert.equal(head.headers["x-runtime-engine-version"], "2.1.3");
    });
  });
});
