import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { installShutdownHandlers } from "./shutdown.js";
import { activeRunCount, trackRun } from "../adapter/run-registry.js";

function harness(stop: () => Promise<void>, deadlineMs = 10_000) {
  const target = new EventEmitter();
  const exits: number[] = [];
  const logs: string[] = [];
  let exited!: () => void;
  const exitedOnce = new Promise<void>((resolve) => { exited = resolve; });
  installShutdownHandlers({
    stop,
    deadlineMs,
    target: target as unknown as Pick<NodeJS.Process, "on">,
    log: (m) => logs.push(m),
    exit: (code) => { exits.push(code); exited(); },
  });
  return { target, exits, logs, exitedOnce };
}

/** A tracked run that only a SIGKILL ends, like a CLI that ignores SIGTERM. */
function stubbornRun() {
  let finish!: () => void;
  const settled = new Promise<void>((resolve) => { finish = resolve; });
  const received: NodeJS.Signals[] = [];
  trackRun({ settled, signal: (s) => { received.push(s); if (s === "SIGKILL") finish(); } });
  return { received, settled };
}

test("a clean stop exits 0 exactly once", async () => {
  let calls = 0;
  const h = harness(async () => { calls++; });
  h.target.emit("SIGTERM");
  await h.exitedOnce;
  assert.equal(calls, 1);
  assert.deepEqual(h.exits, [0]);
});

test("a clean stop still SIGKILLs a CLI that registered after stop()'s sweep", async () => {
  let run: ReturnType<typeof stubbornRun> | undefined;
  // Stands in for a request that cleared preflight only after stopServer's sweep.
  const h = harness(async () => { run = stubbornRun(); });
  h.target.emit("SIGTERM");
  await h.exitedOnce;
  await run!.settled;
  assert.deepEqual(h.exits, [0]);
  assert.deepEqual(run!.received, ["SIGKILL"]);
});

test("a failed stop exits 1 and kills any CLI left behind", async () => {
  const run = stubbornRun();
  const h = harness(async () => { throw new Error("close failed"); });
  h.target.emit("SIGTERM");
  await h.exitedOnce;
  await run.settled;
  assert.deepEqual(h.exits, [1]);
  assert.deepEqual(run.received, ["SIGKILL"]);
  assert.ok(h.logs.some((m) => m.includes("close failed")));
});

test("a stop that hangs past the deadline SIGKILLs live CLIs and exits 1", async () => {
  const run = stubbornRun();
  const h = harness(() => new Promise<void>(() => {}), 20);
  h.target.emit("SIGTERM");
  await h.exitedOnce;
  await run.settled;
  assert.deepEqual(h.exits, [1]);
  assert.deepEqual(run.received, ["SIGKILL"]);
  assert.equal(activeRunCount(), 0);
});

test("a second signal forces exit instead of starting another stop", async () => {
  let calls = 0;
  let release!: () => void;
  const h = harness(() => { calls++; return new Promise<void>((r) => { release = r; }); });
  h.target.emit("SIGINT");
  h.target.emit("SIGINT");
  await h.exitedOnce;
  assert.equal(calls, 1);
  assert.deepEqual(h.exits, [1]);
  release();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(h.exits, [1], "the late stop completion does not exit again");
});

test("a non-Error rejection is still logged and exits 1", async () => {
  const h = harness(() => Promise.reject("socket busy"));
  h.target.emit("SIGTERM");
  await h.exitedOnce;
  assert.deepEqual(h.exits, [1]);
  assert.ok(h.logs.some((m) => m.includes("socket busy")));
});

test("the default logger reports to stderr", async () => {
  const target = new EventEmitter();
  const realError = console.error;
  const lines: string[] = [];
  console.error = (m: string) => { lines.push(m); };
  let exited!: () => void;
  const done = new Promise<void>((resolve) => { exited = resolve; });
  try {
    installShutdownHandlers({
      stop: async () => {},
      target: target as unknown as Pick<NodeJS.Process, "on">,
      exit: () => exited(),
    });
    target.emit("SIGTERM");
    await done;
  } finally {
    console.error = realError;
  }
  assert.ok(lines.some((m) => m.includes("SIGTERM received")));
});
