import { afterEach, beforeEach, describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";

import { engineRegistry } from "../auth/registry.js";
import {
  COMMAND_TIMEOUT_MS,
  ENGINE_CLI_COMMANDS,
  REFRESH_INTERVAL_MS,
  TOOL_COMMANDS,
  activeCompletionCount,
  clampCpuCount,
  collectRuntimeSnapshot,
  engineCli,
  engineVersion,
  macosMajorFromDarwin,
  memoryBucket,
  osArch,
  osFamily,
  parseDottedVersion,
  parseRuntimeLabels,
  refreshRuntimeManifest,
  resetRuntimeManifest,
  runProbe,
  runtimeManifest,
  runtimeManifestDeps,
  sanitizeVersion,
  setRuntimeSlotsMax,
  startRuntimeManifest,
  stopRuntimeManifest,
  trackInFlightCompletion,
  type ExecFileLike,
} from "./runtime-manifest.js";

const savedDeps = { ...runtimeManifestDeps };
const savedIds = engineRegistry.ids;
const GIB = 1024 ** 3;

type Outcome = string | { stderr: string } | "ENOENT" | "TIMEOUT" | "FAIL";

interface ExecCall {
  file: string;
  args: readonly string[];
  options: Record<string, unknown>;
}

/** Fake execFile keyed by `file args...`; unlisted commands are missing (ENOENT). */
function fakeExec(table: Record<string, Outcome>): { calls: ExecCall[] } {
  const calls: ExecCall[] = [];
  runtimeManifestDeps.execFile = ((file, args, options, callback) => {
    calls.push({ file, args, options: options as unknown as Record<string, unknown> });
    const key = [file, ...args].join(" ");
    const outcome: Outcome = Object.hasOwn(table, key) ? table[key]! : "ENOENT";
    queueMicrotask(() => {
      if (outcome === "ENOENT") {
        callback(Object.assign(new Error(`spawn ${file} ENOENT`), { code: "ENOENT" }), "", "");
      } else if (outcome === "TIMEOUT") {
        callback(Object.assign(new Error("killed"), { killed: true, signal: "SIGKILL" }), "", "");
      } else if (outcome === "FAIL") {
        callback(Object.assign(new Error("exit 1"), { code: 1 }), "", "error: /Users/someone/secret");
      } else if (typeof outcome === "string") {
        callback(null, outcome, "");
      } else {
        callback(null, "", outcome.stderr);
      }
    });
    return undefined;
  }) as ExecFileLike;
  return { calls };
}

function fakeHost(overrides: Partial<typeof runtimeManifestDeps> = {}): void {
  Object.assign(runtimeManifestDeps, {
    platform: () => "darwin",
    arch: () => "arm64",
    release: () => "24.1.0",
    cpuCount: () => 10,
    totalMemBytes: () => 32 * GIB,
    env: () => ({ RUNTIME_LABELS: "ios-build, GPU" }),
    now: () => new Date("2026-12-09T03:00:00.000Z"),
    ...overrides,
  });
}

const FULL_HOST: Record<string, Outcome> = {
  "sw_vers -productVersion": "15.2\n",
  "claude --version": "2.1.3 (Claude Code)\n",
  "codex --version": "codex-cli 0.61.0\n",
  "xcodebuild -version": "Xcode 16.2\nBuild version 16C5032a\n",
  "xcode-select -p": "/Applications/Xcode.app/Contents/Developer\n",
  "git --version": "git version 2.47.1 (Apple Git-154)\n",
  "node --version": "v22.11.0\n",
  "python3 --version": "Python 3.12.7\n",
  "ruby --version": "ruby 3.4.1 (2024-12-25 revision 48d4efcb85) +PRISM [arm64-darwin24]\n",
  "docker --version": "Docker version 27.3.1, build ce12230\n",
  "swift --version": "swift-driver version: 1.115 Apple Swift version 6.0.3 (swiftlang-6.0.3.1.10 clang-1600.0.30.1)\n",
  "java -version": { stderr: 'openjdk version "21.0.1" 2023-10-17\nOpenJDK Runtime Environment\n' },
  "go version": "go version go1.23.4 darwin/arm64\n",
  "rustc --version": "rustc 1.83.0 (90b35a623 2024-11-26)\n",
};

beforeEach(() => {
  resetRuntimeManifest();
  engineRegistry.ids = () => ["claude", "codex", "codex_custom"];
  fakeHost();
});

afterEach(() => {
  resetRuntimeManifest();
  Object.assign(runtimeManifestDeps, savedDeps);
  engineRegistry.ids = savedIds;
  mock.timers.reset();
});

describe("collectRuntimeSnapshot", () => {
  test("reports the contract shape from a fully equipped host", async () => {
    fakeExec(FULL_HOST);
    const snapshot = await collectRuntimeSnapshot();
    assert.deepEqual(snapshot, {
      schema: 1,
      collectedAt: "2026-12-09T03:00:00.000Z",
      os: { family: "macos", version: "15", arch: "arm64" },
      cpuCount: 10,
      memoryGb: "32-64",
      engines: { claude: "2.1.3", codex: "0.61.0", codex_custom: "0.61.0" },
      tools: {
        xcode: "16.2", git: "2.47.1", node: "22.11.0", python: "3.12.7", ruby: "3.4.1",
        docker: "27.3.1", swift: "6.0.3", java: "21.0.1", go: "1.23.4", rust: "1.83.0",
      },
      labels: ["ios-build", "gpu"],
    });
  });

  test("never leaks a path, hostname or username, even from probe output", async () => {
    fakeExec(FULL_HOST);
    const json = JSON.stringify(await collectRuntimeSnapshot());
    assert.equal(json.includes("/"), false, "xcode-select's path must not be reported");
    assert.equal(json.includes(os.hostname()), false);
    assert.equal(json.includes(os.userInfo().username), false);
  });

  test("runs every probe through execFile without a shell, killed after 2 seconds", async () => {
    const { calls } = fakeExec(FULL_HOST);
    await collectRuntimeSnapshot();
    assert.ok(calls.length > 0);
    const allowed = new Set([
      "sw_vers",
      "/usr/sbin/system_profiler",
      ...Object.values(ENGINE_CLI_COMMANDS).map(c => c.file),
      ...Object.values(TOOL_COMMANDS).flat().map(c => c.file),
    ]);
    for (const call of calls) {
      assert.ok(allowed.has(call.file), `${call.file} is in the command table`);
      assert.equal(call.options.timeout, COMMAND_TIMEOUT_MS);
      assert.equal(COMMAND_TIMEOUT_MS, 2_000);
      assert.equal(call.options.killSignal, "SIGKILL");
      assert.equal("shell" in call.options, false);
    }
    // codex and codex_custom share a binary, so it is probed once.
    assert.equal(calls.filter(c => c.file === "codex").length, 1);
  });

  test("a timed-out or failing probe omits the tool and nulls the engine", async () => {
    fakeExec({ ...FULL_HOST, "claude --version": "TIMEOUT", "git --version": "TIMEOUT", "ruby --version": "FAIL" });
    const snapshot = await collectRuntimeSnapshot();
    assert.equal(snapshot.engines.claude, null);
    assert.equal(snapshot.engines.codex, "0.61.0");
    assert.equal("git" in snapshot.tools, false);
    assert.equal("ruby" in snapshot.tools, false);
    assert.equal(snapshot.tools.node, "22.11.0");
  });

  test("WSL retains Linux execution semantics even without shell variables", async () => {
    fakeExec({});
    for (const release of ["4.4.0-19041-Microsoft", "6.6.87.2-microsoft-standard-WSL2"]) {
      fakeHost({ platform: () => "linux", release: () => release, arch: () => "x64", env: () => ({}) });
      assert.deepEqual((await collectRuntimeSnapshot()).os, {
        family: "linux", version: release[0], arch: "x64", subsystem: "wsl",
      });
    }
  });

  test("custom WSL kernels can use shell markers on Linux only", async () => {
    fakeExec({});
    for (const env of [{ WSL_DISTRO_NAME: "Ubuntu" }, { WSL_INTEROP: "/run/WSL/123_interop" }]) {
      fakeHost({ platform: () => "linux", release: () => "6.1-custom", env: () => env });
      assert.equal((await collectRuntimeSnapshot()).os.subsystem, "wsl");
      fakeHost({ platform: () => "win32", env: () => env });
      assert.equal((await collectRuntimeSnapshot()).os.subsystem, undefined);
    }
  });

  test("a bare host reports engines as null and no tools", async () => {
    fakeExec({});
    fakeHost({ platform: () => "linux", release: () => "6.8.0-45-generic", arch: () => "x64", env: () => ({}) });
    const snapshot = await collectRuntimeSnapshot();
    assert.deepEqual(snapshot.engines, { claude: null, codex: null, codex_custom: null });
    assert.deepEqual(snapshot.tools, {});
    assert.deepEqual(snapshot.labels, []);
    assert.deepEqual(snapshot.os, { family: "linux", version: "6", arch: "x64" });
  });

  test("xcode needs both xcodebuild and xcode-select", async () => {
    fakeExec({ ...FULL_HOST, "xcode-select -p": "FAIL" });
    assert.equal("xcode" in (await collectRuntimeSnapshot()).tools, false);
    fakeExec({ ...FULL_HOST, "xcodebuild -version": "FAIL" });
    assert.equal("xcode" in (await collectRuntimeSnapshot()).tools, false);
    fakeExec(FULL_HOST);
    assert.equal((await collectRuntimeSnapshot()).tools.xcode, "16.2");
  });

  test("output that is not a valid version is dropped", async () => {
    fakeExec({
      ...FULL_HOST,
      "claude --version": "Claude Code (no version here)",
      "node --version": "v" + "9".repeat(40) + ".1",
      "xcodebuild -version": "xcodebuild: error: tool requires Xcode",
    });
    const snapshot = await collectRuntimeSnapshot();
    assert.equal(snapshot.engines.claude, null);
    assert.equal("node" in snapshot.tools, false, "longer than 32 chars");
    assert.equal("xcode" in snapshot.tools, false);
  });

  test("workers skip toolchain probes", async () => {
    const { calls } = fakeExec(FULL_HOST);
    const snapshot = await collectRuntimeSnapshot({ tools: false });
    assert.deepEqual(snapshot.tools, {});
    assert.equal(snapshot.engines.claude, "2.1.3");
    assert.equal(calls.some(c => c.file === "git"), false);
  });

  test("engines follow the registry, dropping malformed names and capping at 16", async () => {
    fakeExec(FULL_HOST);
    engineRegistry.ids = () => [
      "claude", "Bad Name", "gemini", ...Array.from({ length: 20 }, (_, i) => `e${i}`),
    ];
    const snapshot = await collectRuntimeSnapshot();
    const names = Object.keys(snapshot.engines);
    assert.equal(names.length, 16);
    assert.equal(snapshot.engines.claude, "2.1.3");
    assert.equal(snapshot.engines.gemini, null, "a registered engine with no known CLI is null");
    assert.equal(names.includes("Bad Name"), false);
  });

  test("macOS falls back to the Darwin major when sw_vers fails", async () => {
    fakeExec({ ...FULL_HOST, "sw_vers -productVersion": "FAIL" });
    fakeHost({ release: () => "25.0.0" });
    assert.equal((await collectRuntimeSnapshot()).os.version, "26");
  });

  test("an unknown OS version is omitted rather than guessed", async () => {
    fakeExec({});
    fakeHost({ platform: () => "darwin", release: () => "19.6.0" });
    assert.equal("version" in (await collectRuntimeSnapshot()).os, false);
  });
});

describe("pure helpers", () => {
  test("version parsers", () => {
    assert.equal(parseDottedVersion("codex-cli 0.62.0-alpha.3"), "0.62.0-alpha.3");
    assert.equal(parseDottedVersion("no digits"), null);
    assert.equal(TOOL_COMMANDS.java[0]!.parse!('openjdk version "21" 2023-09-19'), "21");
    assert.equal(TOOL_COMMANDS.swift[0]!.parse!("Swift version 5.10 (swift-5.10-RELEASE)"), "5.10");
    assert.equal(sanitizeVersion(" 1.2.3 "), "1.2.3");
    assert.equal(sanitizeVersion("1.2 beta"), null);
    assert.equal(sanitizeVersion(null), null);
  });

  test("RUNTIME_LABELS is trimmed, lowercased, filtered, deduped and capped", () => {
    assert.deepEqual(parseRuntimeLabels(undefined), []);
    assert.deepEqual(parseRuntimeLabels(""), []);
    assert.deepEqual(
      parseRuntimeLabels(" iOS-Build ,gpu,,GPU, has space,under_score,é,ok-1," + "x".repeat(33)),
      ["ios-build", "gpu", "ok-1"],
    );
    const many = Array.from({ length: 20 }, (_, i) => `l${i}`).join(",");
    assert.deepEqual(parseRuntimeLabels(many), Array.from({ length: 16 }, (_, i) => `l${i}`));
  });

  test("memory is bucketed, lower bound inclusive, tolerant of reserved RAM", () => {
    assert.equal(memoryBucket(4 * GIB), "<8");
    assert.equal(memoryBucket(7 * GIB), "<8");
    assert.equal(memoryBucket(8 * GIB), "8-16");
    assert.equal(memoryBucket(7.6 * GIB), "8-16", "an 8 GB box reporting slightly less");
    assert.equal(memoryBucket(15.5 * GIB), "16-32", "a 16 GB Linux box");
    assert.equal(memoryBucket(12 * GIB), "8-16");
    assert.equal(memoryBucket(16 * GIB), "16-32");
    assert.equal(memoryBucket(32 * GIB), "32-64");
    assert.equal(memoryBucket(48 * GIB), "32-64");
    assert.equal(memoryBucket(64 * GIB), "64-128");
    assert.equal(memoryBucket(128 * GIB), "128+");
    assert.equal(memoryBucket(512 * GIB), "128+");
  });

  test("os family, arch and cpu count normalize to the contract enums", () => {
    assert.equal(osFamily("darwin"), "macos");
    assert.equal(osFamily("linux"), "linux");
    assert.equal(osFamily("win32"), "windows");
    assert.equal(osFamily("freebsd"), "other");
    assert.equal(osArch("arm64"), "arm64");
    assert.equal(osArch("x64"), "x64");
    assert.equal(osArch("ia32"), "other");
    assert.equal(clampCpuCount(0), 1);
    assert.equal(clampCpuCount(4096), 1024);
    assert.equal(clampCpuCount(Number.NaN), 1);
    assert.equal(clampCpuCount(8.7), 8);
    assert.equal(macosMajorFromDarwin("24.1.0"), "15");
    assert.equal(macosMajorFromDarwin("20.0.0"), "11");
    assert.equal(macosMajorFromDarwin("nonsense"), undefined);
  });

  test("windows reports the NT major", async () => {
    fakeExec({});
    fakeHost({ platform: () => "win32", release: () => "10.0.22631", arch: () => "x64" });
    assert.deepEqual((await collectRuntimeSnapshot()).os, { family: "windows", version: "10", arch: "x64" });
  });

  test("engines map to the CLI the run registry spawns", () => {
    assert.equal(engineCli("claude"), "claude");
    assert.equal(engineCli("codex"), "codex");
    assert.equal(engineCli("codex_custom"), "codex");
    assert.equal(engineCli("gemini"), null);
  });

  test("default host facts come from the running process", () => {
    Object.assign(runtimeManifestDeps, savedDeps);
    assert.equal(runtimeManifestDeps.platform(), process.platform);
    assert.equal(runtimeManifestDeps.arch(), process.arch);
    assert.equal(typeof runtimeManifestDeps.release(), "string");
    assert.ok(runtimeManifestDeps.cpuCount() >= 1);
    assert.ok(runtimeManifestDeps.totalMemBytes() > 0);
    assert.equal(runtimeManifestDeps.env(), process.env);
    assert.ok(runtimeManifestDeps.now() instanceof Date);
  });
});

describe("runProbe", () => {
  test("a real execFile honours the table contract (missing binary resolves null)", async () => {
    Object.assign(runtimeManifestDeps, savedDeps);
    assert.equal(await runProbe("cli-openai-proxy-no-such-binary-xyz", ["--version"]), null);
  });

  test("a synchronous execFile throw resolves null", async () => {
    runtimeManifestDeps.execFile = () => { throw new TypeError("bad args"); };
    assert.equal(await runProbe("git", ["--version"]), null);
  });

  test("a probe whose callback never fires is abandoned after the hard deadline", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    runtimeManifestDeps.execFile = () => undefined;
    const pending = runProbe("git", ["--version"]);
    mock.timers.tick(COMMAND_TIMEOUT_MS + 1_000);
    assert.equal(await pending, null);
  });

  test("stdout and stderr are both searched", async () => {
    fakeExec({ "java -version": { stderr: "x" } });
    assert.equal(await runProbe("java", ["-version"]), "\nx");
  });
});

