import { test } from "node:test";
import assert from "node:assert/strict";
import type { Request, Response } from "express";
import { EventEmitter } from "events";

// Import the module under test AND the registry we will stub.
import { handleChatCompletions, parseServiceTier } from "./routes.js";
import { runnerFactory, resolvePaperclipModel } from "../adapter/paperclip-registry.js";
import { usageTracker } from "../usage/tracker.js";
import { PaperclipRunner, type AdapterExecute } from "../adapter/paperclip-runner.js";
import { AUTH_UI_AVAILABLE_HEADER } from "../isolation/worker-protocol.js";

// NOTE on seam: the task-4 brief's plan reassigns the namespace-import binding
// `registry.createRunner` directly. In real ESM (this repo builds to ESM
// output), module namespace object properties are read-only/non-configurable,
// so `tsc` rejects that assignment outright:
//   error TS2540: Cannot assign to 'createRunner' because it is a read-only property.
// Instead, `paperclip-registry.ts` exports a mutable holder object
// (`runnerFactory = { create: createRunner }`) and `routes.ts` calls through
// `runnerFactory.create(...)`. Reassigning a plain object's property is legal
// ESM/TS, so the test below swaps `runnerFactory.create` and restores it in
// `finally`. This proves the exact same thing the brief's test intended:
// a `paperclip/*` request streams SSE deltas from a FAKE execute(), driven
// through the REAL handleChatCompletions, with no `claude` subprocess spawned.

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

function fakeRes(): Response & { body: string; ended: boolean; headers: Record<string, string> } {
  const emitter = new EventEmitter();
  const res: any = emitter;
  res.body = "";
  res.ended = false;
  res.headers = {} as Record<string, string>;
  res.writableEnded = false;
  res.writable = true;
  res.headersSent = false;
  res.setHeader = (k: string, v: string) => { res.headers[k] = v; };
  res.flushHeaders = () => { res.headersSent = true; };
  res.write = (chunk: string) => { res.body += chunk; return true; };
  // Mirror Express: sending a response commits headers and ends the writable side,
  // so the route's post-send guards (!res.headersSent / res.writable) see it as done.
  res.end = () => {
    res.ended = true; res.writableEnded = true; res.writable = false; res.headersSent = true;
    emitter.emit("close");
  };
  res.status = () => res;
  res.json = (obj: unknown) => {
    res.body += JSON.stringify(obj);
    res.ended = true; res.writableEnded = true; res.writable = false; res.headersSent = true;
    return res;
  };
  return res;
}

test("paperclip/* model streams SSE deltas through the real route handler", async () => {
  const fakeExecute: AdapterExecute = async (ctx) => {
    await ctx.onLog("stdout", deltaLine);
    await ctx.onLog("stdout", resultLine);
    return { exitCode: 0, signal: null, timedOut: false, sessionId: "s",
      usage: { inputTokens: 3, outputTokens: 1 } };
  };
  const orig = runnerFactory.create;
  runnerFactory.create = (model: string) =>
    model.startsWith("paperclip/")
      ? new PaperclipRunner(fakeExecute, { engine: "cli" })
      : orig(model);

  try {
    const req = { body: { model: "paperclip/claude_local", stream: true,
      messages: [{ role: "user", content: "hi" }] } } as unknown as Request;
    const res = fakeRes();
    await handleChatCompletions(req, res);
    assert.match(res.body, /"content":"Yo"/, "streamed delta present in SSE body");
    assert.match(res.body, /data: \[DONE\]/, "terminated with [DONE]");
  } finally {
    runnerFactory.create = orig;
  }
});

const codexAgentMessage = (text: string) =>
  JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } }) + "\n";

test("streaming JSON mode extracts the final codex answer, not an intermediate JSON block", async () => {
  // codex-jsonl streams one delta per agent_message block, so the client-side
  // jsonBuffer concatenates every block. When an intermediate block is itself
  // valid JSON, extractJsonFromText (first-match) must NOT return it: the final
  // answer (result.result = result.summary) is authoritative.
  const fakeExecute: AdapterExecute = async (ctx) => {
    await ctx.onLog("stdout", codexAgentMessage('{"status":"working"}'));
    await ctx.onLog("stdout", codexAgentMessage('{"answer":42}'));
    return { exitCode: 0, signal: null, timedOut: false, sessionId: "s",
      summary: '{"answer":42}', usage: { inputTokens: 3, outputTokens: 2 } };
  };
  const orig = runnerFactory.create;
  runnerFactory.create = (model: string) =>
    model.startsWith("paperclip/")
      ? new PaperclipRunner(fakeExecute, { engine: "cli", command: "codex" },
        { promptInjection: "prompt-template", outputMode: "codex-jsonl", cliFlags: [] })
      : orig(model);

  try {
    const req = { body: { model: "paperclip/codex_local", stream: true,
      response_format: { type: "json_object" },
      messages: [{ role: "user", content: "hi" }] } } as unknown as Request;
    const res = fakeRes();
    await handleChatCompletions(req, res);
    assert.match(res.body, /"content":"\{\\"answer\\":42\}"/, "final answer JSON is emitted");
    assert.doesNotMatch(res.body, /"content":"\{\\"status\\":\\"working\\"\}"/,
      "the intermediate JSON status block is NOT what the client receives");
    assert.match(res.body, /data: \[DONE\]/, "terminated with [DONE]");
  } finally {
    runnerFactory.create = orig;
  }
});

