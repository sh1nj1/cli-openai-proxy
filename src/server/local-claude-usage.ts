import { execFile } from "node:child_process";
import { homedir } from "node:os";

const requests = ["initialize", "get_usage"].map(subtype =>
  JSON.stringify({ type: "control_request", request_id: subtype, request: { subtype } }) + "\n",
).join("");

function probe(): Promise<string> {
  // No prompt, project settings, hooks, tools or gateway credentials.
  const env: NodeJS.ProcessEnv = {};
  for (const key of ["PATH", "HOME", "USER", "USERPROFILE", "SystemRoot", "TEMP", "TMPDIR", "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return new Promise(resolve => {
    const child = execFile("claude", [
      "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
      "--strict-mcp-config", "--tools", "", "--setting-sources", "", "--settings", '{"disableAllHooks":true}',
      "--no-session-persistence", "--disable-slash-commands",
    ], { cwd: homedir(), env, timeout: 10000, killSignal: "SIGKILL", maxBuffer: 1024 * 1024 },
    (error, stdout) => resolve(error ? "" : stdout));
    child.stdin?.on("error", () => resolve("")).end(requests);
  });
}

export async function localClaudeUsage(read = probe) {
  for (const line of (await read()).split("\n")) {
    if (!line.trim()) continue;
    let message;
    try { message = JSON.parse(line); } catch { continue; }
    const reply = message?.response;
    if (message?.type !== "control_response" || reply?.request_id !== "get_usage" ||
      reply.subtype !== "success" || reply.response?.rate_limits_available !== true) continue;
    const limits = reply.response.rate_limits;
    return [
      ["Current session", limits?.five_hour],
      ["Current week (all models)", limits?.seven_day],
    ].map(([label, window]) => ({
      label: String(label),
      usedPercent: typeof window?.utilization === "number" ? window.utilization : null,
      resetsAt: typeof window?.resets_at === "string" ? window.resets_at : null,
    }));
  }
  return [];
}
