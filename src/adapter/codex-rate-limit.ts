import type { AdapterExecutionResult } from "@paperclipai/adapter-utils";

// Despite the wording, Codex reports a 429 this way after a single request when
// the response has no Retry-After. Usage limits and exhausted billing quota get
// their own messages, so what is left here is a short-lived upstream limit.
const RATE_LIMITED_RE = /\bexceeded retry limit, last status: 429\b/i;

/**
 * The bundled Codex adapter recognizes a 429 but calls it transient only for
 * remote-compaction and high-demand failures. The rest come back unclassified
 * and would answer as the proxy's own 500, which callers do not retry.
 */
export function classifyCodexRateLimit(message: string, result: AdapterExecutionResult): AdapterExecutionResult {
  if (result.errorCode || result.errorFamily || !RATE_LIMITED_RE.test(message)) return result;
  return { ...result, errorFamily: "transient_upstream" };
}
