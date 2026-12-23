import { test } from "node:test";
import assert from "node:assert/strict";
import { PaperclipRunner, type AdapterExecute } from "./paperclip-runner.js";
import { AdapterRunError } from "./adapter-error.js";
import type { ClaudeCliStreamEvent, ClaudeCliResult } from "../types/claude-cli.js";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { runInWorkspace } from "../provision/workspace-context.js";
import { clearAllCredentials, setCredential } from "../auth/token-store.js";
import { TRUST_COMPLETION_CALLERS_VAR } from "../config.js";

const deltaLine = JSON.stringify({
  type: "stream_event",
  event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hi" } },
  session_id: "s", uuid: "u",
}) + "\n";
const resultLine = JSON.stringify({
  type: "result", subtype: "success", is_error: false, result: "Hi",
  session_id: "s", total_cost_usd: 0, duration_ms: 1, duration_api_ms: 1,
  num_turns: 1, usage: { input_tokens: 5, output_tokens: 1 }, modelUsage: {},
}) + "\n";

test("streams onLog stdout through the parser and emits events, then close(0)", async () => {
  const fakeExecute: AdapterExecute = async (ctx) => {
    assert.equal(ctx.config.engine, "cli", "must pin CLI lane");
    // Raw prompt must NOT go through promptTemplate (the adapter renders {{...}} there).
    assert.notEqual(ctx.config.promptTemplate, "hello prompt", "raw prompt must not sit in promptTemplate");
    assert.equal(
      (ctx.context as Record<string, unknown>).paperclipTaskMarkdown,
      "hello prompt",
      "raw prompt goes through the non-templated task context section",
    );
    await ctx.onLog("stdout", deltaLine);
    await ctx.onLog("stdout", resultLine);
    return { exitCode: 0, signal: null, timedOut: false, sessionId: "s",
      usage: { inputTokens: 5, outputTokens: 1 } };
  };

  const runner = new PaperclipRunner(fakeExecute, { engine: "cli", command: "claude" });
  const deltas: string[] = [];
  const results: ClaudeCliResult[] = [];
  const closeCode = new Promise<number | null>((resolve) => {
    runner.on("content_delta", (ev: ClaudeCliStreamEvent) => { deltas.push(ev.event.delta?.text || ""); });
    runner.on("result", (r: ClaudeCliResult) => { results.push(r); });
    runner.on("close", (code: number | null) => resolve(code));
  });

  await runner.start("hello prompt", {});
  const code = await closeCode;

  assert.deepEqual(deltas, ["Hi"]);
  assert.ok(results.length > 0, "result event fired");
  assert.equal(results[0].usage.output_tokens, 1);
  assert.equal(code, 0);
});

test("stamps the result with the main chain model the init message named", async () => {
  // `modelUsage` keys by model rather than by chain, so nothing in the result
  // says which model ran the main chain — but the run opens by announcing it,
  // and the top-level `usage` totals that pricing has to attribute are that
  // chain's alone.
  const initLine = JSON.stringify({
    type: "system", subtype: "init", model: "claude-opus-5", session_id: "s",
  }) + "\n";
  const fakeExecute: AdapterExecute = async (ctx) => {
    await ctx.onLog("stdout", initLine);
    await ctx.onLog("stdout", resultLine);
    return { exitCode: 0, signal: null, timedOut: false, sessionId: "s",
      usage: { inputTokens: 5, outputTokens: 1 } };
  };

  const runner = new PaperclipRunner(fakeExecute, { engine: "cli", command: "claude" });
  const results: ClaudeCliResult[] = [];
  const closed = new Promise<void>((resolve) => {
    runner.on("result", (r: ClaudeCliResult) => { results.push(r); });
    runner.on("close", () => resolve());
  });

  await runner.start("hello prompt", {});
  await closed;

  assert.equal(results[0].mainChainModel, "claude-opus-5");
});

test("preserves {{ }} template delimiters verbatim and disables session persistence", async () => {
  const rawPrompt = "Explain what {{agent.name}} means in a Handlebars {{template}}.";
  let captured: import("@paperclipai/adapter-utils").AdapterExecutionContext | undefined;
  const fakeExecute: AdapterExecute = async (ctx) => {
    captured = ctx;
    return { exitCode: 0, signal: null, timedOut: false, sessionId: "s",
      usage: { inputTokens: 1, outputTokens: 1 } };
  };
  const runner = new PaperclipRunner(fakeExecute, { engine: "cli" });
  const closed = new Promise<void>((resolve) => runner.on("close", () => resolve()));
  await runner.start(rawPrompt, {});
  await closed;

  assert.ok(captured, "execute received a ctx");
  const ctx = captured!;
  // The verbatim prompt (delimiters intact) reaches the non-templated context section.
  assert.equal((ctx.context as Record<string, unknown>).paperclipTaskMarkdown, rawPrompt);
  // promptTemplate must be non-empty (empty => default Paperclip agent instructions) but not the raw prompt.
  assert.notEqual(ctx.config.promptTemplate, rawPrompt);
  assert.ok(
    typeof ctx.config.promptTemplate === "string" && ctx.config.promptTemplate.length > 0,
    "promptTemplate stays non-empty to avoid the default template fallback",
  );
  // Stateless (Option 1): Claude must not persist a transcript per run.
  assert.ok(
    Array.isArray(ctx.config.extraArgs) && ctx.config.extraArgs.includes("--no-session-persistence"),
    "extraArgs forwards --no-session-persistence to the Claude CLI",
  );
});

test("assigns a unique runId per run even within the same millisecond/process", async () => {
  // Paperclip keys child-process bookkeeping (runningProcesses map, ${runId}.log)
  // on ctx.runId; Date.now()+pid collides for concurrent runs in one process.
  const runIds: string[] = [];
  const capture: AdapterExecute = async (ctx) => {
    runIds.push(ctx.runId);
    return { exitCode: 0, signal: null, timedOut: false, sessionId: "s",
      usage: { inputTokens: 1, outputTokens: 1 } };
  };
  const run = () => {
    const runner = new PaperclipRunner(capture, { engine: "cli" });
    const closed = new Promise<void>((resolve) => runner.on("close", () => resolve()));
    return runner.start("p", {}).then(() => closed);
  };
  await Promise.all([run(), run(), run()]);

  assert.equal(runIds.length, 3);
  assert.equal(new Set(runIds).size, 3, "each run must get a distinct runId");
});

test("a named workspace changes agent HOME while sharing the user's Codex credentials", async () => {
  const workspaceBase = await mkdtemp(path.join(tmpdir(), "paperclip-workspaces-"));
  const previous = process.env.PROVISION_WORKSPACE_ROOT;
  const previousInstanceId = process.env.PAPERCLIP_INSTANCE_ID;
  process.env.PROVISION_WORKSPACE_ROOT = workspaceBase;
  delete process.env.PAPERCLIP_INSTANCE_ID;
  let captured: import("@paperclipai/adapter-utils").AdapterExecutionContext | undefined;
  try {
    await runInWorkspace("agent-12", async () => {
      const runner = new PaperclipRunner(async (ctx) => {
	captured = ctx;
	return { exitCode: 0, signal: null, timedOut: false, sessionId: "s" };
      }, { engine: "cli" }, { engine: "codex" });
      const closed = new Promise<void>((resolve) => runner.on("close", () => resolve()));
      await runner.start("workspace prompt", {});
      await closed;
    });
    assert.ok(captured);
    const env = captured!.config.env as Record<string, string>;
    const workspace = path.join(workspaceBase, "agent-12");
    assert.equal(env.HOME, workspace);
    assert.equal(env.COLLAVRE_CONFIG_DIR, path.join(workspace, ".config", "collavre"));
    assert.equal(env.CLAUDE_CONFIG_DIR, path.join(workspace, ".claude"));
    assert.equal(env.PAPERCLIP_HOME, path.join(homedir(), ".paperclip"));
    assert.equal(
      env.CODEX_HOME,
      path.join(homedir(), ".paperclip", "instances", "default", "companies", "local", "codex-home"),
    );
    assert.notEqual(env.CODEX_HOME, path.join(workspace, ".codex"));
    assert.match(String(captured!.config.cwd), /paperclip-run-/, "cwd remains ephemeral per run");
  } finally {
    if (previous === undefined) delete process.env.PROVISION_WORKSPACE_ROOT;
    else process.env.PROVISION_WORKSPACE_ROOT = previous;
    if (previousInstanceId === undefined) delete process.env.PAPERCLIP_INSTANCE_ID;
    else process.env.PAPERCLIP_INSTANCE_ID = previousInstanceId;
    await rm(workspaceBase, { recursive: true, force: true });
  }
});

test("local agents keep CLI homes and persistent workspaces with distinct Collavre credentials", async () => {
  const base = await mkdtemp(path.join(tmpdir(), "local-workspaces-"));
  const previous = { ...process.env };
  try {
    process.env.PROVISION_WORKSPACE_ROOT = base;
    process.env.PROXY_ENVIRONMENT_MODE = "local";
    process.env.CODEX_HOME = path.join(base, "personal");
    const runLocal = (engine: "claude" | "codex") => runInWorkspace(engine, async () => {
      const root = path.join(base, engine);
      const marker = path.join(root, "keep");
      const runner = new PaperclipRunner(async ({ config }) => {
        const env = config.env as Record<string, string>;
        assert.equal(config.cwd, root);
        assert.equal(env.HOME, undefined);
        assert.equal(env.CLAUDE_CONFIG_DIR, undefined);
        assert.equal(env.COLLAVRE_CONFIG_DIR, path.join(root, ".config", "collavre"));
        if (engine === "codex") {
          assert.equal(env.CODEX_HOME, process.env.CODEX_HOME ?? path.join(homedir(), ".codex"));
        }
        assert.ok(!(config.extraArgs as string[]).includes("--no-session-persistence"));
        await writeFile(marker, engine);
        return { exitCode: 0, signal: null, timedOut: false, sessionId: "s" };
      }, {}, { engine });
      const closed = new Promise<void>((resolve, reject) => {
        runner.on("error", reject);
        runner.on("close", () => resolve());
      });
      await runner.start("p", {});
      await closed;
      assert.equal(await readFile(marker, "utf8"), engine);
    });
    await Promise.all([runLocal("claude"), runLocal("codex")]);
    delete process.env.CODEX_HOME;
    await runLocal("codex");
  } finally {
    for (const key of ["PROVISION_WORKSPACE_ROOT", "PROXY_ENVIRONMENT_MODE", "CODEX_HOME"]) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    await rm(base, { recursive: true, force: true });
  }
});

