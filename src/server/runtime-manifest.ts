/**
 * Runtime manifest: a coarse, privacy-safe description of the machine this
 * proxy runs on, served to trusted callers by /health/ready so a scheduler
 * (Collavre) can tell gateways apart — which engines and toolchains each one
 * offers, roughly how big it is, and how busy it is right now.
 *
 * Collection never runs in a request. It happens at startup and then every
 * REFRESH_INTERVAL_MS on an unref'd timer; readers get the cached snapshot and
 * only `slots` is computed live. Every probe is a fixed entry in the command
 * tables below, run with execFile (no shell) and killed after
 * COMMAND_TIMEOUT_MS. Only validated facts leave a probe: raw
 * output, hostnames, usernames and paths are never stored or reported.
 */

import { execFile } from "node:child_process";
import os from "node:os";
import { onCredentialChange } from "../auth/credential-events.js";
import { clearClaudeLimits, withClaudeLimits } from "../usage/claude-limits.js";
import { collectSubscriptionUsage, type SubscriptionUsage } from "./subscription-usage.js";
import { engineRegistry } from "../auth/registry.js";
import { PAPERCLIP_MODEL_IDS, resolvePaperclipModel } from "../adapter/paperclip-registry.js";

export const RUNTIME_SCHEMA = 1;
export const RUNTIME_LABELS_VAR = "RUNTIME_LABELS";
/** Each probe is killed after this long. */
export const COMMAND_TIMEOUT_MS = 2_000;
/** Backstop for a probe whose callback never fires (a grandchild holding its pipes). */
const COMMAND_HARD_DEADLINE_MS = COMMAND_TIMEOUT_MS + 1_000;
export const REFRESH_INTERVAL_MS = 10 * 60_000;
/** Version output is a line or two; anything bigger is not a version. */
const MAX_OUTPUT_BYTES = 64 * 1024;

const MAX_ENTRIES = 16;
const MAX_LABELS = 16;
export const ENGINE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
export const VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,31}$/;
const LABEL_RE = /^[a-z0-9-]{1,32}$/;
const OS_VERSION_RE = /^[0-9]{1,4}$/;

export type OsFamily = "macos" | "linux" | "windows" | "other";
export type OsArch = "arm64" | "x64" | "other";
export type MemoryBucket = "<8" | "8-16" | "16-32" | "32-64" | "64-128" | "128+";

export const TOOL_NAMES = [
  "xcode", "git", "node", "python", "ruby", "docker", "swift", "java", "go", "rust",
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

interface RuntimeGpu {
  model: string;
  vramMiB?: number;
}

const GPU_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9 .()+_-]{0,79}(?![\s\S])/;

export interface RuntimeSnapshot {
  schema: number;
  collectedAt: string;
  os: { family: OsFamily; version?: string; arch: OsArch; subsystem?: "wsl" };
  cpuCount: number;
  memoryGb: MemoryBucket;
  gpus?: RuntimeGpu[];
  engines: Record<string, string | null>;
  tools: Partial<Record<ToolName, string>>;
  labels: string[];
}

export interface RuntimeManifest extends RuntimeSnapshot {
  subscriptionUsage?: SubscriptionUsage;
  slots: { active: number; max: number | null };
}

// ---------------------------------------------------------------------------
// Command tables (the only commands this module ever runs)
// ---------------------------------------------------------------------------

interface ProbeCommand {
  file: string;
  args: readonly string[];
  /** Pulls the version out of stdout+stderr. Defaults to the first dotted number. */
  parse?: (output: string) => string | null;
}

const firstMatch = (re: RegExp) => (output: string): string | null => re.exec(output)?.[1] ?? null;

/** First dotted number, with an optional pre-release tail: `2.1.3`, `0.62.0-alpha.3`, `v22.11.0`. */
export const parseDottedVersion = firstMatch(/(\d+(?:\.\d+)+(?:-[0-9A-Za-z][0-9A-Za-z.]*)?)/);