test("usage-limit failure returns 429 insufficient_quota with the verbatim message (non-streaming)", async () => {
  // A Claude Max usage limit must reach the client as a 429 carrying the CLI's own
  // message, matching how the OpenAI endpoint reports quota exhaustion.
  const limitMsg = "Claude AI usage limit reached. Resets at 3pm.";
  const quotaExecute: AdapterExecute = async () => ({
    exitCode: 1, signal: null, timedOut: false,
    errorMessage: limitMsg, errorCode: "provider_quota", errorFamily: "provider_quota",
  });
  const orig = runnerFactory.create;
  runnerFactory.create = (model: string) =>
    model.startsWith("paperclip/")
      ? new PaperclipRunner(quotaExecute, { engine: "cli" })
      : orig(model);

  try {
    const req = { body: { model: "paperclip/claude_local", stream: false,
      messages: [{ role: "user", content: "hi" }] } } as unknown as Request;
    const res = fakeRes();
    let statusCode = 0;
    res.status = (code: number) => { statusCode = code; return res; };

    await handleChatCompletions(req, res);

    assert.equal(statusCode, 429, "usage limit -> HTTP 429");
    assert.match(res.body, /"type":"insufficient_quota"/, "OpenAI insufficient_quota type");
    assert.match(res.body, /Claude AI usage limit reached\. Resets at 3pm\./, "verbatim CLI message");
  } finally {
    runnerFactory.create = orig;
  }
});