test("completion workspace creation obeys the persistent per-user limit", async () => {
  const workspaceBase = await mkdtemp(path.join(tmpdir(), "paperclip-workspace-limit-"));
  const previousRoot = process.env.PROVISION_WORKSPACE_ROOT;
  const previousMax = process.env.PROVISION_MAX_WORKSPACES_PER_USER;
  process.env.PROVISION_WORKSPACE_ROOT = workspaceBase;
  process.env.PROVISION_MAX_WORKSPACES_PER_USER = "1";
  const execute: AdapterExecute = async () => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    sessionId: "s",
  });
  try {
    await runInWorkspace("agent-11", async () => {
      const runner = new PaperclipRunner(execute, { engine: "cli" });
      const closed = new Promise<void>((resolve) => runner.on("close", () => resolve()));
      await runner.start("first", {});
      await closed;
    });
    await assert.rejects(
      runInWorkspace("agent-12", () => new PaperclipRunner(execute, { engine: "cli" }).start("second", {})),
      /Workspace limit \(1\) reached/,
    );
  } finally {
    if (previousRoot === undefined) delete process.env.PROVISION_WORKSPACE_ROOT;
    else process.env.PROVISION_WORKSPACE_ROOT = previousRoot;
    if (previousMax === undefined) delete process.env.PROVISION_MAX_WORKSPACES_PER_USER;
    else process.env.PROVISION_MAX_WORKSPACES_PER_USER = previousMax;
    await rm(workspaceBase, { recursive: true, force: true });
  }
});

// Mirror of the adapter's single-pass renderTemplate + resolvePathValue (string case)
// so a test can prove what codex actually feeds to stdin from ctx.config.promptTemplate.
function renderLikeCodex(template: string, ctx: { context: unknown }): string {
  return template.replace(/{{\s*([a-zA-Z0-9_.-]+)\s*}}/g, (_m, dotted: string) => {
    let cursor: unknown = ctx;
    for (const part of dotted.split(".")) {
      if (typeof cursor !== "object" || cursor === null || Array.isArray(cursor)) return "";
      cursor = (cursor as Record<string, unknown>)[part];
    }
    return typeof cursor === "string" ? cursor : "";
  });
}

test("prompt-template injection routes the raw prompt through a context variable (verbatim {{ }}) and forwards no claude-only flags", async () => {
  // codex-local ignores context.paperclipTaskMarkdown; its prompt comes from
  // renderTemplate(config.promptTemplate), which is single-pass. Assigning the raw
  // prompt straight to promptTemplate lets renderTemplate substitute/strip the
  // user's own {{ }} placeholders, so the raw prompt must ride a context variable
  // referenced once. codex also rejects claude-only CLI flags (buildCodexExecArgs
  // appends extraArgs verbatim to `codex exec`).
  const rawPrompt = "Explain {{agent.name}} inside a Handlebars {{template}}.";
  let captured: import("@paperclipai/adapter-utils").AdapterExecutionContext | undefined;
  const fakeExecute: AdapterExecute = async (ctx) => {
    captured = ctx;
    return { exitCode: 0, signal: null, timedOut: false, sessionId: "s",
      summary: "done", usage: { inputTokens: 1, outputTokens: 1 } };
  };
  const runner = new PaperclipRunner(
    fakeExecute,
    { engine: "cli", command: "codex" },
    { promptInjection: "prompt-template", outputMode: "codex-jsonl", cliFlags: [] },
  );
  const closed = new Promise<void>((resolve) => runner.on("close", () => resolve()));
  await runner.start(rawPrompt, {});
  await closed;

  const ctx = captured!;
  // The raw prompt must NOT sit directly in promptTemplate (renderTemplate would corrupt {{ }}).
  assert.notEqual(ctx.config.promptTemplate, rawPrompt, "raw prompt must not be assigned directly to promptTemplate");
  // What codex actually renders to stdin must equal the user's prompt verbatim.
  assert.equal(
    renderLikeCodex(ctx.config.promptTemplate as string, { context: ctx.context }),
    rawPrompt,
    "single-pass render must return the user's {{ }} delimiters verbatim",
  );
  assert.equal(
    (ctx.context as Record<string, unknown>).paperclipTaskMarkdown,
    undefined,
    "prompt-template adapters must not receive paperclipTaskMarkdown",
  );
  assert.deepEqual(ctx.config.extraArgs, [], "no claude-only flags reach a non-claude adapter");
});

test("prompt-template injection prepends the system prompt to the prompt (rendered verbatim)", async () => {
  let captured: import("@paperclipai/adapter-utils").AdapterExecutionContext | undefined;
  const fakeExecute: AdapterExecute = async (ctx) => {
    captured = ctx;
    return { exitCode: 0, signal: null, timedOut: false, sessionId: "s",
      summary: "done", usage: { inputTokens: 1, outputTokens: 1 } };
  };
  const runner = new PaperclipRunner(
    fakeExecute,
    { engine: "cli", command: "codex" },
    { promptInjection: "prompt-template", outputMode: "codex-jsonl", cliFlags: [] },
  );
  const closed = new Promise<void>((resolve) => runner.on("close", () => resolve()));
  await runner.start("body", { systemPrompt: "Be terse." });
  await closed;

  const ctx = captured!;
  assert.equal(
    renderLikeCodex(ctx.config.promptTemplate as string, { context: ctx.context }),
    "Be terse.\n\nbody",
  );
});

test("codex-jsonl mode with no live agent_message falls back to result.summary", async () => {
  // When no agent_message block streams on stdout (e.g. the adapter's ACP fallback
  // puts the text only in result.summary), the runner synthesizes the events
  // routes.ts consumes from result.summary so both stream + non-stream still work.
  const fakeExecute: AdapterExecute = async () => ({
    exitCode: 0, signal: null, timedOut: false, sessionId: "s",
    summary: "PAPERCLIP_CODEX_OK",
    usage: { inputTokens: 7, outputTokens: 3 },
  });
  const runner = new PaperclipRunner(
    fakeExecute,
    { engine: "cli", command: "codex" },
    { promptInjection: "prompt-template", outputMode: "codex-jsonl", cliFlags: [] },
  );
  const deltas: string[] = [];
  const results: ClaudeCliResult[] = [];
  const closeCode = new Promise<number | null>((resolve) => {
    runner.on("content_delta", (ev: ClaudeCliStreamEvent) => { deltas.push(ev.event.delta?.text || ""); });
    runner.on("result", (r: ClaudeCliResult) => { results.push(r); });
    runner.on("close", (code: number | null) => resolve(code));
  });

  await runner.start("hi", {});
  const code = await closeCode;

  assert.deepEqual(deltas, ["PAPERCLIP_CODEX_OK"], "summary streamed as one content delta");
  assert.equal(results.length, 1, "one synthesized result event");
  assert.equal(results[0].result, "PAPERCLIP_CODEX_OK", "non-streaming text comes from result.result");
  assert.equal(results[0].usage.input_tokens, 7);
  assert.equal(results[0].usage.output_tokens, 3);
  assert.equal(code, 0);
});

test("codex-jsonl mode reports cached tokens separately from fresh input tokens", async () => {
  // codex counts cached_input_tokens INSIDE input_tokens, while every consumer of
  // ClaudeCliResult (usage tracker, OpenAI usage) treats the two as disjoint —
  // so the cached share has to move out of input_tokens, not be added on top.
  const fakeExecute: AdapterExecute = async () => ({
    exitCode: 0, signal: null, timedOut: false, sessionId: "s",
    summary: "ok",
    usage: { inputTokens: 17_664, outputTokens: 5, cachedInputTokens: 17_000 },
  });
  const runner = new PaperclipRunner(
    fakeExecute,
    { engine: "cli", command: "codex" },
    { promptInjection: "prompt-template", outputMode: "codex-jsonl", cliFlags: [] },
  );
  const results: ClaudeCliResult[] = [];
  const closed = new Promise<void>((resolve) => {
    runner.on("result", (r: ClaudeCliResult) => { results.push(r); });
    runner.on("close", () => resolve());
  });

  await runner.start("hi", {});
  await closed;

  assert.equal(results[0].usage.cache_read_input_tokens, 17_000);
  assert.equal(results[0].usage.input_tokens, 664, "cached share removed from fresh input");
});

test("codex-jsonl mode preserves unreported cached tokens", async () => {
  const fakeExecute: AdapterExecute = async () => ({
    exitCode: 0, signal: null, timedOut: false, sessionId: "s",
    summary: "ok", usage: { inputTokens: 7, outputTokens: 3 },
  });
  const runner = new PaperclipRunner(
    fakeExecute,
    { engine: "cli", command: "codex" },
    { promptInjection: "prompt-template", outputMode: "codex-jsonl", cliFlags: [] },
  );
  const results: ClaudeCliResult[] = [];
  const closed = new Promise<void>((resolve) => {
    runner.on("result", (r: ClaudeCliResult) => { results.push(r); });
    runner.on("close", () => resolve());
  });

  await runner.start("hi", {});
  await closed;

  assert.equal(results[0].usage.input_tokens, 7);
  assert.equal(results[0].usage.cache_read_input_tokens, undefined);
});

