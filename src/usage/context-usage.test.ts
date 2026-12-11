import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ClaudeContextTracker, parseRolloutTail, readCodexContextUsage } from "./context-usage.js";

const THREAD = "01a263f7-ccb4-71e2-a216-b3f22eef42c8";

const tokenCount = (input: number, output: number, window?: unknown) => JSON.stringify({
  type: "event_msg",
  payload: {
    type: "token_count",
    info: {
      total_token_usage: { input_tokens: input * 5, output_tokens: output * 5 },
      last_token_usage: { input_tokens: input, cached_input_tokens: 10, output_tokens: output },
      model_context_window: window,
    },
  },
});

const usage = (input: number, output: number, read = 0, write = 0) => ({
  input_tokens: input, output_tokens: output,
  cache_read_input_tokens: read, cache_creation_input_tokens: write,
});
const start = (u: object, parent: string | null = null) =>
  ({ type: "stream_event", parent_tool_use_id: parent, event: { type: "message_start", message: { usage: u } } });
const delta = (u: object | undefined, parent: string | null = null) =>
  ({ type: "stream_event", parent_tool_use_id: parent, event: { type: "message_delta", usage: u } });
const assistant = (u: object, parent: string | null = null) =>
  ({ type: "assistant", parent_tool_use_id: parent, message: { usage: u } });

describe("ClaudeContextTracker", () => {
  it("reports the last main-chain call, not the sum of the run's calls", () => {
    const tracker = new ClaudeContextTracker();
    tracker.observe(start(usage(2, 16, 12_059, 19_600)));
    tracker.observe(assistant(usage(2, 16, 12_059, 19_600)));
    tracker.observe(delta(usage(2, 74, 12_059, 19_600)));
    tracker.observe(start(usage(2, 4, 31_659, 1_333)));
    tracker.observe(delta({ output_tokens: 40 }));

    assert.deepEqual(
      tracker.result({ "claude-opus-5[1m]": { inputTokens: 4, outputTokens: 114, costUSD: 0, contextWindow: 1_000_000 } }, "claude-opus-5"),
      { inputTokens: 32_994, outputTokens: 40, contextWindow: 1_000_000 },
    );
  });

  it("ignores subagent messages, which fill a different context", () => {
    const tracker = new ClaudeContextTracker();
    tracker.observe(start(usage(100, 5)));
    tracker.observe(delta(usage(100, 9)));
    tracker.observe(start(usage(90_000, 1), "toolu_1"));
    tracker.observe(assistant(usage(90_000, 1), "toolu_1"));
    tracker.observe(delta(usage(90_000, 700), "toolu_1"));

    assert.deepEqual(tracker.result(), { inputTokens: 100, outputTokens: 9 });
  });

  it("falls back to assistant snapshots when no partial events stream", () => {
    const tracker = new ClaudeContextTracker();
    tracker.observe(assistant(usage(50, 7, 1_000)));
    assert.deepEqual(tracker.result(), { inputTokens: 1_050, outputTokens: 7 });
  });

  it("keeps the opening figures when the closing event carries none", () => {
    const tracker = new ClaudeContextTracker();
    tracker.observe(start({ input_tokens: 50 }));
    tracker.observe(delta(undefined));
    assert.deepEqual(tracker.result(), { inputTokens: 50, outputTokens: 0 });
  });

  it("reports nothing without a usable main-chain usage", () => {
    const tracker = new ClaudeContextTracker();
    tracker.observe(delta(usage(1, 1)));
    tracker.observe(start({ output_tokens: 3 }));
    tracker.observe({ type: "system", subtype: "init" });
    tracker.observe({ type: "stream_event", event: { type: "content_block_delta" } });
    assert.equal(tracker.result(), undefined);
  });

  it("takes the window from the only model when the main chain is unnamed, and none when ambiguous", () => {
    const tracker = new ClaudeContextTracker();
    tracker.observe(assistant(usage(1, 1)));
    const entry = { inputTokens: 1, outputTokens: 1, costUSD: 0, contextWindow: 200_000 };
    assert.equal(tracker.result({ a: entry })?.contextWindow, 200_000);
    assert.equal(tracker.result({ a: entry, b: entry })?.contextWindow, undefined);
    assert.equal(tracker.result({ a: entry }, "other")?.contextWindow, undefined);
    assert.equal(tracker.result({ a: { ...entry, contextWindow: 0 } })?.contextWindow, undefined);
  });
});

