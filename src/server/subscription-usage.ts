import { fetchClaudeQuota, readClaudeToken } from "@paperclipai/adapter-claude-local/server";
import { codexHomeDir, readCodexAuthInfo, resolveManagedCodexHomeDir } from "@paperclipai/adapter-codex-local/server";
import { localClaudeUsage } from "./local-claude-usage.js";
import { sharedClaudeToken } from "../usage/claude-limits.js";
import { getProvisionedAuthEnv } from "../auth/token-store.js";
import { environmentMode, isolatedWorkspacePaperclipHome } from "../provision/workspace-context.js";

type Window = { label: string; usedPercent: number | null; resetsAt: string | null };
type Remaining = { remaining: number; resetsAt?: string };
type Periods = { fiveHour?: Remaining; weekly?: Remaining };
export type SubscriptionUsage = { collectedAt: string; claude?: Periods; codex?: Periods };

async function claudeWindows(signedWorkspaces: boolean): Promise<Window[]> {
  const shared = sharedClaudeToken(getProvisionedAuthEnv("claude"));
  if (shared === null) return [];
  // Signed workspaces each log in under their own home, so no disk login describes them all.
  const perWorkspaceLogin = isolatedWorkspacePaperclipHome(signedWorkspaces) !== undefined;
  const token = shared ??
    (perWorkspaceLogin ? null : await readClaudeToken({ allowKeychain: environmentMode() === "local" }));
  const fallback = () => !shared && environmentMode() === "local" ? localClaudeUsage() : [];
  if (!token) return fallback();
  try {
    return await fetchClaudeQuota(token);
  } catch (error) {
    // The adapter can include response details. Log only an allowlisted status.
    const status = error instanceof Error && /^anthropic usage api returned ([1-5]\d{2})$/.exec(error.message);
    console.warn("[usage] Claude quota unavailable", status ? status[1] : "request failed");
    return fallback();
  }
}

function codexQuotaHome(signedWorkspaces: boolean): string {
  if (environmentMode() === "local") return codexHomeDir();
  const override = isolatedWorkspacePaperclipHome(signedWorkspaces);
  const env = override ? { ...process.env, PAPERCLIP_HOME: override } : process.env;
  return resolveManagedCodexHomeDir(env, "local");
}

async function codexWindows(signedWorkspaces: boolean): Promise<Window[]> {
  const auth = await readCodexAuthInfo(codexQuotaHome(signedWorkspaces));
  if (!auth) return [];
  // The adapter assigns labels by position, losing weekly-only plans' duration.
  const response = await fetch("https://chatgpt.com/backend-api/wham/usage", {
    headers: {
      Authorization: `Bearer ${auth.accessToken}`,
      ...(auth.accountId && { "ChatGPT-Account-Id": auth.accountId }),
    },
    signal: AbortSignal.timeout(10000),
    redirect: "error",
  });
  if (!response.ok) return [];
  const { rate_limit: limit } = await response.json() as { rate_limit?: Record<string, {
    limit_window_seconds: number; used_percent: number; reset_at?: number;
  }> };
  const rows: Window[] = [];
  for (const w of [limit?.primary_window, limit?.secondary_window]) {
    if (!w || ![18000, 604800].includes(w.limit_window_seconds)) continue;
    rows.push({
      label: w.limit_window_seconds === 18000 ? "5h limit" : "Weekly limit",
      usedPercent: w.used_percent,
      resetsAt: w.reset_at == null ? null : new Date(w.reset_at * 1000).toISOString(),
    });
  }
  return rows;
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
  readers = { claude: () => claudeWindows(signedWorkspaces), codex: () => codexWindows(signedWorkspaces) },
  signedWorkspaces = false,
): Promise<SubscriptionUsage | undefined> {
  const [claude, codex] = await Promise.all([
    readers.claude().then(rows => periods(rows, ["Current session", "Current week (all models)"])).catch(() => undefined),
    readers.codex().then(rows => periods(rows, ["5h limit", "Weekly limit"])).catch(() => undefined),
  ]);
  if (!claude && !codex) return undefined;
  return { collectedAt: new Date().toISOString(), ...(claude && { claude }), ...(codex && { codex }) };
}
