/**
 * How full the model's context was on the run's LAST model call.
 *
 * A run's token totals cannot answer that: an agentic run calls the model once
 * per tool round, and every call re-sends the whole conversation, so the totals
 * count the same history several times over. Only the final call's own
 * input + output says how much context the conversation occupies now.
 *
 * Neither CLI puts that on its terminal result, so each engine is read where it
 * does report it:
 *  - claude: every main-chain API message in the stream-json stdout carries its
 *    own `usage`, and the result's `modelUsage` names the model's window.
 *  - codex: `codex exec --json` prints run totals only (`turn.completed`). The
 *    per-call figure and the window live in the session rollout file's
 *    `token_count` events — an internal format, so a miss must stay a miss
 *    (undefined) rather than fail or guess.
 */
import fs from "fs/promises";
import path from "path";
import type { ClaudeCliResult } from "../types/claude-cli.js";
import { sameModel } from "./run-usage.js";

export interface ContextUsage {
  /** The whole prompt of the last model call, cached tokens included. */
  inputTokens: number;
  /** What that call generated, reasoning included. */
  outputTokens: number;
  /** The model's context window, when the CLI reported one. */
  contextWindow?: number;
}

const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

interface ClaudeApiUsage {
  input_tokens?: unknown;
  output_tokens?: unknown;
  cache_read_input_tokens?: unknown;
  cache_creation_input_tokens?: unknown;
}

/**
 * Follows the main chain's API messages through a claude stream-json run.
 *
 * A message's usage arrives in pieces: `message_start` (and each `assistant`
 * snapshot) holds the prompt size but an output count taken mid-generation,
 * and `message_delta` closes it with the final output. Subagent messages carry
 * a `parent_tool_use_id` and are skipped — they fill their own context, not the
 * conversation's.
 */
export class ClaudeContextTracker {
  private input: number | undefined;
  private output: number | undefined;

  observe(message: unknown): void {
    const msg = message as {
      type?: string;
      parent_tool_use_id?: string | null;
      message?: { usage?: ClaudeApiUsage };
      event?: { type?: string; usage?: ClaudeApiUsage; message?: { usage?: ClaudeApiUsage } };
    };
    if (msg.parent_tool_use_id) return;
    if (msg.type === "assistant") {
      this.start(msg.message?.usage);
    } else if (msg.type === "stream_event" && msg.event?.type === "message_start") {
      this.start(msg.event.message?.usage);
    } else if (msg.type === "stream_event" && msg.event?.type === "message_delta") {
      this.finish(msg.event.usage);
    }
  }

  /** The last call's usage, with the window `modelUsage` reports for the main chain. */
  result(
    modelUsage?: ClaudeCliResult["modelUsage"],
    mainChainModel?: string | null,
  ): ContextUsage | undefined {
    if (this.input === undefined || this.output === undefined) return undefined;
    const entries = Object.entries(modelUsage ?? {});
    const entry = mainChainModel
      ? entries.find(([name]) => sameModel(name, mainChainModel))
      : entries.length === 1 ? entries[0] : undefined;
    const contextWindow = count(entry?.[1]?.contextWindow) || undefined;
    return { inputTokens: this.input, outputTokens: this.output, ...(contextWindow ? { contextWindow } : {}) };
  }

  private start(usage: ClaudeApiUsage | undefined): void {
    const input = promptTokens(usage);
    if (input === undefined) return;
    this.input = input;
    this.output = count(usage?.output_tokens) ?? 0;
  }

  private finish(usage: ClaudeApiUsage | undefined): void {
    if (this.input === undefined) return;
    this.input = promptTokens(usage) ?? this.input;
    this.output = count(usage?.output_tokens) ?? this.output;
  }
}

/** The API reports the three prompt buckets disjointly; the context holds all of them. */
function promptTokens(usage: ClaudeApiUsage | undefined): number | undefined {
  const input = count(usage?.input_tokens);
  if (input === undefined) return undefined;
  return input + (count(usage?.cache_read_input_tokens) ?? 0) + (count(usage?.cache_creation_input_tokens) ?? 0);
}

/** A rollout's tail always holds the last call's `token_count`; no need to load a long session whole. */
const ROLLOUT_TAIL_BYTES = 4 * 1024 * 1024;

/** Codex thread ids are UUIDs; anything else must not reach a file path. */
const THREAD_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * Read the last model call's usage from a codex session rollout.
 *
 * Codex files a session under `<home>/sessions/YYYY/MM/DD/rollout-<time>-<thread id>.jsonl`
 * by its local start date. `homes` are the CODEX_HOME candidates the run may
 * have used; `startedAt` bounds which day folders can hold the session.
 * Returns undefined whenever the file or the event is not there to read.
 */
export async function readCodexContextUsage(
  homes: Array<string | undefined>,
  threadId: string | null | undefined,
  startedAt: Date,
  now: Date = new Date(),
): Promise<ContextUsage | undefined> {
  if (!threadId || !THREAD_ID.test(threadId)) return undefined;
  try {
    for (const home of new Set(homes.filter((h): h is string => Boolean(h)))) {
      for (const day of new Set([dayFolder(startedAt), dayFolder(now)])) {
        const dir = path.join(home, "sessions", day);
        const names = await fs.readdir(dir).catch(() => [] as string[]);
        const name = names.find((n) => n.startsWith("rollout-") && n.endsWith(`-${threadId}.jsonl`));
        if (name) return parseRolloutTail(await readTail(path.join(dir, name)));
      }
    }
  } catch {
    // An unreadable rollout is the same as a missing one.
  }
  return undefined;
}

function dayFolder(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return path.join(String(date.getFullYear()), pad(date.getMonth() + 1), pad(date.getDate()));
}

async function readTail(file: string): Promise<string> {
  const handle = await fs.open(file, "r");
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, ROLLOUT_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    return buffer.toString("utf8");
  } finally {
    await handle.close();
  }
}

/** The newest `token_count` event that carries a last-call usage. */
export function parseRolloutTail(text: string): ContextUsage | undefined {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"token_count"')) continue;
    let event: { payload?: { type?: string; info?: { last_token_usage?: Record<string, unknown>; model_context_window?: unknown } | null } };
    try {
      event = JSON.parse(lines[i]);
    } catch {
      continue; // the tail's first line may be cut mid-record
    }
    if (event?.payload?.type !== "token_count") continue;
    const last = event.payload.info?.last_token_usage;
    // codex counts cached tokens inside input_tokens and reasoning inside output_tokens.
    const inputTokens = count(last?.input_tokens);
    const outputTokens = count(last?.output_tokens);
    if (inputTokens === undefined || outputTokens === undefined) continue;
    const contextWindow = count(event.payload.info?.model_context_window) || undefined;
    return { inputTokens, outputTokens, ...(contextWindow ? { contextWindow } : {}) };
  }
  return undefined;
}