// Emulates the `codex exec --json` NDJSON stream (see src/adapter/codex-jsonl-parser.ts).
const codexLine = (obj: unknown) => JSON.stringify(obj) + "\n";
const codexAgentMessage = (text: string) =>
  codexLine({ type: "item.completed", item: { id: "item_0", type: "agent_message", text } });

test("codex-jsonl mode streams a content delta per live agent_message block", async () => {
  // Path 1: codex prints each completed agent_message as one JSONL line; the runner
  // parses stdout live and emits a content delta per block instead of waiting for the
  // process to exit and synthesizing a single delta from result.summary.
  const fakeExecute: AdapterExecute = async (ctx) => {
    await ctx.onLog("stdout", codexLine({ type: "thread.started", thread_id: "t1" }));
    await ctx.onLog("stdout", codexLine({ type: "turn.started" }));
    await ctx.onLog("stdout", codexAgentMessage("Hello from codex."));
    await ctx.onLog("stdout", codexLine({ type: "turn.completed", usage: { input_tokens: 9, output_tokens: 4 } }));
    return { exitCode: 0, signal: null, timedOut: false, sessionId: "s",
      summary: "Hello from codex.", usage: { inputTokens: 9, outputTokens: 4 } };
  };
  const runner = new PaperclipRunner(
    fakeExecute,
    { engine: "cli", command: "codex" },
    { promptInjection: "prompt-template", outputMode: "codex-jsonl", cliFlags: [] },
  );
  const deltas: string[] = [];
  const results: ClaudeCliResult[] = [];
  const closeCode = new Promise<number | null>((resolve) => {
    runner.on("content_delta", (ev: ClaudeCliStreamEvent) => { deltas.push(ev.event.delta?.text || ""); });
    runner.on("result", (r: ClaudeCliResult) => { results.push(r); });
    runner.on("close", (code: number | null) => resolve(code));
  });

  await runner.start("hi", {});
  const code = await closeCode;

  // The live block is the only content delta — result.summary must NOT be re-emitted
  // (that would duplicate the answer for streaming clients).
  assert.deepEqual(deltas, ["Hello from codex."], "one delta from the live block, not a duplicate summary delta");
  assert.equal(results.length, 1, "one terminal result event");
  assert.equal(results[0].result, "Hello from codex.", "non-streaming text mirrors the streamed text");
  assert.equal(results[0].usage.output_tokens, 4);
  assert.equal(code, 0);
});

test("codex-jsonl mode streams every agent_message block but reports the final answer as the result", async () => {
  const fakeExecute: AdapterExecute = async (ctx) => {
    // An intermediate block that is itself valid JSON (e.g. a status object)
    // followed by the real answer. extractJsonFromText returns the FIRST JSON,
    // so the non-streaming result must be the final answer, not the concatenation.
    await ctx.onLog("stdout", codexAgentMessage('{"status":"working"}'));
    await ctx.onLog("stdout", codexAgentMessage('{"answer":42}'));
    return { exitCode: 0, signal: null, timedOut: false, sessionId: "s",
      summary: '{"answer":42}', usage: { inputTokens: 3, outputTokens: 5 } };
  };
  const runner = new PaperclipRunner(
    fakeExecute,
    { engine: "cli", command: "codex" },
    { promptInjection: "prompt-template", outputMode: "codex-jsonl", cliFlags: [] },
  );
  const deltas: string[] = [];
  const results: ClaudeCliResult[] = [];
  const closed = new Promise<void>((resolve) => {
    runner.on("content_delta", (ev: ClaudeCliStreamEvent) => { deltas.push(ev.event.delta?.text || ""); });
    runner.on("result", (r: ClaudeCliResult) => { results.push(r); });
    runner.on("close", () => resolve());
  });

  await runner.start("hi", {});
  await closed;

  // The live stream still shows every block (the feature), separated for readability.
  assert.deepEqual(
    deltas,
    ['{"status":"working"}', '\n\n{"answer":42}'],
    "each block streams live; later blocks are separated",
  );
  // The canonical result is codex's final agent_message (result.summary), NOT the
  // concatenation: in JSON mode extractJsonFromText would otherwise return the
  // intermediate {"status":"working"} instead of the real answer.
  assert.equal(
    results[0].result,
    '{"answer":42}',
    "non-streaming result is the final answer block, not every block concatenated",
  );
});

test("codex-jsonl mode surfaces a failed adapter result as error, not a success result", async () => {
  // codex-jsonl adapters (e.g. codex) resolve normal CLI failures as an
  // AdapterExecutionResult with errorMessage/nonzero exitCode instead of
  // throwing. Emitting `result` here makes routes.ts report a 200 success, so a
  // failed run (missing creds, bad args, timeout) must emit `error` instead.
  const failedExecute: AdapterExecute = async () => ({
    exitCode: 1, signal: null, timedOut: false, sessionId: "s",
    errorMessage: "codex: missing credentials",
    summary: "",
  });
  const runner = new PaperclipRunner(
    failedExecute,
    { engine: "cli", command: "codex" },
    { promptInjection: "prompt-template", outputMode: "codex-jsonl", cliFlags: [] },
  );
  const results: ClaudeCliResult[] = [];
  let errMsg = "";
  const closeCode = new Promise<number | null>((resolve) => {
    runner.on("result", (r: ClaudeCliResult) => { results.push(r); });
    runner.on("error", (e: Error) => { errMsg = e.message; });
    runner.on("close", (code: number | null) => resolve(code));
  });

  await runner.start("hi", {});
  const code = await closeCode;

  assert.equal(results.length, 0, "a failed result must NOT be emitted as a success result event");
  assert.match(errMsg, /missing credentials/, "the adapter error message surfaces via the error event");
  assert.notEqual(code, 0, "close code reflects the failure");
});

// Shaped like the notice Codex logs when a late history write finds its thread
// already unregistered during session shutdown.
const teardownNotice =
  "2026-01-02T03:04:05.123456Z ERROR codex_core::session: failed to record rollout items: thread 00000000-0000-7000-8000-000000000000 not found";

function codexRunner(execute: AdapterExecute): PaperclipRunner {
  return new PaperclipRunner(
    execute,
    { engine: "cli", command: "codex" },
    { promptInjection: "prompt-template", outputMode: "codex-jsonl", cliFlags: [] },
  );
}

async function runToClose(runner: PaperclipRunner) {
  const results: ClaudeCliResult[] = [];
  let error: Error | undefined;
  const closed = new Promise<number | null>((resolve) => {
    runner.on("result", (r: ClaudeCliResult) => { results.push(r); });
    runner.on("error", (e: Error) => { error = e; });
    runner.on("close", (code: number | null) => resolve(code));
  });
  await runner.start("hi", {});
  return { code: await closed, results, error };
}

test("a Codex teardown notice on a successful run is not logged as an error", async (t) => {
  const errors = t.mock.method(console, "error", () => {});
  const warnings = t.mock.method(console, "warn", () => {});
  const runner = codexRunner(async (ctx) => {
    await ctx.onLog("stderr", `${teardownNotice}\n${teardownNotice}\n`);
    await ctx.onLog("stderr", `${teardownNotice}\n`);
    await ctx.onLog("stderr", "\n");
    return { exitCode: 0, signal: null, timedOut: false, sessionId: "s", summary: "done" };
  });

  const { code, results, error } = await runToClose(runner);

  assert.equal(code, 0);
  assert.equal(error, undefined);
  assert.equal(results[0].result, "done");
  assert.equal(errors.mock.callCount(), 0, "the notice never reaches the error log");
  assert.equal(warnings.mock.callCount(), 1, "one notice per run, however many lines were dropped");
  assert.doesNotMatch(String(warnings.mock.calls[0].arguments[0]), /00000000/, "the thread id is not repeated");
});

test("stderr beside a Codex teardown notice is still logged", async (t) => {
  const errors = t.mock.method(console, "error", () => {});
  t.mock.method(console, "warn", () => {});
  const runner = codexRunner(async (ctx) => {
    await ctx.onLog("stderr", `${teardownNotice}\nreal trouble\n`);
    return { exitCode: 0, signal: null, timedOut: false, sessionId: "s", summary: "done" };
  });

  await runToClose(runner);

  assert.deepEqual(errors.mock.calls.map((call) => call.arguments), [["[PaperclipRunner stderr]:", "real trouble"]]);
});

test("a Codex teardown notice split across stderr chunks is still dropped", async (t) => {
  const errors = t.mock.method(console, "error", () => {});
  const warnings = t.mock.method(console, "warn", () => {});
  const cut = teardownNotice.indexOf("rollout") + "rollout".length;
  const runner = codexRunner(async (ctx) => {
    await ctx.onLog("stderr", teardownNotice.slice(0, cut));
    await ctx.onLog("stderr", `${teardownNotice.slice(cut)}\ntrailing trouble`);
    return { exitCode: 0, signal: null, timedOut: false, sessionId: "s", summary: "done" };
  });

  const { code } = await runToClose(runner);

  assert.equal(code, 0);
  assert.equal(warnings.mock.callCount(), 1);
  assert.deepEqual(
    errors.mock.calls.map((call) => call.arguments),
    [["[PaperclipRunner stderr]:", "trailing trouble"]],
    "the unterminated last line is logged once the run ends",
  );
});

test("stderr left unterminated when the adapter throws is still logged", async (t) => {
  const errors = t.mock.method(console, "error", () => {});
  const runner = codexRunner(async (ctx) => {
    await ctx.onLog("stderr", "spawn trouble");
    throw new Error("boom");
  });

  const { code, error } = await runToClose(runner);

  assert.equal(code, 1);
  assert.equal(error?.message, "boom");
  assert.deepEqual(errors.mock.calls.map((call) => call.arguments), [["[PaperclipRunner stderr]:", "spawn trouble"]]);
});

