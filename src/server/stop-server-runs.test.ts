/**
 * Regression: SIGTERM with a streaming completion in flight. close() alone waits
 * for the stream, the stream waits for its CLI, and nothing ends the CLI — so the
 * service manager's stop timeout fired and SIGKILLed the proxy. stopServer must
 * end the child itself, escalating past a CLI that ignores SIGTERM.
 *
 * Own file: it drives the real startServer/stopServer singleton.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { AddressInfo } from "node:net";
import { startServer, stopServer } from "./index.js";
import { runnerFactory } from "../adapter/paperclip-registry.js";
import { PaperclipRunner, type AdapterExecute } from "../adapter/paperclip-runner.js";
import { activeRunCount } from "../adapter/run-registry.js";

// Ignores SIGTERM and never exits on its own, like a CLI stuck in a long turn.
const STUBBORN_CHILD = "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000);";

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("stopServer ends an in-flight streaming run whose CLI ignores SIGTERM", { skip: process.platform === "win32" }, async () => {
  let childPid = 0;
  let spawned!: () => void;
  const ready = new Promise<void>((resolve) => { spawned = resolve; });
  const execute: AdapterExecute = async (ctx) => {
    const child = spawn(process.execPath, ["-e", STUBBORN_CHILD], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    childPid = child.pid!;
    await ctx.onSpawn?.({ pid: child.pid!, processGroupId: child.pid!, startedAt: new Date().toISOString() });
    child.stdout!.once("data", () => spawned());
    const signal = await new Promise<NodeJS.Signals | null>((resolve) => child.once("exit", (_code, sig) => resolve(sig)));
    return { exitCode: null, signal, timedOut: false };
  };
  const orig = runnerFactory.create;
  runnerFactory.create = () => new PaperclipRunner(execute, { engine: "cli", command: "claude" });

  try {
    const server = await startServer({ port: 0 });
    const { port } = server.address() as AddressInfo;
    const response = fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "opus", stream: true, messages: [{ role: "user", content: "hi" }] }),
    }).then((res) => res.text()).catch(() => "");
    await ready;
    assert.equal(activeRunCount(), 1);

    const started = Date.now();
    await stopServer({ runGraceMs: 100, runKillWaitMs: 5_000, drainMs: 2_000 });
    assert.ok(Date.now() - started < 5_000, "shutdown is bounded instead of waiting on the run");
    assert.equal(isAlive(childPid), false, "the SIGTERM-ignoring child was SIGKILLed");
    assert.equal(activeRunCount(), 0);
    // The runner closes a killed run without an "error" event, but this client is
    // still connected: a cut-off answer must not look like a complete one.
    assert.match(await response, /"type":"server_error"/);
  } finally {
    runnerFactory.create = orig;
    if (childPid && isAlive(childPid)) process.kill(childPid, "SIGKILL");
  }
});