/**
 * Tools, keyed by the reported name. A tool with several commands is reported
 * only when every one succeeds; the version comes from the first. Xcode needs
 * both: `xcodebuild` alone answers from the Command Line Tools stub with an
 * error, and `xcode-select -p` alone succeeds with only the CLT installed.
 * The second command's output (a path) is never read.
 */
export const TOOL_COMMANDS: Readonly<Record<ToolName, readonly ProbeCommand[]>> = {
  xcode: [
    { file: "xcodebuild", args: ["-version"], parse: firstMatch(/Xcode\s+(\d+(?:\.\d+)*)/) },
    { file: "xcode-select", args: ["-p"], parse: () => "" },
  ],
  git: [{ file: "git", args: ["--version"] }],
  node: [{ file: "node", args: ["--version"] }],
  python: [{ file: "python3", args: ["--version"] }],
  ruby: [{ file: "ruby", args: ["--version"] }],
  docker: [{ file: "docker", args: ["--version"] }],
  swift: [{ file: "swift", args: ["--version"], parse: firstMatch(/Swift version\s+(\d+(?:\.\d+)*)/) }],
  // `java -version` writes to stderr and GA builds print a bare major ("21").
  java: [{ file: "java", args: ["-version"], parse: firstMatch(/version\s+"([^"]+)"/) }],
  go: [{ file: "go", args: ["version"] }],
  rust: [{ file: "rustc", args: ["--version"] }],
};

/** Engine CLIs, keyed by the binary the paperclip registry spawns. */
export const ENGINE_CLI_COMMANDS: Readonly<Record<string, ProbeCommand>> = {
  claude: { file: "claude", args: ["--version"] },
  codex: { file: "codex", args: ["--version"] },
};

const MACOS_VERSION_COMMAND: ProbeCommand = { file: "sw_vers", args: ["-productVersion"] };

// ---------------------------------------------------------------------------
// Injection seams
// ---------------------------------------------------------------------------

type ExecFileCallback = (error: Error | null, stdout: string, stderr: string) => void;
export type ExecFileLike = (
  file: string,
  args: readonly string[],
  options: { timeout: number; killSignal: NodeJS.Signals; maxBuffer: number; windowsHide: boolean; encoding: "utf8" },
  callback: ExecFileCallback,
) => unknown;

/**
 * Mutable holder so tests can substitute the process and host facts: ESM
 * namespace bindings are read-only (same pattern as runnerFactory).
 */
export const runtimeManifestDeps: {
  execFile: ExecFileLike;
  platform: () => NodeJS.Platform;
  arch: () => string;
  release: () => string;
  cpuCount: () => number;
  totalMemBytes: () => number;
  env: () => NodeJS.ProcessEnv;
  now: () => Date;
} = {
  execFile: execFile as unknown as ExecFileLike,
  platform: () => process.platform,
  arch: () => process.arch,
  release: () => os.release(),
  cpuCount: () => (typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length),
  totalMemBytes: () => os.totalmem(),
  env: () => process.env,
  now: () => new Date(),
};

// ---------------------------------------------------------------------------
// Probing
// ---------------------------------------------------------------------------

/** Output of a command that exited 0 in time, else null. Never throws. */
export function runProbe(file: string, args: readonly string[]): Promise<string | null> {
  return new Promise(resolve => {
    let settled = false;
    const done = (value: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(backstop);
      resolve(value);
    };
    const backstop = setTimeout(() => done(null), COMMAND_HARD_DEADLINE_MS);
    backstop.unref();
    try {
      runtimeManifestDeps.execFile(
        file,
        args,
        {
          timeout: COMMAND_TIMEOUT_MS,
          killSignal: "SIGKILL",
          maxBuffer: MAX_OUTPUT_BYTES,
          windowsHide: true,
          encoding: "utf8",
        },
        (error, stdout, stderr) => done(error ? null : `${stdout ?? ""}\n${stderr ?? ""}`),
      );
    } catch {
      // execFile throws synchronously on some argument errors.
      done(null);
    }
  });
}

/** A version string Collavre will accept, or null. */
export function sanitizeVersion(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return VERSION_RE.test(trimmed) ? trimmed : null;
}

async function probeVersion(command: ProbeCommand): Promise<string | null> {
  const output = await runProbe(command.file, command.args);
  if (output === null) return null;
  return (command.parse ?? parseDottedVersion)(output);
}

async function probeTool(commands: readonly ProbeCommand[]): Promise<string | null> {
  const results = await Promise.all(commands.map(probeVersion));
  if (results.some(r => r === null)) return null;
  return sanitizeVersion(results[0]);
}

/**
 * Engine name -> CLI binary, from the same registry that spawns runs, so a
 * reported version is the version of the binary a call through that engine
 * actually executes. Engines whose CLI is not in ENGINE_CLI_COMMANDS map to null.
 */
export function engineCli(engine: string): string | null {
  for (const id of PAPERCLIP_MODEL_IDS) {
    const spec = resolvePaperclipModel(id)?.spec;
    if (spec?.authEngine !== engine) continue;
    const command = String(spec.baseConfig.command ?? "");
    return Object.hasOwn(ENGINE_CLI_COMMANDS, command) ? command : null;
  }
  return null;
}

async function collectEngines(): Promise<Record<string, string | null>> {
  const names = engineRegistry.ids().filter(name => ENGINE_NAME_RE.test(name)).slice(0, MAX_ENTRIES);
  // codex and codex_custom share one binary; probe it once.
  const byCli = new Map<string, Promise<string | null>>();
  const entries = await Promise.all(names.map(async name => {
    const cli = engineCli(name);
    if (!cli) return [name, null] as const;
    let pending = byCli.get(cli);
    if (!pending) {
      pending = probeVersion(ENGINE_CLI_COMMANDS[cli]!).then(sanitizeVersion);
      byCli.set(cli, pending);
    }
    return [name, await pending] as const;
  }));
  return Object.fromEntries(entries);
}

async function collectTools(): Promise<Partial<Record<ToolName, string>>> {
  const entries = await Promise.all(
    TOOL_NAMES.map(async name => [name, await probeTool(TOOL_COMMANDS[name])] as const),
  );
  const tools: Partial<Record<ToolName, string>> = {};
  for (const [name, version] of entries) {
    if (version !== null && Object.keys(tools).length < MAX_ENTRIES) tools[name] = version;
  }
  return tools;
}

async function collectGpus(family: OsFamily): Promise<RuntimeGpu[]> {
  if (family === "macos") {
    const output = await runProbe("/usr/sbin/system_profiler", ["SPDisplaysDataType", "-json"]);
    if (!output) return [];

    try {
      const displays: unknown = JSON.parse(output)?.SPDisplaysDataType;
      if (!Array.isArray(displays)) return [];
      return displays.flatMap(display => {
        const model: unknown = display?.sppci_model ?? display?._name;
        return typeof model === "string" && GPU_MODEL_RE.test(model) ? [{ model }] : [];
      }).slice(0, MAX_ENTRIES);
    } catch {
      return [];
    }
  }

  if (family !== "linux" && family !== "windows") return [];
  const output = await runProbe("nvidia-smi", ["--query-gpu=name,memory.total", "--format=csv,noheader,nounits"]);
  return (output ?? "").split(/\r?\n/).flatMap(line => {
    const [model, memory, ...extra] = line.split(",").map(value => value.trim());
    if (!model || !memory || extra.length || !GPU_MODEL_RE.test(model)) return [];
    const vramMiB = /^[0-9]+$/.test(memory) ? Number(memory) : 0;
    return [vramMiB >= 1 && vramMiB <= 1_048_576 ? { model, vramMiB } : { model }];
  }).slice(0, MAX_ENTRIES);
}

// ---------------------------------------------------------------------------
// Host facts
// ---------------------------------------------------------------------------

export function osFamily(platform: NodeJS.Platform): OsFamily {
  if (platform === "darwin") return "macos";
  if (platform === "linux") return "linux";
  if (platform === "win32") return "windows";
  return "other";
}

export function osArch(arch: string): OsArch {
  return arch === "arm64" || arch === "x64" ? arch : "other";
}

const majorOf = (version: string | null | undefined): string | undefined => {
  const major = /^\s*(\d+)/.exec(version ?? "")?.[1];
  return major && OS_VERSION_RE.test(major) ? String(Number(major)) : undefined;
};

/**
 * macOS marketing major from the Darwin kernel major, for when `sw_vers` is
 * unavailable: Darwin 20-24 are macOS 11-15, and Apple jumped to 26 at Darwin 25.
 */
export function macosMajorFromDarwin(release: string): string | undefined {
  const darwin = Number(majorOf(release));
  if (!Number.isInteger(darwin) || darwin < 20) return undefined;
  return String(darwin >= 25 ? darwin + 1 : darwin - 9);
}

/**
 * MAJOR only. macOS reports its product version; Linux and Windows report the
 * kernel / NT major (distribution versions are not comparable across distros).
 */
async function collectOsVersion(family: OsFamily, release: string): Promise<string | undefined> {
  if (family === "macos") {
    return majorOf(await probeVersion(MACOS_VERSION_COMMAND)) ?? macosMajorFromDarwin(release);
  }
  return majorOf(release);
}

const GIB = 1024 ** 3;
/**
 * Firmware and the kernel reserve part of RAM before the OS reports a total,
 * so a 16 GB Linux box says ~15.5 GiB. Within this fraction under a bucket
 * boundary counts as reaching it.
 */
const MEMORY_TOLERANCE = 0.08;
const MEMORY_BUCKETS: ReadonlyArray<readonly [number, MemoryBucket]> = [
  [128, "128+"], [64, "64-128"], [32, "32-64"], [16, "16-32"], [8, "8-16"],
];

/** Lower bound inclusive: exactly 16 GiB is "16-32". */
export function memoryBucket(totalBytes: number): MemoryBucket {
  const gib = totalBytes / GIB;
  for (const [floor, bucket] of MEMORY_BUCKETS) {
    if (gib >= floor * (1 - MEMORY_TOLERANCE)) return bucket;
  }
  return "<8";
}

export function clampCpuCount(count: number): number {
  if (!Number.isFinite(count)) return 1;
  return Math.min(1024, Math.max(1, Math.floor(count)));
}

/** RUNTIME_LABELS: comma-separated, trimmed + lowercased, `^[a-z0-9-]{1,32}$`, deduped, max 16. */
export function parseRuntimeLabels(raw: string | undefined): string[] {
  if (!raw) return [];
  const labels: string[] = [];
  for (const part of raw.split(",")) {
    const label = part.trim().toLowerCase();
    if (!LABEL_RE.test(label) || labels.includes(label)) continue;
    labels.push(label);
    if (labels.length >= MAX_LABELS) break;
  }
  return labels;
}

// ---------------------------------------------------------------------------
// Snapshot cache, refresh timer, live slots
// ---------------------------------------------------------------------------

export interface CollectOptions {
  /** Workers only need engine versions for the response headers. */
  tools?: boolean;
  subscriptions?: boolean;
  signedWorkspaces?: boolean;
}

export async function collectRuntimeSnapshot(options: CollectOptions = {}): Promise<RuntimeSnapshot> {
  const deps = runtimeManifestDeps;
  const family = osFamily(deps.platform());
  const release = deps.release();
  const env = deps.env();
  // Systemd services may not inherit WSL's interactive shell variables.
  const wsl = family === "linux" && (
    /-microsoft$|\bwsl2?\b/i.test(release) ||
    env.WSL_DISTRO_NAME || env.WSL_INTEROP
  );
  const [version, engines, tools, gpus] = await Promise.all([
    collectOsVersion(family, release),
    collectEngines(),
    options.tools === false ? Promise.resolve({}) : collectTools(),
    collectGpus(family),
  ]);
  return {
    schema: RUNTIME_SCHEMA,
    collectedAt: deps.now().toISOString(),
    os: { family, ...(version ? { version } : {}), arch: osArch(deps.arch()), ...(wsl ? { subsystem: "wsl" } : {}) },
    cpuCount: clampCpuCount(deps.cpuCount()),
    memoryGb: memoryBucket(deps.totalMemBytes()),
    ...(gpus.length ? { gpus } : {}),
    engines,
    tools,
    labels: parseRuntimeLabels(env[RUNTIME_LABELS_VAR]),
  };
}

let usage: SubscriptionUsage | undefined;
let snapshot: RuntimeSnapshot | null = null;
let inFlight: Promise<void> | null = null;
let timer: NodeJS.Timeout | null = null;
let collectOptions: CollectOptions = {};
let slotsMax: number | null = null;
let activeCompletions = 0;
/** Bumped by reset so a collection from a previous test cannot publish into the next. */
let generation = 0;

let usageGeneration = 0;
function refreshUsage(): void {
  if (!collectOptions.subscriptions) return;
  const attempt = ++usageGeneration;
  void collectSubscriptionUsage(undefined, collectOptions.signedWorkspaces).then(next => {
    if (attempt === usageGeneration) usage = next;
  });
}

onCredentialChange(() => {
  usage = undefined;
  refreshUsage();
});

/** Single-flight refresh. Never rejects. */
export function refreshRuntimeManifest(): Promise<void> {
  if (inFlight) return inFlight;
  const startedAt = generation;
  refreshUsage();
  const run: Promise<void> = collectRuntimeSnapshot(collectOptions).then(
    next => { if (generation === startedAt) snapshot = next; },
    err => { console.error("[runtime] manifest collection failed:", err instanceof Error ? err.message : err); },
  ).finally(() => { if (inFlight === run) inFlight = null; });
  inFlight = run;
  return run;
}

/**
 * Starts collection now and every REFRESH_INTERVAL_MS. Idempotent. The timer is
 * unref'd: a background refresh is never a reason to keep the process alive.
 */
export function startRuntimeManifest(options: CollectOptions = {}): void {
  if (timer) return;
  collectOptions = options;
  void refreshRuntimeManifest();
  timer = setInterval(() => void refreshRuntimeManifest(), REFRESH_INTERVAL_MS);
  timer.unref();
}

export function stopRuntimeManifest(): void {
  if (timer) clearInterval(timer);
  timer = null;
  collectOptions = {};
  clearClaudeLimits();
  usageGeneration++;
  usage = undefined;
}

/** slots.max: tunnel maxConcurrency, or null when nothing bounds concurrency. */
export function setRuntimeSlotsMax(max: number | null): void {
  slotsMax = max !== null && Number.isInteger(max) && max >= 0 ? max : null;
}

/**
 * Counts one in-flight /v1/chat/completions request until its response
 * closes (finished or aborted). Mounted on the route in every role, so a
 * per-user gateway counts the calls it forwards.
 */
export function trackInFlightCompletion(_req: unknown, res: { once: (event: "close", cb: () => void) => unknown }, next: () => void): void {
  activeCompletions += 1;
  let released = false;
  res.once("close", () => {
    if (released) return;
    released = true;
    activeCompletions = Math.max(0, activeCompletions - 1);
  });
  next();
}

export function activeCompletionCount(): number {
  return activeCompletions;
}

/** The cached snapshot plus live slots; null until the first collection lands. Never blocks. */
export function runtimeManifest(): RuntimeManifest | null {
  if (!snapshot) return null;
  const subscriptionUsage = collectOptions.subscriptions && withClaudeLimits(usage);
  return { ...snapshot, ...(subscriptionUsage && { subscriptionUsage }), slots: { active: activeCompletions, max: slotsMax } };
}

/** Version of the CLI behind an engine, from the cached snapshot; undefined if unknown. */
export function engineVersion(engine: string): string | undefined {
  return snapshot?.engines[engine] ?? undefined;
}

/** Test seam: drops the cache, stops the timer, and zeroes live state. */
export function resetRuntimeManifest(): void {
  stopRuntimeManifest();
  snapshot = null;
  inFlight = null;
  collectOptions = {};
  slotsMax = null;
  activeCompletions = 0;
  generation += 1;
}