test("a failed codex run reports its cause, not the teardown notice the adapter picked", async () => {
  // The adapter names the first stderr line of a nonzero exit as the error.
  const { code, results, error } = await runToClose(codexRunner(async () => ({
    exitCode: 1, signal: null, timedOut: false, sessionId: "s", summary: "",
    errorMessage: teardownNotice,
    resultJson: { stdout: "", stderr: `${teardownNotice}\nstream disconnected before completion\n` },
  })));

  assert.equal(results.length, 0);
  assert.equal(error?.message, "stream disconnected before completion");
  assert.equal(code, 1);
});

test("a failed codex run with only a teardown notice reports its exit code", async () => {
  const { error } = await runToClose(codexRunner(async () => ({
    exitCode: 1, signal: null, timedOut: false, sessionId: "s", summary: "",
    errorMessage: teardownNotice,
    resultJson: { stdout: "", stderr: `${teardownNotice}\n` },
  })));

  assert.equal(error?.message, "Paperclip adapter run failed (exit code 1)");
});

// Shaped like the line Codex logs when its code-mode host resets the HTTP/2
// stream of an in-flight tool call; the model gets the failure and goes on.
const codeModeResetNotice =
  "2026-01-02T03:04:05.123456Z ERROR codex_core::tools::router: error=gRPC code-mode execution failed: " +
  "code: 'The service is currently unavailable', message: \"code-mode host transport failed\", " +
  "source: tonic::transport::Error(Transport, hyper::Error(Http2, Error { kind: Reset(StreamId(251), CANCEL, Remote) }))";

test("a code-mode transport failure on a successful run is a warning, not an error", async (t) => {
  const errors = t.mock.method(console, "error", () => {});
  const warnings = t.mock.method(console, "warn", () => {});
  const runner = codexRunner(async (ctx) => {
    await ctx.onLog("stderr", `${codeModeResetNotice}\n${codeModeResetNotice}\n${teardownNotice}\n`);
    return { exitCode: 0, signal: null, timedOut: false, sessionId: "s", summary: "done" };
  });

  const { code, results, error } = await runToClose(runner);

  assert.equal(code, 0);
  assert.equal(error, undefined);
  assert.equal(results[0].result, "done");
  assert.equal(errors.mock.callCount(), 0, "the dropped tool call never reaches the error log");
  const notices = warnings.mock.calls.map((call) => String(call.arguments[0]));
  assert.equal(notices.length, 2, "one notice per kind per run");
  assert.match(notices[0], /code-mode host transport/);
  assert.match(notices[1], /teardown/);
  assert.ok(notices.every((notice) => !/StreamId|251/.test(notice)), "variable transport detail is not repeated");
});

test("a failed codex run reports its cause, not a code-mode transport failure", async () => {
  const { error } = await runToClose(codexRunner(async () => ({
    exitCode: 1, signal: null, timedOut: false, sessionId: "s", summary: "",
    errorMessage: codeModeResetNotice,
    resultJson: { stdout: "", stderr: `${codeModeResetNotice}\nstream disconnected before completion\n` },
  })));

  assert.equal(error?.message, "stream disconnected before completion");
});

test("a tool call refused for its approval arguments is a warning, not an error", async (t) => {
  const errors = t.mock.method(console, "error", () => {});
  const warnings = t.mock.method(console, "warn", () => {});
  const refused =
    "2026-01-02T03:04:05.123456Z ERROR codex_core::tools::router: error=`justification` requires an explicit " +
    '`sandbox_permissions`; use `sandbox_permissions: "require_escalated"` for unsandboxed execution, or omit `justification`.';

  const { code, results, error } = await runToClose(codexRunner(async (ctx) => {
    await ctx.onLog("stderr", `${refused}\n${refused}\n`);
    return { exitCode: 0, signal: null, timedOut: false, sessionId: "s", summary: "done" };
  }));

  assert.equal(code, 0);
  assert.equal(error, undefined);
  assert.equal(results[0].result, "done");
  assert.equal(errors.mock.callCount(), 0);
  assert.equal(warnings.mock.callCount(), 1, "one notice per run");
  assert.match(String(warnings.mock.calls[0].arguments[0]), /approval arguments/);
});

/** The config a codex run hands its adapter, with CODEX_HOME holding `configToml`. */
async function codexConfigFor(
  baseConfig: Record<string, unknown>,
  configToml = "",
  engine: "codex" | "codex_custom" = "codex",
): Promise<Record<string, unknown>> {
  const home = await mkdtemp(path.join(tmpdir(), "codex-home-"));
  const previous = { CODEX_HOME: process.env.CODEX_HOME, PAPERCLIP_HOME: process.env.PAPERCLIP_HOME };
  process.env.CODEX_HOME = home;
  process.env.PAPERCLIP_HOME = path.join(home, "paperclip");
  try {
    await writeFile(path.join(home, "config.toml"), configToml);
    let config: Record<string, unknown> = {};
    await runToClose(new PaperclipRunner(
      async (ctx) => {
        config = ctx.config;
        return { exitCode: 0, signal: null, timedOut: false, sessionId: "s", summary: "done" };
      },
      baseConfig,
      { promptInjection: "prompt-template", outputMode: "codex-jsonl", cliFlags: ["--skip-git-repo-check"], engine },
    ));
    return config;
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(home, { recursive: true, force: true });
  }
}

const bypassConfig = { engine: "cli", command: "codex", dangerouslyBypassApprovalsAndSandbox: true };

test("a codex run without approvals tells the model to omit approval arguments", async () => {
  const config = await codexConfigFor(bypassConfig);
  const extraArgs = config.extraArgs as string[];

  assert.deepEqual(extraArgs.slice(0, 2), ["--skip-git-repo-check", "-c"]);
  assert.match(extraArgs[2], /^developer_instructions=".*justification.*"$/);
  assert.equal(extraArgs.length, 3, "no approval or sandbox setting is passed along");
  assert.equal(config.dangerouslyBypassApprovalsAndSandbox, true, "the permission policy is untouched");
});

test("a codex run keeps the operator's developer instructions", async () => {
  const config = await codexConfigFor(bypassConfig, 'developer_instructions = "Answer in Korean."\n');
  assert.deepEqual(config.extraArgs, ["--skip-git-repo-check"]);
});

test("a codex_custom run without approvals gets the same guidance", async () => {
  const previousTrust = process.env[TRUST_COMPLETION_CALLERS_VAR];
  process.env[TRUST_COMPLETION_CALLERS_VAR] = "1";
  clearAllCredentials();
  setCredential("codex_custom", {
    envVar: "CODEX_CUSTOM_API_KEY",
    value: "test-key",
    gateway: { baseUrl: "https://gateway.example/v1" },
  });
  try {
    const config = await codexConfigFor(bypassConfig, "", "codex_custom");
    const extraArgs = config.extraArgs as string[];
    assert.deepEqual(extraArgs.slice(0, 2), ["--skip-git-repo-check", "-c"]);
    assert.match(extraArgs[2], /^developer_instructions=".*justification.*"$/);
    assert.equal(extraArgs.length, 3);
  } finally {
    clearAllCredentials();
    if (previousTrust === undefined) delete process.env[TRUST_COMPLETION_CALLERS_VAR];
    else process.env[TRUST_COMPLETION_CALLERS_VAR] = previousTrust;
  }
});

test("a codex run that can ask for approval gets no such guidance", async () => {
  const config = await codexConfigFor({ engine: "cli", command: "codex" });
  assert.deepEqual(config.extraArgs, ["--skip-git-repo-check"]);
});

test("codex-jsonl mode surfaces a timed-out adapter result as error", async () => {
  const timedOutExecute: AdapterExecute = async () => ({
    exitCode: 0, signal: null, timedOut: true, sessionId: "s", summary: "",
  });
  const runner = new PaperclipRunner(
    timedOutExecute,
    { engine: "cli", command: "codex" },
    { promptInjection: "prompt-template", outputMode: "codex-jsonl", cliFlags: [] },
  );
  const results: ClaudeCliResult[] = [];
  let errored = false;
  const closed = new Promise<void>((resolve) => {
    runner.on("result", (r: ClaudeCliResult) => { results.push(r); });
    runner.on("error", () => { errored = true; });
    runner.on("close", () => resolve());
  });
  await runner.start("hi", {});
  await closed;

  assert.equal(results.length, 0, "a timed-out result must not be a success result event");
  assert.ok(errored, "timeout surfaces via the error event");
});

test("codex-jsonl mode surfaces a signal-terminated adapter result as error", async () => {
  // A child killed by a signal (SIGKILL from OOM, operator/system SIGTERM)
  // resolves with exitCode: null + signal set, and codex normalization only
  // sets errorMessage when (exitCode ?? 0) is nonzero — so this result carries
  // NO errorMessage and is not timedOut. It must still surface as an error, not
  // a 200/empty success completion.
  const signaledExecute: AdapterExecute = async () => ({
    exitCode: null, signal: "SIGKILL", timedOut: false, sessionId: "s",
    summary: "",
  });
  const runner = new PaperclipRunner(
    signaledExecute,
    { engine: "cli", command: "codex" },
    { promptInjection: "prompt-template", outputMode: "codex-jsonl", cliFlags: [] },
  );
  const results: ClaudeCliResult[] = [];
  let errMsg = "";
  const closeCode = new Promise<number | null>((resolve) => {
    runner.on("result", (r: ClaudeCliResult) => { results.push(r); });
    runner.on("error", (e: Error) => { errMsg = e.message; });
    runner.on("close", (code: number | null) => resolve(code));
  });

  await runner.start("hi", {});
  const code = await closeCode;

  assert.equal(results.length, 0, "a signal-terminated result must NOT be emitted as a success result event");
  assert.match(errMsg, /SIGKILL/, "the terminating signal surfaces in the error message");
  assert.notEqual(code, 0, "close code reflects the signal failure");
});