test("usage-limit failure streams the verbatim error in-band (streaming)", async () => {
  const limitMsg = "Claude AI usage limit reached. Resets at 3pm.";
  const quotaExecute: AdapterExecute = async () => ({
    exitCode: 1, signal: null, timedOut: false,
    errorMessage: limitMsg, errorCode: "provider_quota", errorFamily: "provider_quota",
  });
  const orig = runnerFactory.create;
  runnerFactory.create = (model: string) =>
    model.startsWith("paperclip/")
      ? new PaperclipRunner(quotaExecute, { engine: "cli" })
      : orig(model);

  try {
    const req = { body: { model: "paperclip/claude_local", stream: true,
      messages: [{ role: "user", content: "hi" }] } } as unknown as Request;
    const res = fakeRes();
    await handleChatCompletions(req, res);

    assert.match(res.body, /"type":"insufficient_quota"/, "in-band OpenAI error type");
    assert.match(res.body, /Claude AI usage limit reached\. Resets at 3pm\./, "verbatim message in the stream");
    assert.doesNotMatch(res.body, /"content":"/, "no empty success delta precedes the error");
  } finally {
    runnerFactory.create = orig;
  }
});

for (const stream of [true, false]) {
  test(`a Codex 429 is a retryable rate_limit_exceeded, asked once (stream=${stream})`, async () => {
    // The adapter resolves Codex's plain 429 without any classification.
    const message = "exceeded retry limit, last status: 429 Too Many Requests, request id: test-request";
    let runs = 0;
    const rateLimited: AdapterExecute = async () => {
      runs += 1;
      return { exitCode: 1, signal: null, timedOut: false, errorMessage: message, errorCode: null, errorFamily: null };
    };
    const orig = runnerFactory.create;
    runnerFactory.create = () => new PaperclipRunner(rateLimited, { engine: "cli" },
      { promptInjection: "prompt-template", outputMode: "codex-jsonl", cliFlags: [], engine: "codex" });

    try {
      const req = { body: { model: "paperclip/codex_local", stream,
        messages: [{ role: "user", content: "hi" }] } } as unknown as Request;
      const res = fakeRes();
      let statusCode = 200;
      res.status = (code: number) => { statusCode = code; return res; };
      await handleChatCompletions(req, res);

      assert.equal(statusCode, stream ? 200 : 429);
      assert.match(res.body, /"type":"rate_limit_exceeded","code":"rate_limit_exceeded"/);
      assert.ok(res.body.includes(message), "verbatim CLI message");
      assert.equal(runs, 1, "the proxy must not replay a turn whose tools may have run");
    } finally {
      runnerFactory.create = orig;
    }
  });
}

test("a rejected runner start ends an already-open SSE response", async () => {
  // A codex_custom home can fail before its adapter starts (read-only disk,
  // permissions, full volume). Headers are flushed before start(), so this must
  // become an in-band SSE error rather than rejecting to the outer HTTP handler.
  const orig = runnerFactory.create;
  runnerFactory.create = (model: string) => {
    if (!model.startsWith("paperclip/")) return orig(model);
    const failedStart = new EventEmitter() as EventEmitter & {
      start: () => Promise<void>;
      kill: () => void;
    };
    failedStart.start = async () => { throw new Error("cannot prepare custom Codex home"); };
    failedStart.kill = () => {};
    return failedStart as unknown as ReturnType<typeof runnerFactory.create>;
  };

  try {
    const req = { body: { model: "paperclip/codex_custom", stream: true,
      messages: [{ role: "user", content: "hi" }] } } as unknown as Request;
    const res = fakeRes();
    await handleChatCompletions(req, res);

    assert.match(res.body, /cannot prepare custom Codex home/);
    assert.match(res.body, /"type":"server_error"/);
    assert.ok(res.ended, "the SSE response must be ended");
  } finally {
    runnerFactory.create = orig;
  }
});

test("unregistered paperclip/* model returns 404 model_not_found (never runs Claude)", async () => {
  // Uses the REAL runnerFactory.create: an unregistered paperclip/* id must produce a
  // clean client error, not a spawned Claude subprocess and not a generic 500.
  const req = { body: { model: "paperclip/definitely_not_registered", stream: false,
    messages: [{ role: "user", content: "hi" }] } } as unknown as Request;
  const res = fakeRes();
  let statusCode = 0;
  res.status = (code: number) => { statusCode = code; return res; };

  await handleChatCompletions(req, res);

  assert.equal(statusCode, 404, "unknown paperclip adapter -> 404");
  assert.match(res.body, /"code":"model_not_found"/, "OpenAI-style model_not_found code");
  assert.match(res.body, /paperclip\/definitely_not_registered/, "error names the requested model");
});

test("a Codex token refresh failure returns 401 engine_unauthenticated naming the engine", async () => {
  // Collavre drives the matching /v1/auth flow off this payload, so the code must
  // be machine-distinguishable from a bad proxy key and must name the engine.
  const authMsg = "Your access token could not be refreshed. Please log out and sign in again.";
  const authExecute: AdapterExecute = async () => ({
    exitCode: 1, signal: null, timedOut: false,
    errorMessage: authMsg,
  });
  const orig = runnerFactory.create;
  runnerFactory.create = (model: string) =>
    model.startsWith("paperclip/")
      ? new PaperclipRunner(authExecute, { engine: "cli" }, { engine: "codex", outputMode: "codex-jsonl" })
      : orig(model);

  try {
    const req = {
      app: { locals: { cliProxyRole: "gateway", authUiEnabled: true } },
      headers: { host: "attacker.example" },
      body: { model: "paperclip/codex_local", stream: false,
	messages: [{ role: "user", content: "hi" }] },
    } as unknown as Request;
    const res = fakeRes();
    let statusCode = 0;
    res.status = (code: number) => { statusCode = code; return res; };

    await handleChatCompletions(req, res);

    assert.equal(statusCode, 401, "unauthenticated CLI -> HTTP 401");
    const payload = JSON.parse(res.body) as {
      error: { code: string; engine: string; message: string; auth_url: string };
    };
    assert.equal(payload.error.code, "engine_unauthenticated");
    assert.equal(payload.error.engine, "codex", "names which login flow to open");
    assert.equal(payload.error.auth_url, "/auth?engine=codex", "offers a relative, Host-safe UI link");
    assert.equal(payload.error.message, authMsg, "verbatim CLI message");

    const spoofedReq = {
      app: { locals: { cliProxyRole: "gateway", authUiEnabled: false } },
      headers: { [AUTH_UI_AVAILABLE_HEADER]: "1" },
      body: req.body,
    } as unknown as Request;
    const spoofedRes = fakeRes();
    await handleChatCompletions(spoofedReq, spoofedRes);
    const spoofedPayload = JSON.parse(spoofedRes.body) as { error: { auth_url?: string } };
    assert.equal(spoofedPayload.error.auth_url, undefined, "gateway callers cannot spoof UI availability");
  } finally {
    runnerFactory.create = orig;
  }
});

test("a streaming Codex re-login prompt names the engine in-band when model refresh also got a 401", async () => {
  // The rejected token also fails Codex's model list refresh. That stays on stderr;
  // the final error alone decides what the caller sees.
  const authMsg = "Your access token could not be refreshed because your refresh token was revoked. Please log out and sign in again.";
  const authExecute: AdapterExecute = async (ctx) => {
    await ctx.onLog("stderr", "ERROR codex_models_manager::manager: failed to refresh available models: unexpected status 401 Unauthorized\n");
    return { exitCode: 1, signal: null, timedOut: false, errorMessage: authMsg };
  };
  const orig = runnerFactory.create;
  runnerFactory.create = () => new PaperclipRunner(
    authExecute, { engine: "cli" }, { engine: "codex", outputMode: "codex-jsonl" },
  );

  try {
    const req = {
      app: { locals: { cliProxyRole: "gateway", authUiEnabled: true } },
      headers: {},
      body: { model: "paperclip/codex_local", stream: true,
	messages: [{ role: "user", content: "hi" }] },
    } as unknown as Request;
    const res = fakeRes();

    await handleChatCompletions(req, res);

    const errors = res.body.split("\n")
      .filter((line) => line.startsWith("data: {"))
      .map((line) => JSON.parse(line.slice(6)).error)
      .filter(Boolean);
    assert.deepEqual(errors.map(({ message, code, engine, auth_url }) => ({ message, code, engine, auth_url })), [
      { message: authMsg, code: "engine_unauthenticated", engine: "codex", auth_url: "/auth?engine=codex" },
    ]);
  } finally {
    runnerFactory.create = orig;
  }
});

test("a streaming auth error carries the same relative auth UI link in-band", async () => {
  const authExecute: AdapterExecute = async () => ({
    exitCode: 1, signal: null, timedOut: false,
    errorMessage: "Please authenticate.", errorCode: "claude_auth_required",
  });
  const orig = runnerFactory.create;
  runnerFactory.create = () => new PaperclipRunner(
    authExecute,
    { engine: "cli" },
    { engine: "claude" },
  );

  try {
    const req = {
      app: { locals: { cliProxyRole: "gateway", authUiEnabled: true } },
      headers: {},
      body: { model: "paperclip/claude_local", stream: true,
	messages: [{ role: "user", content: "hi" }] },
    } as unknown as Request;
    const res = fakeRes();

    await handleChatCompletions(req, res);

    assert.match(res.body, /"code":"engine_unauthenticated"/);
    assert.match(res.body, /"auth_url":"\/auth\?engine=claude"/);
  } finally {
    runnerFactory.create = orig;
  }
});

test("the Codex managed-home credential preflight returns a streaming login error", async () => {
  const authExecute: AdapterExecute = async () => {
    throw new Error('no Codex credentials provisioned for managed home "/tmp/codex-home" ' +
      "(no usable auth.json and OPENAI_API_KEY is empty). Sign in to Codex on the host.");
  };
  const orig = runnerFactory.create;
  runnerFactory.create = () => new PaperclipRunner(
    authExecute,
    { engine: "cli" },
    { engine: "codex" },
  );

  try {
    const req = {
      app: { locals: { cliProxyRole: "gateway", authUiEnabled: true } },
      headers: {},
      body: { model: "paperclip/codex_local", stream: true,
	messages: [{ role: "user", content: "hi" }] },
    } as unknown as Request;
    const res = fakeRes();

    await handleChatCompletions(req, res);

    assert.match(res.body, /"code":"engine_unauthenticated"/);
    assert.match(res.body, /"engine":"codex"/);
    assert.doesNotMatch(res.body, /\/tmp\/codex-home/);
    assert.match(res.body, /"auth_url":"\/auth\?engine=codex"/);
  } finally {
    runnerFactory.create = orig;
  }
});

test("a model id outside the paperclip namespace is a 404 model_not_found", async () => {
  // Uses the real runnerFactory.create: if a legacy claude-max/* alias ever comes
  // back, this catches it.
  const req = {
    body: { model: "claude-max/claude-opus-4-6", messages: [{ role: "user", content: "hi" }] },
  } as unknown as Request;
  let status = 0;
  let payload: any;
  const res = {
    headersSent: false,
    status(code: number) { status = code; return this; },
    json(obj: unknown) { payload = obj; return this; },
  } as unknown as Response;

  await handleChatCompletions(req, res);

  assert.equal(status, 404);
  assert.equal(payload.error.code, "model_not_found");
});

// `paperclip/claude_local` names an adapter, not a model — the CLI picks the model.
// Both response paths must bill what actually ran, or /v1/usage prices an Opus run
// at Sonnet rates (the tracker classifies any id without "opus"/"haiku" as Sonnet).
const opusResultLine = JSON.stringify({
  type: "result", subtype: "success", is_error: false, result: "Yo",
  session_id: "s", total_cost_usd: 0, duration_ms: 1, duration_api_ms: 1,
  num_turns: 1, usage: { input_tokens: 3, output_tokens: 1 },
  modelUsage: { "claude-opus-5[1m]": { inputTokens: 3, outputTokens: 1, costUSD: 0 } },
}) + "\n";

for (const stream of [true, false]) {
  test(`${stream ? "streaming" : "non-streaming"} usage is billed by the model the CLI ran`, async () => {
    const fakeExecute: AdapterExecute = async (ctx) => {
      await ctx.onLog("stdout", deltaLine);
      await ctx.onLog("stdout", opusResultLine);
      return { exitCode: 0, signal: null, timedOut: false, sessionId: "s",
        usage: { inputTokens: 3, outputTokens: 1 } };
    };
    const orig = runnerFactory.create;
    runnerFactory.create = (model: string) =>
      model.startsWith("paperclip/")
        ? new PaperclipRunner(fakeExecute, { engine: "cli" })
        : orig(model);

    try {
      const req = { body: { model: "paperclip/claude_local", stream,
        messages: [{ role: "user", content: "hi" }] } } as unknown as Request;
      await handleChatCompletions(req, fakeRes());
      const [recorded] = usageTracker.getRecent(1);
      assert.equal(recorded.model, "opus");
    } finally {
      runnerFactory.create = orig;
    }
  });
}

/** Every `data:` payload of an SSE body except the terminal [DONE] sentinel. */
function sseChunks(body: string): Array<Record<string, any>> {
  return body
    .split("\n")
    .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
    .map((line) => JSON.parse(line.slice("data: ".length)));
}

/** Drives one streaming request through the real route against a fake adapter. */
async function streamThroughFakeAdapter(
  body: Record<string, unknown>,
  execute: AdapterExecute,
): Promise<string> {
  const orig = runnerFactory.create;
  runnerFactory.create = (model: string) =>
    model.startsWith("paperclip/")
      ? new PaperclipRunner(execute, { engine: "cli" })
      : orig(model);
  try {
    const req = { body: { stream: true, messages: [{ role: "user", content: "hi" }], ...body } } as unknown as Request;
    const res = fakeRes();
    await handleChatCompletions(req, res);
    return res.body;
  } finally {
    runnerFactory.create = orig;
  }
}

const cachedResultLine = JSON.stringify({
  type: "result", subtype: "success", is_error: false, result: "Yo",
  session_id: "s", total_cost_usd: 0, duration_ms: 1, duration_api_ms: 1,
  num_turns: 1, modelUsage: {},
  usage: {
    input_tokens: 2, output_tokens: 7,
    cache_read_input_tokens: 30_000, cache_creation_input_tokens: 500,
  },
}) + "\n";

const streamUsageExecute: AdapterExecute = async (ctx) => {
  await ctx.onLog("stdout", deltaLine);
  await ctx.onLog("stdout", cachedResultLine);
  return { exitCode: 0, signal: null, timedOut: false, sessionId: "s",
    usage: { inputTokens: 2, outputTokens: 7, cachedInputTokens: 30_000 } };
};

// A run whose subagent spent far more than the main chain: `usage` sees only the
// main chain, `modelUsage` sees both.
const sidechainResultLine = JSON.stringify({
  type: "result", subtype: "success", is_error: false, result: "Yo",
  session_id: "s", total_cost_usd: 0, duration_ms: 1, duration_api_ms: 1,
  num_turns: 1,
  usage: { input_tokens: 2, output_tokens: 7, cache_read_input_tokens: 1_000 },
  modelUsage: {
    "claude-opus-5": {
      inputTokens: 2, outputTokens: 7, cacheReadInputTokens: 1_000, costUSD: 0,
    },
    "claude-haiku-4-5": {
      inputTokens: 40, outputTokens: 900, cacheReadInputTokens: 5_000, costUSD: 0,
    },
  },
}) + "\n";

const sidechainExecute: AdapterExecute = async (ctx) => {
  await ctx.onLog("stdout", deltaLine);
  await ctx.onLog("stdout", sidechainResultLine);
  return { exitCode: 0, signal: null, timedOut: false, sessionId: "s",
    usage: { inputTokens: 2, outputTokens: 7 } };
};

test("stream_options.include_usage emits a terminal usage chunk before [DONE]", async () => {
  const body = await streamThroughFakeAdapter(
    { model: "paperclip/claude_local", stream_options: { include_usage: true } },
    streamUsageExecute,
  );

  const usageChunks = sseChunks(body).filter((c) => c.usage);
  assert.equal(usageChunks.length, 1, "exactly one usage chunk");
  assert.deepEqual(usageChunks[0].choices, [], "usage rides a chunk with no choices");
  assert.equal(usageChunks[0].usage.prompt_tokens, 30_502);
  assert.equal(usageChunks[0].usage.completion_tokens, 7);
  assert.equal(usageChunks[0].usage.total_tokens, 30_509);
  assert.equal(usageChunks[0].usage.prompt_tokens_details.cached_tokens, 30_000);
  assert.ok(
    body.indexOf('"usage"') < body.indexOf("data: [DONE]"),
    "usage chunk precedes the [DONE] sentinel",
  );
});

test("stream_options.include_usage marks every other chunk usage:null", async () => {
  // The OpenAI contract: when usage is requested, non-terminal chunks still carry
  // the key so a client can read chunk.usage unconditionally.
  const body = await streamThroughFakeAdapter(
    { model: "paperclip/claude_local", stream_options: { include_usage: true } },
    streamUsageExecute,
  );

  const contentChunks = sseChunks(body).filter((c) => c.choices.length > 0);
  assert.ok(contentChunks.length >= 2, "content deltas plus the finish chunk");
  for (const chunk of contentChunks) {
    assert.ok("usage" in chunk, "non-terminal chunk carries the usage key");
    assert.equal(chunk.usage, null);
  }
});

test("streaming without stream_options emits no usage chunk", async () => {
  // Spec default. A usage chunk has an empty choices array, which crashes SDKs
  // that read chunk.choices[0] — so it must only appear when asked for.
  const body = await streamThroughFakeAdapter(
    { model: "paperclip/claude_local" },
    streamUsageExecute,
  );

  assert.doesNotMatch(body, /"usage"/, "no usage field anywhere in the stream");
  assert.match(body, /data: \[DONE\]/);
});

test("streaming JSON mode still emits the usage chunk when requested", async () => {
  // jsonMode buffers deltas and flushes one chunk from the terminal result, a
  // separate write path from the plain-delta one.
  const body = await streamThroughFakeAdapter(
    {
      model: "paperclip/claude_local",
      response_format: { type: "json_object" },
      stream_options: { include_usage: true },
    },
    async (ctx) => {
      await ctx.onLog("stdout", JSON.stringify({
        type: "result", subtype: "success", is_error: false, result: '{"answer":42}',
        session_id: "s", total_cost_usd: 0, duration_ms: 1, duration_api_ms: 1,
        num_turns: 1, modelUsage: {}, usage: { input_tokens: 2, output_tokens: 7 },
      }) + "\n");
      return { exitCode: 0, signal: null, timedOut: false, sessionId: "s",
        usage: { inputTokens: 2, outputTokens: 7 } };
    },
  );

  const usageChunks = sseChunks(body).filter((c) => c.usage);
  assert.equal(usageChunks.length, 1);
  assert.equal(usageChunks[0].usage.total_tokens, 9);
});

test("non-streaming usage reports cache tokens in prompt_tokens", async () => {
  const orig = runnerFactory.create;
  runnerFactory.create = (model: string) =>
    model.startsWith("paperclip/")
      ? new PaperclipRunner(streamUsageExecute, { engine: "cli" })
      : orig(model);
  try {
    const req = { body: { model: "paperclip/claude_local", stream: false,
      messages: [{ role: "user", content: "hi" }] } } as unknown as Request;
    const res = fakeRes();
    await handleChatCompletions(req, res);
    const payload = JSON.parse(res.body);
    assert.equal(payload.usage.prompt_tokens, 30_502);
    assert.equal(payload.usage.prompt_tokens_details.cached_tokens, 30_000);
  } finally {
    runnerFactory.create = orig;
  }
});

test("terminal usage chunk covers subagent runs, not just the main chain", async () => {
  const body = await streamThroughFakeAdapter(
    { model: "paperclip/claude_local", stream_options: { include_usage: true } },
    sidechainExecute,
  );

  const usageChunks = sseChunks(body).filter((c) => c.usage);
  assert.equal(usageChunks.length, 1);
  assert.equal(usageChunks[0].usage.prompt_tokens, 6_042);
  assert.equal(usageChunks[0].usage.completion_tokens, 907);
  assert.equal(usageChunks[0].usage.prompt_tokens_details.cached_tokens, 6_000);
});

test("non-streaming usage covers subagent runs", async () => {
  // Streaming and non-streaming must agree on the same run — a client switching
  // stream on/off would otherwise see two different bills for one request.
  const orig = runnerFactory.create;
  runnerFactory.create = (model: string) =>
    model.startsWith("paperclip/")
      ? new PaperclipRunner(sidechainExecute, { engine: "cli" })
      : orig(model);
  try {
    const req = { body: { model: "paperclip/claude_local", stream: false,
      messages: [{ role: "user", content: "hi" }] } } as unknown as Request;
    const res = fakeRes();
    await handleChatCompletions(req, res);
    const payload = JSON.parse(res.body);
    assert.equal(payload.usage.prompt_tokens, 6_042);
    assert.equal(payload.usage.completion_tokens, 907);
  } finally {
    runnerFactory.create = orig;
  }
});

for (const engine of ["claude", "codex"] as const) {
  for (const stream of [false, true]) {
    test(`${engine} request effort overrides defaults per request (stream=${stream})`, async () => {
      const key = engine === "claude" ? "effort" : "modelReasoningEffort";
      const otherKey = engine === "claude" ? "modelReasoningEffort" : "effort";
      const baseConfig = { [key]: "medium" };
      const configs: Record<string, unknown>[] = [];
      const fakeExecute: AdapterExecute = async (ctx) => {
        configs.push(ctx.config);
        await ctx.onLog("stdout", deltaLine);
        await ctx.onLog("stdout", resultLine);
        return { exitCode: 0, signal: null, timedOut: false };
      };
      const original = runnerFactory.create;
      runnerFactory.create = (model) => {
        const resolved = resolvePaperclipModel(model)!;
        return new PaperclipRunner(fakeExecute, baseConfig, {
          engine: resolved.spec.authEngine, model: resolved.cliModel,
        });
      };
      try {
        for (const effort of ["high", "low", undefined, null, "", "   "]) {
          const res = fakeRes();
          await handleChatCompletions({ body: {
            model: `paperclip/${engine === "claude" ? "claude" : "codex"}_local/test-model`,
            messages: [{ role: "user", content: "hi" }], stream,
            ...(effort === undefined ? {} : { reasoning_effort: effort }),
          } } as Request, res);
          assert.match(res.body, /Yo/);
          if (stream) assert.match(res.body, /data: \[DONE\]/);
        }
        assert.deepEqual(configs.map((config) => config[key]),
          ["high", "low", "medium", "medium", "medium", "medium"]);
        assert.ok(configs.every((config) => !(otherKey in config)));
        assert.ok(configs.every((config) => config.model === "test-model"));
        assert.deepEqual(baseConfig, { [key]: "medium" });
      } finally {
        runnerFactory.create = original;
      }
    });
  }
}

const toolExecute: AdapterExecute = async (ctx) => {
  await ctx.onLog("stdout", JSON.stringify({ type: "assistant", message: {
    content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }] } }) + "\n");
  await ctx.onLog("stdout", JSON.stringify({ type: "user", message: {
    content: [{ type: "tool_result", tool_use_id: "t1", content: "a.txt" }] } }) + "\n");
  await ctx.onLog("stdout", deltaLine);
  await ctx.onLog("stdout", resultLine);
  return { exitCode: 0, signal: null, timedOut: false, sessionId: "s", usage: { inputTokens: 3, outputTokens: 1 } };
};

