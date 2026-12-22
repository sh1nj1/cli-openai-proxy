/**
 * Live CLI runs, so shutdown can reach children that no client will ever
 * disconnect from. Without this a SIGTERM leaves each run waiting on a stream
 * nobody closes, server.close() never drains, and the service manager's stop
 * timeout ends in SIGKILL.
 */

export interface TrackedRun {
  /** Signals the run's process group (or pid). Must tolerate an exited child. */
  signal(signal: NodeJS.Signals): void;
  /** Resolves (never rejects) once the adapter has reaped the child. */
  readonly settled: Promise<void>;
}

const live = new Set<TrackedRun>();

/** Registers a run until it settles. */
export function trackRun(run: TrackedRun): void {
  live.add(run);
  void run.settled.then(() => {
    live.delete(run);
  });
}

export function activeRunCount(): number {
  return live.size;
}

/** Last resort for a shutdown that ran out of time: nothing is awaited. */
export function killActiveRuns(): void {
  for (const run of live) run.signal("SIGKILL");
}

function settledWithin(runs: TrackedRun[], ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  const all = Promise.all(runs.map((run) => run.settled)).then(() => true);
  return Promise.race([all, timeout]).finally(() => clearTimeout(timer));
}

/**
 * SIGTERM every live run, escalate to SIGKILL for any still alive after
 * graceMs, then wait at most killWaitMs for the kernel to reap them. Bounded
 * by graceMs + killWaitMs no matter how a CLI reacts to SIGTERM.
 */
export async function terminateActiveRuns(graceMs: number, killWaitMs: number): Promise<void> {
  const runs = [...live];
  if (runs.length === 0) return;
  for (const run of runs) run.signal("SIGTERM");
  if (await settledWithin(runs, graceMs)) return;
  const stubborn = runs.filter((run) => live.has(run));
  for (const run of stubborn) run.signal("SIGKILL");
  await settledWithin(stubborn, killWaitMs);
}