test("emits error and close(1) when execute rejects", async () => {
  const boom: AdapterExecute = async () => { throw new Error("adapter blew up"); };
  const runner = new PaperclipRunner(boom, { engine: "cli" });
  let errMsg = "";
  const closed = new Promise<number | null>((resolve) => {
    runner.on("error", (e: Error) => { errMsg = e.message; });
    runner.on("close", (code: number | null) => resolve(code));
  });
  await runner.start("p", {});
  const code = await closed;
  assert.match(errMsg, /adapter blew up/);
  assert.equal(code, 1);
});

test("stream-json mode surfaces an is_error terminal result as error, not a success result", async () => {
  // The claude stream-json path can deliver a well-formed terminal ClaudeCliResult
  // marked is_error/subtype:"error" (e.g. max-turns reached, execution error) without
  // throwing. routes.ts treats any `result` event as a 200 success, so a failed
  // claude_local run must surface as `error` — otherwise the client gets a 200 with
  // the (often empty/partial) error text instead of an adapter error.
  const errorResultLine = JSON.stringify({
    type: "result", subtype: "error", is_error: true, result: "",
    session_id: "s", total_cost_usd: 0, duration_ms: 1, duration_api_ms: 1,
    num_turns: 1, usage: { input_tokens: 5, output_tokens: 0 }, modelUsage: {},
  }) + "\n";
  const failingExecute: AdapterExecute = async (ctx) => {
    await ctx.onLog("stdout", errorResultLine);
    return { exitCode: 0, signal: null, timedOut: false, sessionId: "s",
      usage: { inputTokens: 5, outputTokens: 0 } };
  };
  const runner = new PaperclipRunner(failingExecute, { engine: "cli", command: "claude" });
  const results: ClaudeCliResult[] = [];
  let errored = false;
  const closeCode = new Promise<number | null>((resolve) => {
    runner.on("result", (r: ClaudeCliResult) => { results.push(r); });
    runner.on("error", () => { errored = true; });
    runner.on("close", (code: number | null) => resolve(code));
  });

  await runner.start("hi", {});
  const code = await closeCode;

  assert.equal(results.length, 0, "an is_error terminal result must NOT be emitted as a success result event");
  assert.ok(errored, "the failed run surfaces via the error event");
  assert.notEqual(code, 0, "close code reflects the failure");
});

test("stream-json mode surfaces a usage-limit failure (no terminal result) verbatim as a 429 error", async () => {
  // A Claude Max usage limit commonly exits the CLI with the message on stderr and
  // NO parseable stream-json result, so the adapter resolves with errorMessage +
  // errorCode "provider_quota" and produces no `result` event. The runner must
  // surface that verbatim message as an `error` (not a silent close), classified
  // 429 insufficient_quota, so routes.ts can answer like the OpenAI endpoint.
  const limitMsg = "Claude AI usage limit reached. Resets at 3pm.";
  const quotaExecute: AdapterExecute = async () => ({
    exitCode: 1, signal: null, timedOut: false,
    errorMessage: limitMsg, errorCode: "provider_quota", errorFamily: "provider_quota",
  });
  const runner = new PaperclipRunner(quotaExecute, { engine: "cli", command: "claude" });
  const results: ClaudeCliResult[] = [];
  let err: Error | undefined;
  const closeCode = new Promise<number | null>((resolve) => {
    runner.on("result", (r: ClaudeCliResult) => { results.push(r); });
    runner.on("error", (e: Error) => { err = e; });
    runner.on("close", (code: number | null) => resolve(code));
  });

  await runner.start("hi", {});
  const code = await closeCode;

  assert.equal(results.length, 0, "a failed run must not emit a success result event");
  assert.ok(err, "the usage-limit failure surfaces via the error event");
  assert.equal(err!.message, limitMsg, "the CLI usage-limit message passes through verbatim");
  assert.ok(err instanceof AdapterRunError, "the error carries OpenAI classification");
  assert.equal((err as AdapterRunError).openai.status, 429, "usage limit maps to HTTP 429");
  assert.equal((err as AdapterRunError).openai.type, "insufficient_quota");
  assert.notEqual(code, 0, "close code reflects the failure");
});

test("stream-json mode surfaces an auth-required failure verbatim as a 401 error", async () => {
  const authMsg = "Invalid API key. Please run /login to authenticate.";
  const authExecute: AdapterExecute = async () => ({
    exitCode: 1, signal: null, timedOut: false,
    errorMessage: authMsg, errorCode: "claude_auth_required",
  });
  const runner = new PaperclipRunner(authExecute, { engine: "cli", command: "claude" });
  let err: Error | undefined;
  const closed = new Promise<void>((resolve) => {
    runner.on("error", (e: Error) => { err = e; });
    runner.on("close", () => resolve());
  });
  await runner.start("hi", {});
  await closed;

  assert.ok(err instanceof AdapterRunError, "auth failure surfaces as a classified error");
  assert.equal(err!.message, authMsg, "the auth message passes through verbatim");
  assert.equal((err as AdapterRunError).openai.status, 401, "auth failure maps to HTTP 401");
});

test("signals a child spawned after a pre-spawn kill() (disconnect before onSpawn)", async () => {
  // routes.ts wires kill() to client disconnect, and start() resolves immediately
  // while execute runs in the background. If the client disconnects before the
  // adapter reports onSpawn, kill() runs while pid/pgid are still null (a no-op) —
  // onSpawn must notice the pending kill and immediately signal the spawned child,
  // otherwise the orphaned run keeps going with no client until completion/timeout.
  type SpawnMeta = { pid: number; processGroupId: number | null; startedAt: string };
  let capturedOnSpawn: ((meta: SpawnMeta) => Promise<void>) | undefined;
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const fakeExecute: AdapterExecute = async (ctx) => {
    capturedOnSpawn = ctx.onSpawn as (meta: SpawnMeta) => Promise<void>;
    await gate; // hold execute open so the runner stays mid-flight
    return { exitCode: 0, signal: null, timedOut: false, sessionId: "s",
      usage: { inputTokens: 1, outputTokens: 1 } };
  };

  const killed: Array<{ target: number; signal: NodeJS.Signals | number }> = [];
  const realKill = process.kill;
  (process as unknown as { kill: typeof process.kill }).kill =
    ((target: number, signal?: NodeJS.Signals | number) => {
      killed.push({ target, signal: signal ?? 0 });
      return true;
    }) as typeof process.kill;

  try {
    const runner = new PaperclipRunner(fakeExecute, { engine: "cli", command: "claude" });
    await runner.start("p", {});
    assert.ok(capturedOnSpawn, "execute started and exposed onSpawn");

    // Disconnect before onSpawn: pid/pgid are still null, so kill() cannot signal yet.
    runner.kill("SIGTERM");
    assert.equal(killed.length, 0, "no process to signal before onSpawn");

    // The adapter now reports the spawned child; the pending kill must fire.
    await capturedOnSpawn!({ pid: 4321, processGroupId: 4321, startedAt: "now" });
    assert.equal(killed.length, 1, "onSpawn signals the pending kill");
    assert.equal(killed[0].target, -4321, "targets the child's own process group");
    assert.equal(killed[0].signal, "SIGTERM", "reuses the signal kill() requested");
  } finally {
    (process as unknown as { kill: typeof process.kill }).kill = realKill;
    release();
  }
});

/**
 * The adapter builds its child env as {...process.env, ...config.env} inside a
 * dependency, so shadowing through config.env is the only reach this code has.
 * Without it, a caller can ask the model to print AUTH_ADMIN_KEYS — the key that
 * gates the credential-mutating /v1/auth routes.
 */
test("proxy-only keys and fixed manifest credentials are shadowed in the adapter's child environment", async () => {
  const { PROXY_ONLY_SECRET_VARS } = await import("../config.js");
  const saved = process.env.AUTH_ADMIN_KEYS;
  const savedManifestUrl = process.env.PROVISION_MANIFEST_URL;
  process.env.AUTH_ADMIN_KEYS = "admin-key-should-not-leak";
  process.env.PROVISION_MANIFEST_URL = "https://user:password@registry.test/provision.json?token=secret";
  try {
    let captured: Record<string, string> = {};
    const fakeExecute: AdapterExecute = async (ctx) => {
      captured = (ctx.config.env ?? {}) as Record<string, string>;
      return { exitCode: 0, signal: null, timedOut: false, sessionId: "s",
        usage: { inputTokens: 1, outputTokens: 1 } };
    };
    await new PaperclipRunner(fakeExecute, { engine: "cli" }, { engine: "codex" }).start("p", {});

    for (const key of PROXY_ONLY_SECRET_VARS) {
      assert.equal(captured[key], "", `${key} must be shadowed, not inherited`);
    }
    const childEnv = { ...process.env, ...captured };
    assert.equal(childEnv.PROVISION_MANIFEST_URL, "", "fixed manifest credentials must not reach the CLI child");
  } finally {
    if (saved === undefined) delete process.env.AUTH_ADMIN_KEYS;
    else process.env.AUTH_ADMIN_KEYS = saved;
    if (savedManifestUrl === undefined) delete process.env.PROVISION_MANIFEST_URL;
    else process.env.PROVISION_MANIFEST_URL = savedManifestUrl;
  }
});