describe("cache, refresh timer and slots", () => {
  test("nothing is served before the first collection lands", () => {
    assert.equal(runtimeManifest(), null);
    assert.equal(engineVersion("claude"), undefined);
  });

  test("refresh publishes a snapshot with live slots and engine versions", async () => {
    fakeExec(FULL_HOST);
    await refreshRuntimeManifest();
    const runtime = runtimeManifest();
    assert.ok(runtime);
    assert.deepEqual(runtime.slots, { active: 0, max: null });
    assert.equal(engineVersion("claude"), "2.1.3");
    assert.equal(engineVersion("gemini"), undefined);

    setRuntimeSlotsMax(4);
    assert.deepEqual(runtimeManifest()!.slots, { active: 0, max: 4 });
    setRuntimeSlotsMax(-1);
    assert.equal(runtimeManifest()!.slots.max, null);
    setRuntimeSlotsMax(null);
    assert.equal(runtimeManifest()!.slots.max, null);
  });

  test("refresh is single-flight", async () => {
    const { calls } = fakeExec(FULL_HOST);
    const a = refreshRuntimeManifest();
    const b = refreshRuntimeManifest();
    assert.equal(a, b);
    await a;
    assert.equal(calls.filter(c => c.file === "git").length, 1);
  });

  test("a collection that throws keeps the previous snapshot", async () => {
    fakeExec(FULL_HOST);
    await refreshRuntimeManifest();
    const before = runtimeManifest();
    engineRegistry.ids = () => { throw new Error("registry exploded"); };
    const error = mock.method(console, "error", () => {});
    try {
      await refreshRuntimeManifest();
    } finally {
      error.mock.restore();
    }
    assert.equal(error.mock.callCount(), 1);
    assert.deepEqual(runtimeManifest(), before);
  });

  test("a collection that started before reset does not publish", async () => {
    fakeExec(FULL_HOST);
    const pending = refreshRuntimeManifest();
    resetRuntimeManifest();
    await pending;
    assert.equal(runtimeManifest(), null);
  });

  test("start collects now and every 10 minutes on an unref'd timer; stop clears it", async () => {
    mock.timers.enable({ apis: ["setInterval"] });
    const { calls } = fakeExec(FULL_HOST);
    startRuntimeManifest({ tools: false });
    startRuntimeManifest(); // idempotent
    await refreshRuntimeManifest();
    const firstRound = calls.length;
    assert.ok(firstRound > 0);
    assert.equal(calls.some(c => c.file === "git"), false, "the options of the first start stick");

    mock.timers.tick(REFRESH_INTERVAL_MS);
    await refreshRuntimeManifest();
    assert.equal(calls.length, firstRound * 2);

    stopRuntimeManifest();
    mock.timers.tick(REFRESH_INTERVAL_MS);
    await Promise.resolve();
    assert.equal(calls.length, firstRound * 2);
    stopRuntimeManifest(); // idempotent
  });

  test("the real refresh timer is unref'd", () => {
    fakeExec({});
    const spy = mock.method(globalThis, "setInterval");
    try {
      startRuntimeManifest();
      const timer = spy.mock.calls[0]!.result as NodeJS.Timeout;
      assert.equal(timer.hasRef(), false);
      assert.equal(spy.mock.calls[0]!.arguments[1], REFRESH_INTERVAL_MS);
    } finally {
      stopRuntimeManifest();
      spy.mock.restore();
    }
  });

  test("in-flight completions are counted until their response closes, once", () => {
    const listeners: Array<() => void> = [];
    const res = { once: (_event: "close", cb: () => void) => { listeners.push(cb); return res; } };
    let nextCalls = 0;
    trackInFlightCompletion({}, res, () => { nextCalls += 1; });
    trackInFlightCompletion({}, res, () => { nextCalls += 1; });
    assert.equal(nextCalls, 2);
    assert.equal(activeCompletionCount(), 2);
    listeners[0]!();
    listeners[0]!();
    assert.equal(activeCompletionCount(), 1);
    listeners[1]!();
    assert.equal(activeCompletionCount(), 0);
  });
});