test("x_cli_events:reasoning streams tool activity as reasoning_content, leaving content untouched", async () => {
  const body = await streamThroughFakeAdapter(
    { model: "paperclip/claude_local", x_cli_events: "reasoning" },
    toolExecute,
  );
  const deltas = sseChunks(body).map((c) => c.choices[0]?.delta ?? {});
  const reasoning = deltas.filter((d) => d.reasoning_content);
  assert.equal(reasoning.length, 2, "one chunk per call and per result");
  assert.equal(reasoning[0].role, "assistant", "the first chunk opens the assistant turn");
  assert.equal(reasoning.map((d) => d.reasoning_content).join(""), "🔧 #1 Bash(ls)\n  ✓\n  │ a.txt\n");
  assert.deepEqual(reasoning[1].x_cli_events, [{ id: "t1", phase: "result", name: "Bash", output: "a.txt", ok: true }]);
  assert.equal(deltas.filter((d) => d.content).map((d) => d.content).join(""), "Yo");
  assert.ok(reasoning.every((d) => d.content === undefined), "tool text never leaks into content");
});

test("interleaved parallel results name the call they belong to", async () => {
  const parallelExecute: AdapterExecute = async (ctx) => {
    await ctx.onLog("stdout", JSON.stringify({ type: "assistant", message: { content: [
      { type: "tool_use", id: "a", name: "Bash", input: { command: "sleep 1; echo A" } },
      { type: "tool_use", id: "b", name: "Bash", input: { command: "echo B" } }] } }) + "\n");
    await ctx.onLog("stdout", JSON.stringify({ type: "user", message: {
      content: [{ type: "tool_result", tool_use_id: "b", content: "B" }] } }) + "\n");
    await ctx.onLog("stdout", JSON.stringify({ type: "user", message: {
      content: [{ type: "tool_result", tool_use_id: "a", content: "A" }] } }) + "\n");
    await ctx.onLog("stdout", resultLine);
    return { exitCode: 0, signal: null, timedOut: false, sessionId: "s", usage: { inputTokens: 3, outputTokens: 1 } };
  };
  const body = await streamThroughFakeAdapter(
    { model: "paperclip/claude_local", x_cli_events: "reasoning" },
    parallelExecute,
  );
  const text = sseChunks(body).map((c) => c.choices[0]?.delta?.reasoning_content ?? "").join("");
  assert.equal(text, [
    "🔧 #1 Bash(sleep 1; echo A)",
    "🔧 #2 Bash(echo B)",
    "  ✓", "  │ B", // directly under its own call, so no reference line
    "↳ #1 Bash", "  ✓", "  │ A",
  ].join("\n") + "\n");
});

