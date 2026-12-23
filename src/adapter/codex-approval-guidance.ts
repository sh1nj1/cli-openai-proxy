/**
 * Guidance for Codex runs that cannot ask for approval.
 *
 * Codex always offers the model a `justification` argument on its command tool,
 * and refuses the call when it arrives without `sandbox_permissions`. With
 * approvals bypassed, Codex's own prompt states the policy but not that these
 * arguments are pointless, so a model that merely explains its command loses
 * the call. The policy itself stays as it is; only the model is told.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const GUIDANCE =
  "Command approval is unavailable in this session, so there is nobody to ask. " +
  "Omit the justification, sandbox_permissions and prefix_rule arguments from every command tool call.";

/** Every config.toml Codex may layer for a run in `cwd` with one of `homes`. */
export function codexConfigPaths(homes: ReadonlyArray<string | undefined>, cwd: string): string[] {
  const dirs = [
    path.join("/etc", "codex"),
    // The adapter seeds a managed home from here, possibly only at launch.
    process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
    ...homes.filter((home): home is string => Boolean(home)),
  ];
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    dirs.push(path.join(dir, ".codex"));
    if (dir === path.dirname(dir)) break;
  }
  return [...new Set(dirs)].map((dir) => path.join(dir, "config.toml"));
}

/**
 * CLI arguments carrying the guidance. Empty when a config mentions
 * `developer_instructions`: `-c` would replace the operator's text, which
 * matters more than one refused tool call.
 */
export async function codexApprovalGuidanceArgs(configPaths: readonly string[]): Promise<string[]> {
  const mentions = await Promise.all(configPaths.map(mayConfigureInstructions));
  if (mentions.includes(true)) return [];
  // A JSON string is a valid TOML basic string.
  return ["-c", `developer_instructions=${JSON.stringify(GUIDANCE)}`];
}

async function mayConfigureInstructions(configPath: string): Promise<boolean> {
  try {
    return (await fs.readFile(configPath, "utf8")).includes("developer_instructions");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}
