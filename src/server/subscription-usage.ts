import path from "node:path";
import { homedir } from "node:os";
import { fetchClaudeQuota, readClaudeToken } from "@paperclipai/adapter-claude-local/server";
import { fetchCodexQuota, getQuotaWindows, readCodexAuthInfo, resolveManagedCodexHomeDir } from "@paperclipai/adapter-codex-local/server";
import { getProvisionedAuthEnv } from "../auth/token-store.js";
import { environmentMode } from "../provision/workspace-context.js";

type Window = { label: string; usedPercent: number | null; resetsAt: string | null };
type Remaining = { remaining: number; resetsAt?: string };
type Periods = { fiveHour?: Remaining; weekly?: Remaining };
export type SubscriptionUsage = { collectedAt: string; claude?: Periods; codex?: Periods };

async function claudeWindows(): Promise<Window[]> {
  const auth = getProvisionedAuthEnv("claude");
  if (auth.ANTHROPIC_API_KEY || process.env.CLAUDE_CODE_USE_BEDROCK === "1") return [];
  const token = auth.CLAUDE_CODE_OAUTH_TOKEN || process.env.CLAUDE_CODE_OAUTH_TOKEN ||
    await readClaudeToken({ allowKeychain: environmentMode() === "local" });
  return token ? fetchClaudeQuota(token) : [];
}

async function codexWindows(): Promise<Window[]> {
  if (environmentMode() === "local") return (await getQuotaWindows()).windows;
  // In isolated mode the adapter runs in Paperclip's managed home.
  const home = resolveManagedCodexHomeDir({ ...process.env, PAPERCLIP_HOME: path.join(homedir(), ".paperclip") }, "local");
  const auth = await readCodexAuthInfo(home);
  return auth ? fetchCodexQuota(auth.accessToken, auth.accountId) : [];
}

function periods(windows: Window[], labels: string[]): Periods | undefined {
  const result: Periods = {};
  for (const { label, usedPercent, resetsAt } of windows) {
    const index = labels.indexOf(label);
    if (index < 0 || usedPercent == null || !Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100) continue;
    const reset = Date.parse(resetsAt ?? "");
    if (reset <= Date.now()) continue;
    result[index === 0 ? "fiveHour" : "weekly"] = {
      remaining: Math.round(100 - usedPercent),
      ...(Number.isFinite(reset) ? { resetsAt: new Date(reset).toISOString() } : {}),
    };
  }
  return Object.keys(result).length ? result : undefined;
}

// Never forward provider errors, account identifiers, model-specific limits or credits.
export async function collectSubscriptionUsage(
  readers = { claude: claudeWindows, codex: codexWindows },
): Promise<SubscriptionUsage | undefined> {
  const [claude, codex] = await Promise.all([
    readers.claude().then(rows => periods(rows, ["Current session", "Current week (all models)"])).catch(() => undefined),
    readers.codex().then(rows => periods(rows, ["5h limit", "Weekly limit"])).catch(() => undefined),
  ]);
  if (!claude && !codex) return undefined;
  return { collectedAt: new Date().toISOString(), ...(claude && { claude }), ...(codex && { codex }) };
}
