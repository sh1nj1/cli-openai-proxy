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
/**
 * Set once termination begins. server.close() does not cancel a handler still
 * awaiting preflight, so a run can register after the sweep started; it gets
 * the sweep's current signal instead of outliving shutdown.
 */
let terminatingWith: NodeJS.Signals | null = null;

/** Registers a run until it settles. */
export function trackRun(run: TrackedRun): void {
  live.add(run);
  void run.settled.then(() => {
    live.delete(run);
  });
  if (terminatingWith) run.signal(terminatingWith);
}

/** Lets runs live again after an in-process restart (stopServer → startServer). */
export function acceptRuns(): void {
  terminatingWith = null;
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
 * by graceMs + killWaitMs no matter how a CLI reacts to SIGTERM. Runs that
 * register meanwhile or afterwards are signalled on arrival (see trackRun).
 */
export async function terminateActiveRuns(graceMs: number, killWaitMs: number): Promise<void> {
  terminatingWith = "SIGTERM";
  const runs = [...live];
  for (const run of runs) run.signal("SIGTERM");
  if (runs.length > 0) await settledWithin(runs, graceMs);
  // From here on nothing gets a grace period, including late arrivals.
  terminatingWith = "SIGKILL";
  const stubborn = [...live];
  if (stubborn.length === 0) return;
  for (const run of stubborn) run.signal("SIGKILL");
  await settledWithin(stubborn, killWaitMs);
}