test("tool activity stays hidden unless x_cli_events opts in", async () => {
  const body = await streamThroughFakeAdapter({ model: "paperclip/claude_local" }, toolExecute);
  assert.doesNotMatch(body, /reasoning_content|x_cli_events/);
  assert.match(body, /"content":"Yo"/);
});

test("x_cli_events:reasoning attaches the trace to a non-streaming message", async () => {
  const body = await streamThroughFakeAdapter(
    { model: "paperclip/claude_local", stream: false, x_cli_events: "reasoning" },
    toolExecute,
  );
  const message = JSON.parse(body).choices[0].message;
  assert.equal(message.content, "Yo");
  assert.equal(message.reasoning_content, "🔧 #1 Bash(ls)\n  ✓\n  │ a.txt\n");
  assert.equal(message.x_cli_events.length, 2);
});

test("an unknown x_cli_events value is a 400 before any CLI runs", async () => {
  let ran = false;
  const statuses: number[] = [];
  const orig = runnerFactory.create;
  runnerFactory.create = (model: string) => { ran = true; return orig(model); };
  try {
    const res = fakeRes();
    const status = res.status;
    res.status = ((code: number) => { statuses.push(code); return status(code); }) as typeof res.status;
    await handleChatCompletions({ body: { model: "paperclip/claude_local", x_cli_events: "inline",
      messages: [{ role: "user", content: "hi" }] } } as unknown as Request, res);
    assert.deepEqual(statuses, [400]);
    assert.match(res.body, /invalid_x_cli_events/);
    assert.equal(ran, false);
  } finally {
    runnerFactory.create = orig;
  }
});