// A provisioned credential is one vendor's secret. Every adapter spawns a
// different vendor's CLI, so it must only reach the engine it was issued for.
test("a provisioned credential reaches its own engine's adapter and no other", async () => {
  const { setCredential, clearAllCredentials } = await import("../auth/token-store.js");
  const envOf = async (engine: string | undefined): Promise<Record<string, string>> => {
    let captured: Record<string, string> = {};
    const fakeExecute: AdapterExecute = async (ctx) => {
      captured = (ctx.config.env ?? {}) as Record<string, string>;
      return { exitCode: 0, signal: null, timedOut: false, sessionId: "s",
        usage: { inputTokens: 1, outputTokens: 1 } };
    };
    const runner = new PaperclipRunner(fakeExecute, { engine: "cli" }, { engine });
    await runner.start("p", {});
    return captured;
  };

  setCredential("claude", { envVar: "CLAUDE_CODE_OAUTH_TOKEN", value: "sk-ant-oat01-secret" });
  const { TRUST_COMPLETION_CALLERS_VAR } = await import("../config.js");
  process.env[TRUST_COMPLETION_CALLERS_VAR] = "1";
  try {
    assert.equal((await envOf("claude")).CLAUDE_CODE_OAUTH_TOKEN, "sk-ant-oat01-secret");
    // Undeclared trust withholds it from the adapter env entirely.
    delete process.env[TRUST_COMPLETION_CALLERS_VAR];
    assert.equal((await envOf("claude")).CLAUDE_CODE_OAUTH_TOKEN, undefined);
    process.env[TRUST_COMPLETION_CALLERS_VAR] = "1";
    assert.equal(
      (await envOf("codex")).CLAUDE_CODE_OAUTH_TOKEN,
      undefined,
      "the codex CLI must not be launched holding a Claude credential",
    );
    assert.equal((await envOf(undefined)).CLAUDE_CODE_OAUTH_TOKEN, undefined);
  } finally {
    clearAllCredentials();
    delete process.env[TRUST_COMPLETION_CALLERS_VAR];
  }
});

test("forwards the configured model to a prompt-template adapter (codex) verbatim", async () => {
  let captured: Record<string, unknown> | undefined;
  const fakeExecute: AdapterExecute = async (ctx) => {
    captured = ctx.config as Record<string, unknown>;
    return { exitCode: 0, signal: null, timedOut: false, sessionId: "s",
      usage: { inputTokens: 1, outputTokens: 1 } };
  };
  const runner = new PaperclipRunner(fakeExecute, { engine: "cli", command: "codex" }, {
    model: "gpt-5.4-mini",
    promptInjection: "prompt-template",
    outputMode: "codex-jsonl",
    cliFlags: [],
  });
  const closed = new Promise<void>((resolve) => runner.on("close", () => resolve()));
  await runner.start("hi", {});
  await closed;

  assert.equal(captured!.model, "gpt-5.4-mini");
});

test("omits config.model entirely when no model is configured, so the CLI picks its default", async () => {
  let captured: Record<string, unknown> | undefined;
  const fakeExecute: AdapterExecute = async (ctx) => {
    captured = ctx.config as Record<string, unknown>;
    return { exitCode: 0, signal: null, timedOut: false, sessionId: "s",
      usage: { inputTokens: 1, outputTokens: 1 } };
  };
  const runner = new PaperclipRunner(fakeExecute, { engine: "cli", command: "claude" });
  const closed = new Promise<void>((resolve) => runner.on("close", () => resolve()));
  await runner.start("hi", {});
  await closed;

  // Adapters omit --model on an empty value, but only when the key is absent:
  // an explicit undefined still exists on config, so never write one.
  assert.ok(!("model" in captured!), "config must not carry a model key at all");
});

test("forwards the configured model to a task-context adapter (claude)", async () => {
  let captured: Record<string, unknown> | undefined;
  const fakeExecute: AdapterExecute = async (ctx) => {
    captured = ctx.config as Record<string, unknown>;
    return { exitCode: 0, signal: null, timedOut: false, sessionId: "s",
      usage: { inputTokens: 1, outputTokens: 1 } };
  };
  const runner = new PaperclipRunner(fakeExecute, { engine: "cli", command: "claude" }, {
    model: "claude-opus-4-8",
  });
  const closed = new Promise<void>((resolve) => runner.on("close", () => resolve()));
  await runner.start("hi", {});
  await closed;

  assert.equal(captured!.model, "claude-opus-4-8");
});

test("codex_custom refuses the run when no gateway is provisioned", async () => {
  // Refused before the CLI is spawned: a codex with no provider table would
  // authenticate against nothing and fail with a stream error that names neither
  // the cause nor the fix.
  clearAllCredentials();
  let spawned = false;
  const runner = new PaperclipRunner(
    async () => { spawned = true; return { exitCode: 0, signal: null, timedOut: false }; },
    { engine: "cli", command: "codex" },
    { engine: "codex_custom" },
  );

  const failure = new Promise<Error>((resolve) => runner.on("error", resolve));
  const closeCode = new Promise<number | null>((resolve) => runner.on("close", resolve));
  await runner.start("hi", {});
  const err = await failure;

  assert.equal(spawned, false, "no CLI may be launched");
  assert.ok(err instanceof AdapterRunError);
  // The same 401 shape a CLI-reported auth failure produces, so a caller reacts
  // identically: open the /v1/auth flow this names.
  assert.equal((err as AdapterRunError).openai.status, 401);
  assert.equal((err as AdapterRunError).openai.code, "engine_unauthenticated");
  assert.equal((err as AdapterRunError).openai.engine, "codex_custom");
  assert.match(err.message, /\/v1\/auth\/codex_custom\/sessions/);
  assert.equal(await closeCode, 1);
});

test("codex_custom points the CLI at its own home and hands it the gateway key", async () => {
  const paperclipHome = await mkdtemp(path.join(tmpdir(), "codex-custom-run-"));
  const savedPaperclipHome = process.env.PAPERCLIP_HOME;
  process.env.PAPERCLIP_HOME = paperclipHome;
  process.env[TRUST_COMPLETION_CALLERS_VAR] = "1";
  clearAllCredentials();
  setCredential("codex_custom", {
    envVar: "CODEX_CUSTOM_API_KEY",
    value: "sk-or-run",
    gateway: { baseUrl: "https://openrouter.ai/api/v1" },
  });

  try {
    let seenEnv: Record<string, string> = {};
    let configToml = "";
    const runner = new PaperclipRunner(
      async (ctx) => {
        seenEnv = (ctx.config as { env: Record<string, string> }).env;
	configToml = await readFile(path.join(seenEnv.CODEX_HOME, "config.toml"), "utf8");
        return { exitCode: 0, signal: null, timedOut: false, summary: "ok" };
      },
      { engine: "cli", command: "codex" },
      { engine: "codex_custom", outputMode: "codex-jsonl", cliFlags: [] },
    );
    const closeCode = new Promise<number | null>((resolve) => runner.on("close", resolve));
    await runner.start("hi", {});
    await closeCode;

    const home = seenEnv.CODEX_HOME;
    assert.ok(home, "CODEX_HOME must be set");
    // Not the managed company tree: that home is codex_local's, gated on an
    // auth.json this adapter has no reason to write.
    assert.ok(!home.includes(`${path.sep}companies${path.sep}`), home);
    assert.equal(seenEnv.CODEX_CUSTOM_API_KEY, "sk-or-run");

    assert.match(configToml, /base_url = "https:\/\/openrouter\.ai\/api\/v1"/);
    assert.match(configToml, /env_key = "CODEX_CUSTOM_API_KEY"/);
    // No gateway model is in codex's metadata table, so without this its
    // fallback sends `reasoning` with no effort — which reasoning-mandatory
    // endpoints reject with a 400 before the run produces anything.
    assert.match(configToml, /^model_reasoning_effort = "medium"$/m);
    // The key reaches the CLI through the environment, never through the file.
    assert.ok(!configToml.includes("sk-or-run"), "the key must not be written to disk");
    await assert.rejects(readFile(path.join(home, "config.toml"), "utf8"), /ENOENT/,
      "the per-run home is removed once the child exits");
  } finally {
    clearAllCredentials();
    delete process.env[TRUST_COMPLETION_CALLERS_VAR];
    if (savedPaperclipHome === undefined) delete process.env.PAPERCLIP_HOME;
    else process.env.PAPERCLIP_HOME = savedPaperclipHome;
    await rm(paperclipHome, { recursive: true, force: true });
  }
});

test("codex_custom writes the requested reasoning effort, ignoring one codex would refuse", async () => {
  const paperclipHome = await mkdtemp(path.join(tmpdir(), "codex-custom-effort-"));
  const savedPaperclipHome = process.env.PAPERCLIP_HOME;
  process.env.PAPERCLIP_HOME = paperclipHome;
  process.env[TRUST_COMPLETION_CALLERS_VAR] = "1";
  clearAllCredentials();
  setCredential("codex_custom", {
    envVar: "CODEX_CUSTOM_API_KEY",
    value: "sk-or-run",
    gateway: { baseUrl: "https://openrouter.ai/api/v1" },
  });

  const configFor = async (reasoningEffort?: string): Promise<string> => {
    let configToml = "";
    const runner = new PaperclipRunner(
      async (ctx) => {
        const env = (ctx.config as { env: Record<string, string> }).env;
        configToml = await readFile(path.join(env.CODEX_HOME, "config.toml"), "utf8");
        return { exitCode: 0, signal: null, timedOut: false, summary: "ok" };
      },
      { engine: "cli", command: "codex" },
      { engine: "codex_custom", outputMode: "codex-jsonl", cliFlags: [] },
    );
    const closeCode = new Promise<number | null>((resolve) => runner.on("close", resolve));
    await runner.start("hi", { reasoningEffort });
    await closeCode;
    return configToml;
  };

  try {
    assert.match(await configFor("high"), /^model_reasoning_effort = "high"$/m);
    assert.match(await configFor(" high "), /^model_reasoning_effort = "high"$/m);
    assert.match(await configFor("   "), /^model_reasoning_effort = "medium"$/m);
    assert.match(await configFor("xhigh"), /^model_reasoning_effort = "xhigh"$/m);
    // codex forwards an effort it does not know verbatim, so a caller's typo
    // would come back as an opaque upstream 400 instead of a run.
    assert.match(await configFor("ludicrous"), /^model_reasoning_effort = "medium"$/m);
  } finally {
    clearAllCredentials();
    delete process.env[TRUST_COMPLETION_CALLERS_VAR];
    if (savedPaperclipHome === undefined) delete process.env.PAPERCLIP_HOME;
    else process.env.PAPERCLIP_HOME = savedPaperclipHome;
    await rm(paperclipHome, { recursive: true, force: true });
  }
});

