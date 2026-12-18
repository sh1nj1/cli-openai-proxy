import { onCredentialChange } from "../auth/credential-events.js";
import type { SubscriptionUsage } from "../server/subscription-usage.js";

// null excludes non-subscription runs. undefined leaves disk login to the poller.
export function sharedClaudeToken(auth: Record<string, string>): string | null | undefined {
  if (auth.ANTHROPIC_API_KEY || process.env.ANTHROPIC_API_KEY || process.env.CLAUDE_CODE_USE_BEDROCK === "1") return null;
  return auth.CLAUDE_CODE_OAUTH_TOKEN || process.env.CLAUDE_CODE_OAUTH_TOKEN || undefined;
}

type Period = "fiveHour" | "weekly";
type Sample = { at: number; remaining: number; reset: number };
const samples = new Map<Period, Sample>();
let generation = 0;

export function clearClaudeLimits() {
  generation++;
  samples.clear();
}
onCredentialChange(clearClaudeLimits);

// Only a gateway-wide OAuth credential describes every workspace. A late
// event from a run started before a credential change belongs to the old login.
export function claudeLimitObserver(oauth: boolean) {
  const started = generation;
  return (message: unknown) => {
    if (!oauth || started !== generation) return;
    const event = message as { type?: string; rate_limit_info?: Record<string, unknown> };
    if (event?.type !== "rate_limit_event" || !event.rate_limit_info) return;
    const { rateLimitType, utilization, resetsAt, status } = event.rate_limit_info;
    if (rateLimitType !== "five_hour" && rateLimitType !== "seven_day") return;
    const at = Date.now();
    if (typeof resetsAt !== "number" || !Number.isSafeInteger(resetsAt) ||
        resetsAt * 1000 <= at || resetsAt * 1000 > at + 8 * 86400000) return;
    const used = status === "rejected" ? 1 : utilization;
    if (typeof used !== "number" || !Number.isFinite(used) || used < 0 || used > 1) return;
    samples.set(rateLimitType === "five_hour" ? "fiveHour" : "weekly", {
      at, remaining: Math.round(100 - used * 100), reset: resetsAt * 1000,
    });
  };
}

// The wire format has one timestamp. Never make an older sample look newer.
export function withClaudeLimits(usage?: SubscriptionUsage): SubscriptionUsage | undefined {
  const now = Date.now();
  const apiTime = usage ? Date.parse(usage.collectedAt) : 0;
  let oldest = usage ? apiTime : now;
  const claude = { ...usage?.claude };
  for (const [period, sample] of samples) {
    if (sample.reset <= now || now - sample.at >= 30 * 60000) continue;
    if (claude[period] && apiTime >= sample.at) continue;
    oldest = Math.min(oldest, sample.at);
    claude[period] = { remaining: sample.remaining, resetsAt: new Date(sample.reset).toISOString() };
  }
  return Object.keys(claude).length ? { ...usage, collectedAt: new Date(oldest).toISOString(), claude } : usage;
}