test("reports macOS GPU models without display metadata", async () => {
  fakeHost();
  fakeExec({
    "/usr/sbin/system_profiler SPDisplaysDataType -json": JSON.stringify({
      SPDisplaysDataType: [
        { sppci_model: "Apple M1 Max", spdisplays_ndrvs: [{ serial: "private" }] },
        { _name: "invalid;field=1" },
      ],
    }),
  });
  assert.deepEqual((await collectRuntimeSnapshot()).gpus, [{ model: "Apple M1 Max" }]);
});

test("reports NVIDIA GPU models and available VRAM on Linux and Windows", async () => {
  fakeExec({
    "nvidia-smi --query-gpu=name,memory.total --format=csv,noheader,nounits":
      "NVIDIA RTX 4090, 24576\r\nNVIDIA RTX 3090, [N/A]\r\nnot;a;model, 100\r\n",
  });
  for (const platform of ["linux", "win32"] as const) {
    fakeHost({ platform: () => platform });
    assert.deepEqual((await collectRuntimeSnapshot()).gpus, [
      { model: "NVIDIA RTX 4090", vramMiB: 24576 }, { model: "NVIDIA RTX 3090" },
    ]);
  }
});

test("omits GPU facts when the probe returns malformed JSON or is unsupported", async () => {
  fakeHost();
  fakeExec({ "/usr/sbin/system_profiler SPDisplaysDataType -json": "malformed" });
  assert.equal((await collectRuntimeSnapshot()).gpus, undefined);
  fakeHost({ platform: () => "freebsd" });
  assert.equal((await collectRuntimeSnapshot()).gpus, undefined);
});