test("concurrent codex_custom runs retain the gateway paired with their credential snapshot", async () => {
  const paperclipHome = await mkdtemp(path.join(tmpdir(), "codex-custom-snapshot-"));
  const savedPaperclipHome = process.env.PAPERCLIP_HOME;
  process.env.PAPERCLIP_HOME = paperclipHome;
  process.env[TRUST_COMPLETION_CALLERS_VAR] = "1";
  clearAllCredentials();

  let releaseFirst!: () => void;
  const firstMayFinish = new Promise<void>((resolve) => { releaseFirst = resolve; });
  let firstStarted!: () => void;
  const firstDidStart = new Promise<void>((resolve) => { firstStarted = resolve; });
  let secondStarted!: () => void;
  const secondDidStart = new Promise<void>((resolve) => { secondStarted = resolve; });
  const captured: Array<{ home: string; key: string; config: string }> = [];
  const execute: AdapterExecute = async (ctx) => {
    const env = (ctx.config as { env: Record<string, string> }).env;
    captured.push({
      home: env.CODEX_HOME,
      key: env.CODEX_CUSTOM_API_KEY,
      config: await readFile(path.join(env.CODEX_HOME, "config.toml"), "utf8"),
    });
    if (captured.length === 1) {
      firstStarted();
      await firstMayFinish;
    } else {
      secondStarted();
    }
    return { exitCode: 0, signal: null, timedOut: false, summary: "ok" };
  };

  try {
    setCredential("codex_custom", {
      envVar: "CODEX_CUSTOM_API_KEY", value: "key-a", gateway: { baseUrl: "https://gateway-a.example/v1" },
    });
    const first = new PaperclipRunner(execute, { engine: "cli", command: "codex" },
      { engine: "codex_custom", outputMode: "codex-jsonl", cliFlags: [] });
    const firstClosed = new Promise<void>((resolve) => first.on("close", resolve));
    await first.start("first", {});
    await firstDidStart;

    setCredential("codex_custom", {
      envVar: "CODEX_CUSTOM_API_KEY", value: "key-b", gateway: { baseUrl: "https://gateway-b.example/v1" },
    });
    const second = new PaperclipRunner(execute, { engine: "cli", command: "codex" },
      { engine: "codex_custom", outputMode: "codex-jsonl", cliFlags: [] });
    const secondClosed = new Promise<void>((resolve) => second.on("close", resolve));
    await second.start("second", {});
    await secondDidStart;

    assert.equal(captured.length, 2);
    assert.notEqual(captured[0].home, captured[1].home, "concurrent runs must not share CODEX_HOME");
    assert.equal(captured[0].key, "key-a");
    assert.match(captured[0].config, /gateway-a\.example/);
    assert.equal(captured[1].key, "key-b");
    assert.match(captured[1].config, /gateway-b\.example/);

    releaseFirst();
    await Promise.all([firstClosed, secondClosed]);
  } finally {
    releaseFirst();
    clearAllCredentials();
    delete process.env[TRUST_COMPLETION_CALLERS_VAR];
    if (savedPaperclipHome === undefined) delete process.env.PAPERCLIP_HOME;
    else process.env.PAPERCLIP_HOME = savedPaperclipHome;
    await rm(paperclipHome, { recursive: true, force: true });
  }
});

for (const engine of ["claude", "codex"]) {
  test(`${engine} omits effort configuration when the request and base have none`, async () => {
    let config: Record<string, unknown> | undefined;
    const runner = new PaperclipRunner(async (ctx) => {
      config = ctx.config;
      return { exitCode: 0, signal: null, timedOut: false };
    }, {}, { engine });
    const closed = new Promise<void>((resolve, reject) => {
      runner.once("close", resolve);
      runner.once("error", reject);
    });
    await runner.start("hi", {});
    await closed;
    assert.ok(config);
    assert.equal(Object.hasOwn(config, "effort"), false);
    assert.equal(Object.hasOwn(config, "modelReasoningEffort"), false);
  });
}

for (const baseEffort of [undefined, "medium"]) {
  test(`claude preserves base effort ${baseEffort} for unsupported values`, async () => {
    const baseConfig = baseEffort ? { effort: baseEffort } : {};
    for (const requested of ["none", "minimal", "ludicrous", "low", "medium", "high", "xhigh", "max", " high "]) {
      let config: Record<string, unknown> | undefined;
      const runner = new PaperclipRunner(async (ctx) => {
        config = ctx.config;
        return { exitCode: 0, signal: null, timedOut: false };
      }, baseConfig, { engine: "claude" });
      const closed = new Promise<void>((resolve, reject) => {
        runner.once("close", resolve);
        runner.once("error", reject);
      });
      await runner.start("hi", { reasoningEffort: requested });
      await closed;
      assert.ok(config);
      const unsupported = ["none", "minimal", "ludicrous"].includes(requested);
      assert.equal(config.effort, unsupported ? baseEffort : requested.trim());
      if (unsupported && !baseEffort) assert.equal(Object.hasOwn(config, "effort"), false);
      assert.deepEqual(baseConfig, baseEffort ? { effort: baseEffort } : {});
    }
  });
}

test("stream-json mode emits a tool_event for each tool_use and tool_result", async () => {
  const fakeExecute: AdapterExecute = async (ctx) => {
    await ctx.onLog("stdout", JSON.stringify({ type: "assistant", message: {
      content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }] } }) + "\n");
    await ctx.onLog("stdout", JSON.stringify({ type: "user", message: {
      content: [{ type: "tool_result", tool_use_id: "t1", content: "a.txt" }] } }) + "\n");
    await ctx.onLog("stdout", resultLine);
    return { exitCode: 0, signal: null, timedOut: false, sessionId: "s", usage: { inputTokens: 5, outputTokens: 1 } };
  };
  const runner = new PaperclipRunner(fakeExecute, { engine: "cli", command: "claude" });
  const events: unknown[] = [];
  const closed = new Promise<void>((resolve) => {
    runner.on("tool_event", (e: unknown) => events.push(e));
    runner.on("close", () => resolve());
  });
  await runner.start("hi", {});
  await closed;
  assert.deepEqual(events, [
    { id: "t1", phase: "call", name: "Bash", input: { command: "ls" } },
    { id: "t1", phase: "result", name: "Bash", output: "a.txt", ok: true },
  ]);
});

test("codex-jsonl mode emits tool_events for tool items but not agent messages", async () => {
  const fakeExecute: AdapterExecute = async (ctx) => {
    await ctx.onLog("stdout", codexLine({ type: "item.started", item: { id: "i1", type: "command_execution", command: "ls" } }));
    await ctx.onLog("stdout", codexLine({ type: "item.completed",
      item: { id: "i1", type: "command_execution", command: "ls", aggregated_output: "a.txt\n", exit_code: 0, status: "completed" } }));
    await ctx.onLog("stdout", codexAgentMessage("done"));
    return { exitCode: 0, signal: null, timedOut: false, sessionId: "s", summary: "done", usage: { inputTokens: 1, outputTokens: 1 } };
  };
  const runner = new PaperclipRunner(fakeExecute, { engine: "cli", command: "codex" },
    { promptInjection: "prompt-template", outputMode: "codex-jsonl", cliFlags: [] });
  const events: Array<{ phase: string; name: string }> = [];
  const closed = new Promise<void>((resolve) => {
    runner.on("tool_event", (e: { phase: string; name: string }) => events.push(e));
    runner.on("close", () => resolve());
  });
  await runner.start("hi", {});
  await closed;
  assert.deepEqual(events.map((e) => [e.phase, e.name]), [["call", "command_execution"], ["result", "command_execution"]]);
});

test("holds per-turn results until exit so a background-task resume is not cut off", async () => {
  // `claude -p` ends turn 1 with a `result`, waits for a background task, then runs
  // turn 2 and emits another. routes.ts closes the response on `result`, so an early
  // emit would drop everything turn 2 says.
  const secondResult = JSON.stringify({
    type: "result", subtype: "success", is_error: false, result: "Done",
    session_id: "s", total_cost_usd: 0.2, duration_ms: 1, duration_api_ms: 1,
    num_turns: 1, usage: { input_tokens: 2, output_tokens: 3 }, modelUsage: {},
  }) + "\n";
  let emittedBeforeExit = 0;
  const runner = new PaperclipRunner(async (ctx) => {
    await ctx.onLog("stdout", deltaLine);
    await ctx.onLog("stdout", resultLine);
    emittedBeforeExit = results.length;
    await ctx.onLog("stdout", deltaLine);
    await ctx.onLog("stdout", secondResult);
    return { exitCode: 0, signal: null, timedOut: false, sessionId: "s" };
  }, { engine: "cli", command: "claude" });
  const deltas: string[] = [];
  const results: ClaudeCliResult[] = [];
  const closed = new Promise<void>((resolve) => {
    runner.on("content_delta", (ev: ClaudeCliStreamEvent) => { deltas.push(ev.event.delta?.text || ""); });
    runner.on("result", (r: ClaudeCliResult) => { results.push(r); });
    runner.on("close", () => resolve());
  });

  await runner.start("hello prompt", {});
  await closed;

  assert.equal(emittedBeforeExit, 0, "no result while the run is still alive");
  assert.deepEqual(deltas, ["Hi", "\n\n", "Hi"]);
  assert.equal(results.length, 1);
  assert.equal(results[0].result, "Done");
  assert.equal(results[0].total_cost_usd, 0.2);
  assert.equal(results[0].usage.input_tokens, 7);
  assert.equal(results[0].usage.output_tokens, 4);
});