test("parseServiceTier maps OpenAI tiers to Codex Fast mode", () => {
  assert.equal(parseServiceTier(undefined), undefined);
  assert.equal(parseServiceTier(null), undefined);
  assert.equal(parseServiceTier("  "), undefined);
  assert.equal(parseServiceTier("priority"), true);
  assert.equal(parseServiceTier(" Fast "), true);
  assert.equal(parseServiceTier("default"), false);
  assert.equal(parseServiceTier("auto"), undefined);
  assert.equal(parseServiceTier(" AUTO "), undefined);
  assert.equal(parseServiceTier("flex"), "invalid");
  assert.equal(parseServiceTier("scale"), "invalid");
  assert.equal(parseServiceTier("toString"), "invalid");
  assert.equal(parseServiceTier(true), "invalid");
});

test("service_tier reaches the runner factory as this request's Codex Fast mode", async () => {
  const orig = runnerFactory.create;
  const seen: unknown[] = [];
  runnerFactory.create = (model, options) => {
    seen.push(options?.codexFastMode);
    return new PaperclipRunner(async (ctx) => {
      await ctx.onLog("stdout", resultLine);
      return { exitCode: 0, signal: null, timedOut: false };
    }, { engine: "cli" });
  };
  try {
    for (const service_tier of ["priority", "default", "auto", undefined]) {
      const req = { body: { model: "paperclip/codex_local", service_tier,
        messages: [{ role: "user", content: "hi" }] } } as unknown as Request;
      await handleChatCompletions(req, fakeRes());
    }
    assert.deepEqual(seen, [true, false, undefined, undefined]);
  } finally {
    runnerFactory.create = orig;
  }
});

