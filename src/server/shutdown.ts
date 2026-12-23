import { killActiveRuns } from "../adapter/run-registry.js";

export interface ShutdownHandlerOptions {
  /** The orderly shutdown; its completion exits 0, a rejection exits 1. */
  stop: () => Promise<void>;
  /**
   * Hard ceiling for stop(). Must stay below the service manager's stop timeout
   * (TimeoutStopSec=30 in the installed units) so the process exits on its own
   * terms instead of being SIGKILLed and the stop reported as a timeout.
   */
  deadlineMs?: number;
  log?: (message: string) => void;
  exit?: (code: number) => void;
  signals?: NodeJS.Signals[];
  target?: Pick<NodeJS.Process, "on">;
}

const DEFAULT_DEADLINE_MS = 20_000;

/**
 * Installs SIGTERM/SIGINT handlers that run stop() once. A second signal or the
 * deadline SIGKILLs every live CLI child before exiting, so none outlives the
 * process (detached process groups would otherwise keep the unit's cgroup
 * alive until systemd kills it).
 */
export function installShutdownHandlers(options: ShutdownHandlerOptions): void {
  const {
    stop,
    deadlineMs = DEFAULT_DEADLINE_MS,
    log = (message) => console.error(message),
    exit = (code) => process.exit(code),
    signals = ["SIGTERM", "SIGINT"],
    target = process,
  } = options;
  let stopping = false;
  let exited = false;

  const finish = (code: number) => {
    if (exited) return;
    exited = true;
    exit(code);
  };
  const force = (reason: string) => {
    log(`[Shutdown] ${reason}; killing remaining CLI processes`);
    killActiveRuns();
    finish(1);
  };

  const onSignal = (signal: NodeJS.Signals) => {
    if (stopping) {
      force(`${signal} received again`);
      return;
    }
    stopping = true;
    log(`[Shutdown] ${signal} received, shutting down`);
    const timer = setTimeout(() => force(`Not stopped within ${deadlineMs}ms`), deadlineMs);
    timer.unref();
    stop().then(
      () => {
        clearTimeout(timer);
        // A request admitted before close() can spawn its CLI after stop()'s
        // sweep; its detached group would outlive us.
        killActiveRuns();
        finish(0);
      },
      (error: unknown) => {
        clearTimeout(timer);
        log(`[Shutdown] Failed: ${error instanceof Error ? error.message : String(error)}`);
        killActiveRuns();
        finish(1);
      },
    );
  };

  for (const signal of signals) target.on(signal, () => onSignal(signal));
}