test("stamps a claude result with the last main-chain call and the model's window", async () => {
  // The result's own usage sums both calls (63k prompt tokens); the context holds
  // only what the last call sent and produced.
  const line = (value: unknown) => JSON.stringify(value) + "\n";
  const call = (input: number, read: number, output: number) => [
    line({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { usage: { input_tokens: input, cache_read_input_tokens: read, output_tokens: 1 } } } }),
    line({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_delta", usage: { input_tokens: input, cache_read_input_tokens: read, output_tokens: output } } }),
  ];
  const fakeExecute: AdapterExecute = async (ctx) => {
    await ctx.onLog("stdout", line({ type: "system", subtype: "init", model: "claude-opus-5", session_id: "s" }));
    for (const l of [...call(2, 31_000, 74), ...call(2, 32_990, 4)]) await ctx.onLog("stdout", l);
    await ctx.onLog("stdout", line({
      type: "result", subtype: "success", is_error: false, result: "Hi", session_id: "s",
      total_cost_usd: 0, duration_ms: 1, duration_api_ms: 1, num_turns: 2,
      usage: { input_tokens: 4, output_tokens: 78, cache_read_input_tokens: 63_990 },
      modelUsage: { "claude-opus-5[1m]": { inputTokens: 4, outputTokens: 78, costUSD: 0, contextWindow: 1_000_000 } },
    }));
    return { exitCode: 0, signal: null, timedOut: false, sessionId: "s" };
  };
  const runner = new PaperclipRunner(fakeExecute, { engine: "cli", command: "claude" });
  const results: ClaudeCliResult[] = [];
  const closed = new Promise<void>((resolve) => runner.on("close", () => resolve()));
  runner.on("result", (r: ClaudeCliResult) => { results.push(r); });
  await runner.start("hello", {});
  await closed;

  assert.deepEqual(results[0].contextUsage, { inputTokens: 32_992, outputTokens: 4, contextWindow: 1_000_000 });
  assert.equal(results[0].usage.cache_read_input_tokens, 63_990, "run totals stay as the CLI reported them");
});

test("stamps a codex result with the last call read from the session rollout", async () => {
  // `codex exec --json` prints run totals only; the per-call usage and the window
  // live in the rollout the CLI files under its managed home.
  const thread = "01a263f7-ccb4-71e2-a216-b3f22eef42c8";
  const paperclipHome = await mkdtemp(path.join(tmpdir(), "paperclip-home-"));
  const previous = { home: process.env.PAPERCLIP_HOME, instance: process.env.PAPERCLIP_INSTANCE_ID };
  process.env.PAPERCLIP_HOME = paperclipHome;
  delete process.env.PAPERCLIP_INSTANCE_ID;
  try {
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const dir = path.join(
      paperclipHome, "instances", "default", "companies", "local", "codex-home", "sessions",
      String(now.getFullYear()), pad(now.getMonth() + 1), pad(now.getDate()),
    );
    const fakeExecute: AdapterExecute = async () => {
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, `rollout-x-${thread}.jsonl`), JSON.stringify({
        type: "event_msg",
        payload: { type: "token_count", info: {
          last_token_usage: { input_tokens: 35_023, output_tokens: 125 }, model_context_window: 475_000,
        } },
      }) + "\n");
      return { exitCode: 0, signal: null, timedOut: false, sessionId: thread,
        summary: "done", usage: { inputTokens: 180_000, cachedInputTokens: 150_000, outputTokens: 900 } };
    };
    const run = async (execute: AdapterExecute) => {
      const runner = new PaperclipRunner(execute, { engine: "cli", command: "codex" },
        { promptInjection: "prompt-template", outputMode: "codex-jsonl", cliFlags: [], engine: "codex" });
      const results: ClaudeCliResult[] = [];
      const closed = new Promise<void>((resolve) => runner.on("close", () => resolve()));
      runner.on("result", (r: ClaudeCliResult) => { results.push(r); });
      await runner.start("hello", {});
      await closed;
      return results[0];
    };

    const result = await run(fakeExecute);
    assert.deepEqual(result.contextUsage, { inputTokens: 35_023, outputTokens: 125, contextWindow: 475_000 });
    assert.equal(result.usage.input_tokens, 30_000, "run totals still come from the adapter");

    // No rollout for the thread: the result simply carries no context usage.
    const missing = await run(async () => ({ exitCode: 0, signal: null, timedOut: false,
      sessionId: "99999999-9999-9999-9999-999999999999", summary: "done" }));
    assert.ok(!("contextUsage" in missing));
  } finally {
    if (previous.home === undefined) delete process.env.PAPERCLIP_HOME; else process.env.PAPERCLIP_HOME = previous.home;
    if (previous.instance !== undefined) process.env.PAPERCLIP_INSTANCE_ID = previous.instance;
    await rm(paperclipHome, { recursive: true, force: true });
  }
});

/** Runs `execute` on a runner that was killed while the run was in flight. */
async function runKilled(execute: AdapterExecute, engine?: string): Promise<{ errors: Error[]; code: number | null; warnings: string[] }> {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const runner = new PaperclipRunner(
    async (ctx) => { await gate; return execute(ctx); },
    { engine: "cli", command: "codex" },
    { promptInjection: "prompt-template", outputMode: "codex-jsonl", cliFlags: [], engine },
  );
  const errors: Error[] = [];
  const warnings: string[] = [];
  const realWarn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")); };
  try {
    const closed = new Promise<number | null>((resolve) => {
      runner.on("error", (e: Error) => { errors.push(e); });
      runner.on("close", (code: number | null) => resolve(code));
    });
    await runner.start("hi", {});
    runner.kill();
    release();
    return { errors, code: await closed, warnings };
  } finally {
    console.warn = realWarn;
  }
}

test("a killed codex run that exits nonzero closes without an error", async () => {
  // Codex answers the SIGTERM a client disconnect sends by interrupting its turn
  // and exiting 1 with no error event and an empty stderr, so the adapter can
  // only report the exit code. That is the cancellation itself, not a failure.
  const { errors, code, warnings } = await runKilled(async () => ({
    exitCode: 1, signal: null, timedOut: false, sessionId: "s", summary: "",
    errorMessage: "Codex exited with code 1", errorCode: "codex_harness_crash",
    errorFamily: "transient_upstream",
  }), "codex");

  assert.equal(errors.length, 0, "a cancelled run is not reported as an error");
  assert.equal(code, 1, "the close code still shows the run did not finish");
  assert.equal(warnings.filter((w) => /codex run cancelled/.test(w)).length, 1, "the cancellation is noted once");
});

test("a killed run whose adapter throws closes without an error", async () => {
  const { errors, code, warnings } = await runKilled(async () => { throw new Error("spawn aborted"); });

  assert.equal(errors.length, 0);
  assert.equal(code, 1);
  assert.ok(warnings.some((w) => /CLI run cancelled/.test(w)), "an unnamed engine is still noted");
});

test("a killed run that still finished closes as a success", async () => {
  const { errors, code, warnings } = await runKilled(async () => ({
    exitCode: 0, signal: null, timedOut: false, sessionId: "s", summary: "done",
  }));

  assert.equal(errors.length, 0);
  assert.equal(code, 0);
  assert.equal(warnings.filter((w) => /run cancelled/.test(w)).length, 0, "a completed run was not cancelled");
});

/** Runs `execute` on a runner that is killed only after the adapter has settled. */
async function runKilledLate(execute: AdapterExecute): Promise<{ errors: Error[]; code: number | null; warnings: string[] }> {
  const runner = new PaperclipRunner(
    execute,
    { engine: "cli", command: "codex" },
    { promptInjection: "prompt-template", outputMode: "codex-jsonl", cliFlags: [], engine: "codex" },
  );
  // Cleanup is the first await after the adapter settles, so a client disconnect
  // landing here is the latest kill() that can still race the terminal events.
  const internals = runner as unknown as { cleanupRunDirectories: (home?: string) => Promise<void> };
  const cleanup = internals.cleanupRunDirectories.bind(runner);
  internals.cleanupRunDirectories = async (home) => { runner.kill(); await cleanup(home); };
  const errors: Error[] = [];
  const warnings: string[] = [];
  const realWarn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")); };
  try {
    const closed = new Promise<number | null>((resolve) => {
      runner.on("error", (e: Error) => { errors.push(e); });
      runner.on("close", (code: number | null) => resolve(code));
    });
    await runner.start("hi", {});
    return { errors, code: await closed, warnings };
  } finally {
    console.warn = realWarn;
  }
}

test("a kill() after a codex run already failed still reports the failure", async () => {
  const { errors, code, warnings } = await runKilledLate(async () => ({
    exitCode: 1, signal: null, timedOut: false, sessionId: "s", summary: "",
    errorMessage: "usage limit reached", errorCode: "codex_harness_crash",
    errorFamily: "transient_upstream",
  }));

  assert.equal(errors.length, 1, "a failure that preceded the kill is not masked");
  assert.match(errors[0].message, /usage limit reached/);
  assert.equal(code, 1);
  assert.equal(warnings.filter((w) => /run cancelled/.test(w)).length, 0);
});

test("a kill() after the adapter already threw still reports the error", async () => {
  const { errors, code, warnings } = await runKilledLate(async () => { throw new Error("spawn failed"); });

  assert.equal(errors.length, 1);
  assert.equal(errors[0].message, "spawn failed");
  assert.equal(code, 1);
  assert.equal(warnings.filter((w) => /run cancelled/.test(w)).length, 0);
});

test("a cancelled run keeps the masked failure reason in its warning", async () => {
  const { warnings } = await runKilled(async () => { throw new Error("spawn aborted"); }, "codex");

  assert.ok(warnings.some((w) => /codex run cancelled before it finished: spawn aborted/.test(w)));
});
