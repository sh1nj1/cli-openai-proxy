/**
 * Codex stderr lines that describe no failure of the run.
 *
 * While a `codex exec` session shuts down, a late history write can find its
 * thread already unregistered and log an ERROR. The turn is over by then: the
 * line appears on runs that exit 0 just as on ones that fail. Left alone it
 * reads as a proxy error in the log, and — because the adapter reports the
 * first stderr line of a nonzero exit as the run's error — it replaces the
 * real cause in the response a caller sees.
 */
const TEARDOWN_NOISE_RE =
  /^\d{4}-\d{2}-\d{2}T\S+\s+ERROR\s+codex_core::session:\s+failed to record rollout items:\s+thread\s+\S+\s+not found$/;

// The adapter's own benign prefixes: it falls back to one of these when stderr
// holds nothing else, so they are no better an explanation than the noise.
const ADAPTER_BENIGN_RES = [/^YOLO mode is enabled\b/i, /^\[paperclip\]/];

function nonEmptyLines(text: string): string[] {
  return text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

export function isCodexTeardownNoise(line: string): boolean {
  return TEARDOWN_NOISE_RE.test(line.trim());
}

// A partial line longer than this is logged as it stands: nothing that long is
// a teardown notice, and a stream that never breaks a line must not pile up.
const MAX_PARTIAL_LINE = 64 * 1024;

export interface FilteredStderr {
  /** What is worth logging. */
  text: string;
  /** How many teardown notices were left out. */
  dropped: number;
}

/**
 * Filters teardown notices out of one run's stderr. Chunks arrive cut at
 * arbitrary bytes, so a notice can straddle two of them; only whole lines are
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
  const lines = rawLines.map((line) => line.trim()).filter(Boolean);
  const kept = lines.filter((line) => !isCodexTeardownNoise(line));
  return { text: kept.join("\n"), dropped: lines.length - kept.length };
}

/**
 * The message a failed codex run should surface. Returns the adapter's message
 * unless that is teardown noise; then the first stderr line that does explain
 * something, or undefined when stderr has none.
 */
export function codexFailureMessage(errorMessage: string | null | undefined, stderr: unknown): string | undefined {
  const message = errorMessage?.trim();
  if (!message) return undefined;
  if (!isCodexTeardownNoise(message)) return message;
  if (typeof stderr !== "string") return undefined;
  return nonEmptyLines(stderr).find(
    (line) => !isCodexTeardownNoise(line) && !ADAPTER_BENIGN_RES.some((re) => re.test(line)),
  );
}
