import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import {
  acceptRuns,
  activeRunCount,
  killActiveRuns,
  terminateActiveRuns,
  trackRun,
  type TrackedRun,
} from "./run-registry.js";

// Termination is one-way until a restart; each test starts from a running server.
afterEach(acceptRuns);

/** A run that exits on any signal listed in `exitsOn`, and records what it got. */
function fakeRun(exitsOn: NodeJS.Signals[]): TrackedRun & { received: NodeJS.Signals[]; finish(): void } {
  let finish!: () => void;
  const settled = new Promise<void>((resolve) => { finish = resolve; });
  const received: NodeJS.Signals[] = [];
  return {
    received,
    finish,
    settled,
    signal(signal) {
      received.push(signal);
      if (exitsOn.includes(signal)) finish();
    },
  };
}

test("a run leaves the registry once it settles", async () => {
  const run = fakeRun([]);
  trackRun(run);
  assert.equal(activeRunCount(), 1);
  run.finish();
  await run.settled;
  await Promise.resolve();
  assert.equal(activeRunCount(), 0);
});

test("terminateActiveRuns is a no-op with nothing running", async () => {
  await terminateActiveRuns(10_000, 10_000);
});

test("a run that exits on SIGTERM is never SIGKILLed", async () => {
  const run = fakeRun(["SIGTERM"]);
  trackRun(run);
  await terminateActiveRuns(1_000, 1_000);
  assert.deepEqual(run.received, ["SIGTERM"]);
});

test("a run that ignores SIGTERM is escalated to SIGKILL after the grace period", async () => {
  const polite = fakeRun(["SIGTERM"]);
  const stubborn = fakeRun(["SIGKILL"]);
  trackRun(polite);
  trackRun(stubborn);
  await terminateActiveRuns(20, 1_000);
  assert.deepEqual(polite.received, ["SIGTERM"], "an exited run is not signalled again");
  assert.deepEqual(stubborn.received, ["SIGTERM", "SIGKILL"]);
  assert.equal(activeRunCount(), 0);
});

test("termination is bounded even if a run never settles", async () => {
  const stuck = fakeRun([]);
  trackRun(stuck);
  const started = Date.now();
  await terminateActiveRuns(20, 20);
  assert.ok(Date.now() - started < 1_000, "returns after grace + kill wait");
  assert.deepEqual(stuck.received, ["SIGTERM", "SIGKILL"]);
  stuck.finish();
  await stuck.settled;
});

test("killActiveRuns SIGKILLs every live run", async () => {
  const a = fakeRun(["SIGKILL"]);
  const b = fakeRun(["SIGKILL"]);
  trackRun(a);
  trackRun(b);
  killActiveRuns();
  assert.deepEqual([a.received, b.received], [["SIGKILL"], ["SIGKILL"]]);
  await Promise.all([a.settled, b.settled]);
});

test("a run registered during the grace period is SIGTERMed on arrival, then escalated", async () => {
  const early = fakeRun([]);
  trackRun(early);
  const termination = terminateActiveRuns(50, 1_000);
  const late = fakeRun(["SIGKILL"]);
  trackRun(late);
  assert.deepEqual(late.received, ["SIGTERM"], "signalled on arrival, not left running");
  early.finish();
  await termination;
  assert.deepEqual(late.received, ["SIGTERM", "SIGKILL"], "escalated with the rest");
});

test("a run registered after termination is SIGKILLed on arrival, until acceptRuns", async () => {
  await terminateActiveRuns(10, 10);
  const late = fakeRun(["SIGKILL"]);
  trackRun(late);
  assert.deepEqual(late.received, ["SIGKILL"]);
  await late.settled;

  acceptRuns();
  const fresh = fakeRun([]);
  trackRun(fresh);
  assert.deepEqual(fresh.received, [], "a restarted server runs normally");
  fresh.finish();
  await fresh.settled;
});
