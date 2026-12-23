/**
 * Codex stderr lines that describe no failure of the run.
 *
 * Codex logs them at ERROR, yet the run goes on (or is already over). Left
 * alone they read as proxy errors in the log, and — because the adapter reports
 * the first stderr line of a nonzero exit as the run's error — they replace the
 * real cause in the response a caller sees.
 */
export type CodexStderrNoise = "teardown" | "code_mode_transport" | "approval_arguments";

const NOISE_RES: ReadonlyArray<readonly [CodexStderrNoise, RegExp]> = [
  // While a `codex exec` session shuts down, a late history write can find its
  // thread already unregistered. The turn is over by then: the line appears on
  // runs that exit 0 just as on ones that fail.
  [
    "teardown",
    /^\d{4}-\d{2}-\d{2}T\S+\s+ERROR\s+codex_core::session:\s+failed to record rollout items:\s+thread\s+\S+\s+not found$/,
  ],
  // The connection to Codex's code-mode host dropped mid-call (e.g. the host
  // reset the HTTP/2 stream), so that one tool call answered UNAVAILABLE. The
  // tool router hands the failure back to the model as the call's result and
  // the turn continues; whether the run fails is up to what follows.
  [
    "code_mode_transport",
    /^\d{4}-\d{2}-\d{2}T\S+\s+ERROR\s+codex_core::tools::router:\s+error=gRPC code-mode execution failed:\s+code:\s+'The service is currently unavailable',\s+message:\s+"code-mode host transport failed"/,
  ],
  // The model sent `justification` without `sandbox_permissions`. Codex refuses
  // that one call and tells the model how to correct it; the turn continues.
  // A refused escalation is worded differently and stays an error.
  [
    "approval_arguments",
    /^\d{4}-\d{2}-\d{2}T\S+\s+ERROR\s+codex_core::tools::router:\s+error=`justification` requires an explicit `sandbox_permissions`;/,
  ],
];

// The adapter's own benign prefixes: it falls back to one of these when stderr
// holds nothing else, so they are no better an explanation than the noise.
const ADAPTER_BENIGN_RES = [/^YOLO mode is enabled\b/i, /^\[paperclip\]/];

function nonEmptyLines(text: string): string[] {
  return text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

/** Which kind of noise the line is, or null when it may explain a failure. */
export function codexStderrNoise(line: string): CodexStderrNoise | null {
  const trimmed = line.trim();
  return NOISE_RES.find(([, re]) => re.test(trimmed))?.[0] ?? null;
}

// A partial line longer than this is logged as it stands: nothing that long is
// a noise line, and a stream that never breaks a line must not pile up.
const MAX_PARTIAL_LINE = 64 * 1024;

export interface FilteredStderr {
  /** What is worth logging. */
  text: string;
  /** The kind of each line left out, in order. */
  dropped: CodexStderrNoise[];
}

/**
 * Filters noise lines out of one run's stderr. Chunks arrive cut at
 * arbitrary bytes, so a line can straddle two of them; only whole lines are
 * judged, and the unfinished tail waits for the rest of its line.
 */
export class CodexStderrFilter {
  private partial = "";

  push(chunk: string): FilteredStderr {
    const lines = (this.partial + chunk).split(/[\r\n]/);
    // split always yields at least one element: the text after the last break.
    this.partial = lines.pop() as string;
    if (this.partial.length > MAX_PARTIAL_LINE) lines.push(this.takePartial());
    return filterLines(lines);
  }

  /** The tail no newline ever finished; call once the run has ended. */
  flush(): FilteredStderr {
    return filterLines([this.takePartial()]);
  }

  private takePartial(): string {
    const partial = this.partial;
    this.partial = "";
    return partial;
  }
}

function filterLines(rawLines: string[]): FilteredStderr {
  const kept: string[] = [];
  const dropped: CodexStderrNoise[] = [];
  for (const line of rawLines.map((raw) => raw.trim()).filter(Boolean)) {
    const noise = codexStderrNoise(line);
    if (noise) dropped.push(noise);
    else kept.push(line);
  }
  return { text: kept.join("\n"), dropped };
}

/**
 * The message a failed codex run should surface. Returns the adapter's message
 * unless that is noise; then the first stderr line that does explain
 * something, or undefined when stderr has none.
 */
export function codexFailureMessage(errorMessage: string | null | undefined, stderr: unknown): string | undefined {
  const message = errorMessage?.trim();
  if (!message) return undefined;
  if (!codexStderrNoise(message)) return message;
  if (typeof stderr !== "string") return undefined;
  return nonEmptyLines(stderr).find(
    (line) => !codexStderrNoise(line) && !ADAPTER_BENIGN_RES.some((re) => re.test(line)),
  );
}