test("an unknown service_tier is a 400 and never starts a run", async () => {
  const orig = runnerFactory.create;
  let started = false;
  runnerFactory.create = (model, options) => { started = true; return orig(model, options); };
  try {
    const req = { body: { model: "paperclip/codex_local", service_tier: "flex",
      messages: [{ role: "user", content: "hi" }] } } as unknown as Request;
    const res = fakeRes();
    let statusCode = 0;
    res.status = (code: number) => { statusCode = code; return res; };
    await handleChatCompletions(req, res);
    assert.equal(statusCode, 400);
    assert.match(res.body, /invalid_service_tier/);
    assert.equal(started, false);
  } finally {
    runnerFactory.create = orig;
  }
});

test("non-codex models ignore service_tier, even tiers codex_local rejects", async () => {
  const orig = runnerFactory.create;
  const seen: unknown[] = [];
  runnerFactory.create = (model, options) => {
    seen.push(options?.codexFastMode);
    return new PaperclipRunner(async (ctx) => {
      await ctx.onLog("stdout", resultLine);
      return { exitCode: 0, signal: null, timedOut: false };
    }, { engine: "cli" });
  };
  try {
    for (const service_tier of ["flex", "priority"]) {
      const req = { body: { model: "paperclip/claude_local", service_tier,
        messages: [{ role: "user", content: "hi" }] } } as unknown as Request;
      const res = fakeRes();
      let statusCode = 200;
      res.status = (code: number) => { statusCode = code; return res; };
      await handleChatCompletions(req, res);
      assert.equal(statusCode, 200);
    }
    assert.deepEqual(seen, [undefined, undefined]);
  } finally {
    runnerFactory.create = orig;
  }
});