describe("parseRolloutTail", () => {
  it("reads the newest token_count's last call and window", () => {
    const text = [tokenCount(100, 5, 475_000), '{"type":"response_item"}', tokenCount(35_023, 125, 475_000), '{"type":"x"}', ""].join("\n");
    assert.deepEqual(parseRolloutTail(text), { inputTokens: 35_023, outputTokens: 125, contextWindow: 475_000 });
  });

  it("omits a window the event does not report", () => {
    assert.deepEqual(parseRolloutTail(tokenCount(7, 3)), { inputTokens: 7, outputTokens: 3 });
  });

  it("skips cut, foreign, and usage-less records", () => {
    const noInfo = JSON.stringify({ payload: { type: "token_count", info: null } });
    const mention = JSON.stringify({ payload: { type: "agent_message", message: '"token_count"' } });
    const text = [tokenCount(9, 1).slice(20), tokenCount(8, 2), noInfo, mention].join("\n");
    assert.deepEqual(parseRolloutTail(text), { inputTokens: 8, outputTokens: 2 });
    assert.equal(parseRolloutTail([noInfo, mention, "null \"token_count\""].join("\n")), undefined);
    assert.equal(parseRolloutTail(""), undefined);
  });
});

describe("readCodexContextUsage", () => {
  const at = new Date(2026, 11, 11, 23, 59);
  const nextDay = new Date(2026, 11, 12, 0, 1);

  async function withHome(run: (home: string) => Promise<void>) {
    const home = await mkdtemp(path.join(tmpdir(), "codex-home-"));
    try { await run(home); } finally { await rm(home, { recursive: true, force: true }); }
  }
  async function rollout(home: string, day: string, body: string, thread = THREAD) {
    const dir = path.join(home, "sessions", "2026", "12", day);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, `rollout-2026-12-${day}T16-18-33-${thread}.jsonl`), body);
  }

  it("finds the thread's rollout under the run's start day", async () => {
    await withHome(async (home) => {
      await rollout(home, "11", tokenCount(35_023, 125, 475_000) + "\n");
      await rollout(home, "11", tokenCount(1, 1) + "\n", "11111111-1111-1111-1111-111111111111");
      assert.deepEqual(
        await readCodexContextUsage([undefined, path.join(home, "absent"), home, home], THREAD, at, nextDay),
        { inputTokens: 35_023, outputTokens: 125, contextWindow: 475_000 },
      );
    });
  });

  it("also looks under the day the run ended", async () => {
    await withHome(async (home) => {
      await rollout(home, "12", tokenCount(5, 6) + "\n");
      assert.deepEqual(await readCodexContextUsage([home], THREAD, at, nextDay), { inputTokens: 5, outputTokens: 6 });
    });
  });

  it("reads only the tail of a long rollout", async () => {
    await withHome(async (home) => {
      const filler = `${JSON.stringify({ type: "response_item", text: "x".repeat(1024) })}\n`.repeat(4200);
      await rollout(home, "11", tokenCount(1, 1) + "\n" + filler + tokenCount(42, 8) + "\n");
      assert.deepEqual(await readCodexContextUsage([home], THREAD, at, at), { inputTokens: 42, outputTokens: 8 });
    });
  });

  it("reports nothing when the session cannot be read", async () => {
    await withHome(async (home) => {
      await rollout(home, "11", "not a rollout\n");
      assert.equal(await readCodexContextUsage([home], THREAD, at, at), undefined);
      assert.equal(await readCodexContextUsage([home], "22222222-2222-2222-2222-222222222222", at, at), undefined);
      assert.equal(await readCodexContextUsage([home], "../../etc/passwd", at, at), undefined);
      assert.equal(await readCodexContextUsage([home], null, at, at), undefined);
      assert.equal(await readCodexContextUsage([home], THREAD, at), undefined);
      // A directory where the rollout should be is unreadable, not fatal.
      const dir = path.join(home, "sessions", "2026", "12", "10");
      await mkdir(path.join(dir, `rollout-x-${THREAD}.jsonl`), { recursive: true });
      assert.equal(await readCodexContextUsage([home], THREAD, new Date(2026, 11, 10), new Date(2026, 11, 10)), undefined);
    });
  });
});
