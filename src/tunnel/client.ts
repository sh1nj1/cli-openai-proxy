/**
 * Reverse-tunnel client: dials Collavre, long-polls for relayed HTTP jobs and
 * runs them against the local proxy. All connections are outbound, so the
 * host needs no inbound port, port-forward or public tunnel hostname.
 *
 * Wire protocol: docs/reverse-tunnel.md.
 */
import { PKG_VERSION } from "../config.js";
import type { TunnelConfig } from "./config.js";
import { clearCredential, loadCredential, saveCredential } from "./credential-store.js";
import { parseGatewaySettings, type GatewaySettings, type TunnelTiming } from "./gateway-settings.js";
import {
  DEFAULT_HEARTBEAT_MS,
  isValidJob,
  runJob,
  type PostResult,
  type TunnelEvent,
  type TunnelJob,
} from "./job-runner.js";

export interface TunnelClientDeps {
  /** Loopback origin of this proxy, e.g. http://127.0.0.1:3456. */
  localBase: string;
  fetchImpl?: typeof fetch;
  /** Transport for replaying jobs against the local proxy (tests). */
  localFetchImpl?: typeof fetch;
  log?: (message: string) => void;
  warn?: (message: string) => void;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  random?: () => number;
  /** Override event batching (tests). */
  flushIntervalMs?: number;
  /** Attempts per events upload before the job is abandoned. */
  maxUploadAttempts?: number;
  /** Idle time before a running job sends a heartbeat (tests). */
  heartbeatIntervalMs?: number;
}

export type TunnelState = "idle" | "registering" | "connected" | "backoff" | "revoked" | "stopped";

export class TunnelConfigError extends Error {}

const BACKOFF_BASE_MS = 1_000;
const REVOKED = Symbol("revoked");
const BACKOFF_MAX_MS = 30_000;
/** Longest one events upload attempt may take; Collavre's liveness window assumes it. */
export const MAX_UPLOAD_ATTEMPT_MS = 30_000;

/**
 * Collavre fails a running job once it has heard nothing for livenessMs, so an
 * upload attempt must give up — and retry — before the heartbeat that would
 * follow it could no longer land inside that window.
 */
export function uploadAttemptTimeoutMs(timing: TunnelTiming | null): number {
  if (!timing) return MAX_UPLOAD_ATTEMPT_MS;
  return Math.min(MAX_UPLOAD_ATTEMPT_MS, timing.livenessMs - timing.heartbeatMs);
}

export function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

class HttpStatusError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export class TunnelClient {
  private readonly fetchImpl: typeof fetch;
  private readonly log: (message: string) => void;
  private readonly warn: (message: string) => void;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly random: () => number;
  private readonly maxUploadAttempts: number;
  private readonly shutdown = new AbortController();
  /** Aborted when stop()'s grace period ends: bounds the final uploads. */
  private readonly drain = new AbortController();
  private readonly active = new Map<string, Promise<void>>();
  private slotWaiter: (() => void) | null = null;
  private credential: string | null = null;
  private prepared: Promise<GatewaySettings | null> | null = null;
  /** Collavre's job timing, once prepare() has fetched it. */
  private timing: TunnelTiming | null = null;
  private loop: Promise<void> | null = null;
  private failures = 0;
  state: TunnelState = "idle";
  lastPollAt: Date | null = null;

  constructor(private readonly config: TunnelConfig, private readonly deps: TunnelClientDeps) {
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.log = deps.log ?? ((m) => console.log(m));
    this.warn = deps.warn ?? ((m) => console.error(m));
    this.sleep = deps.sleep ?? defaultSleep;
    this.random = deps.random ?? Math.random;
    this.maxUploadAttempts = deps.maxUploadAttempts ?? 5;
  }

  /** Jobs run at once (TUNNEL_MAX_CONCURRENCY); reported as runtime `slots.max`. */
  get maxConcurrency(): number {
    return this.config.maxConcurrency;
  }

  /**
   * Resolves a credential (registering if needed) and fetches the gateway
   * settings Collavre hands out. Runs before the local server starts so its
   * auth init sees the keys. Throws TunnelConfigError when no usable
   * credential can be obtained — a misconfiguration the operator must fix,
   * not a transient fault. Null = this Collavre predates the settings endpoint.
   */
  prepare(): Promise<GatewaySettings | null> {
    this.prepared ??= this.resolveSettings();
    return this.prepared;
  }

  private async resolveSettings(): Promise<GatewaySettings | null> {
    const registered = await this.resolveCredential();
    let settings = await this.fetchSettings();
    // A stored credential revoked in Collavre, with a fresh registration token
    // in the env: the operator reissued, so register now instead of exiting.
    if (settings === REVOKED && !registered && this.config.registrationToken) {
      await this.register(this.config.registrationToken);
      settings = await this.fetchSettings();
    }
    if (settings === REVOKED) {
      throw new TunnelConfigError(
        "Collavre rejected the gateway credential (revoked?); set a new COLLAVRE_REGISTRATION_TOKEN",
      );
    }
    this.timing = settings?.tunnel ?? null;
    return settings;
  }

  /** Prepares (if not done yet) and starts the poll loop in the background. */
  async start(): Promise<void> {
    await this.prepare();
    this.loop = this.pollLoop();
  }

  /**
   * Stops polling, aborts in-flight jobs and gives them up to graceMs to tell
   * Collavre they were cut short, so callers fail fast instead of timing out.
   * Every upload still running when the grace period ends is aborted, so a
   * retrying upload cannot hold the process past it.
   */
  async stop(graceMs = 5_000): Promise<void> {
    if (this.state !== "revoked") this.state = "stopped";
    this.shutdown.abort();
    this.slotWaiter?.();
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        this.drain.abort();
        resolve();
      }, graceMs);
    });
    await Promise.race([
      Promise.allSettled([this.loop, ...this.active.values()]).then(() => undefined),
      deadline,
    ]);
    clearTimeout(timer);
  }

  get activeJobs(): number {
    return this.active.size;
  }

  /** Resolves when the poll loop exits (stop, or credential revoked). */
  get done(): Promise<void> {
    return this.loop ?? Promise.resolve();
  }

  private url(path: string): string {
    return `${this.config.collavreUrl}${path}`;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      Accept: "application/json",
      "User-Agent": `cli-openai-proxy/${PKG_VERSION}`,
      "X-Gateway-Version": PKG_VERSION,
      ...(this.credential ? { Authorization: `Bearer ${this.credential}` } : {}),
      ...extra,
    };
  }

  /** Returns whether it registered (false = reused the stored credential). */
  private async resolveCredential(): Promise<boolean> {
    const stored = await loadCredential(this.config.credentialFile, this.config.collavreUrl);
    if (stored) {
      this.credential = stored.credential;
      return false;
    }
    if (!this.config.registrationToken) {
      throw new TunnelConfigError(
        "COLLAVRE_URL is set but there is no credential: set COLLAVRE_REGISTRATION_TOKEN (one-time, from the Collavre gateway page)",
      );
    }
    await this.register(this.config.registrationToken);
    return true;
  }

  /**
   * Retries until Collavre answers: the keys are not cached on disk (a CLI
   * child running as this user could read them), so without an answer the
   * proxy would come up unable to authenticate Collavre's requests.
   */
  private async fetchSettings(): Promise<GatewaySettings | null | typeof REVOKED> {
    for (;;) {
      if (this.shutdown.signal.aborted) throw new TunnelConfigError("stopped while fetching gateway settings");
      let response: Response;
      try {
        response = await this.fetchImpl(this.url("/gateway_tunnel/config"), {
          method: "GET",
          headers: this.headers(),
          signal: AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(30_000)]),
        });
      } catch (err) {
        await this.backoff(`gateway settings fetch failed: ${(err as Error).message}`);
        continue;
      }
      if (response.status === 404) {
        this.warn("[tunnel] Collavre does not hand out gateway settings; configure API_KEYS / AUTH_ADMIN_KEYS manually");
        return null;
      }
      if (response.status === 401 || response.status === 403) {
        await clearCredential(this.config.credentialFile).catch(() => undefined);
        return REVOKED;
      }
      if (response.ok) {
        const settings = parseGatewaySettings(await response.json().catch(() => null));
        if (!settings) throw new TunnelConfigError("gateway settings response carried no admin key");
        this.failures = 0;
        return settings;
      }
      await this.backoff(`gateway settings fetch failed: HTTP ${response.status}`);
    }
  }

  private async register(token: string): Promise<void> {
    this.state = "registering";
    for (;;) {
      if (this.shutdown.signal.aborted) throw new TunnelConfigError("stopped during registration");
      let response: Response;
      try {
        response = await this.fetchImpl(this.url("/gateway_tunnel/register"), {
          method: "POST",
          headers: this.headers({ "Content-Type": "application/json" }),
          body: JSON.stringify({ registration_token: token, name: this.config.name, version: PKG_VERSION }),
          signal: AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(30_000)]),
        });
      } catch (err) {
        await this.backoff(`registration failed: ${(err as Error).message}`);
        continue;
      }
      if (response.ok) {
        const body = (await response.json().catch(() => null)) as { credential?: unknown; gateway_id?: string | number } | null;
        if (!body || typeof body.credential !== "string" || !body.credential) {
          throw new TunnelConfigError("registration response carried no credential");
        }
        this.credential = body.credential;
        await saveCredential(this.config.credentialFile, {
          collavreUrl: this.config.collavreUrl,
          credential: body.credential,
          gatewayId: body.gateway_id,
        });
        this.failures = 0;
        this.log(`[tunnel] registered with ${this.config.collavreUrl} as "${this.config.name}"`);
        return;
      }
      if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
        throw new TunnelConfigError(
          `registration rejected (HTTP ${response.status}); the token may be invalid, expired or already used`,
        );
      }
      await this.backoff(`registration failed: HTTP ${response.status}`);
    }
  }

  private async pollLoop(): Promise<void> {
    this.log(`[tunnel] connecting to ${this.config.collavreUrl} (max ${this.config.maxConcurrency} concurrent jobs)`);
    while (!this.shutdown.signal.aborted) {
      await this.waitForSlot();
      if (this.shutdown.signal.aborted) break;
      const capacity = this.config.maxConcurrency - this.active.size;
      let jobs: TunnelJob[];
      try {
        jobs = await this.poll(capacity);
      } catch (err) {
        if (this.shutdown.signal.aborted) break;
        if (err instanceof HttpStatusError && (err.status === 401 || err.status === 403)) {
          await this.revoked();
          break;
        }
        await this.backoff(`poll failed: ${(err as Error).message}`);
        continue;
      }
      if (this.state !== "connected") this.log("[tunnel] connected");
      this.state = "connected";
      this.failures = 0;
      for (const job of jobs.slice(0, capacity)) this.dispatch(job);
    }
  }

  private async poll(capacity: number): Promise<TunnelJob[]> {
    const wait = this.config.pollWaitSeconds;
    const query = `capacity=${capacity}&wait=${wait}`;
    const response = await this.fetchImpl(this.url(`/gateway_tunnel/jobs?${query}`), {
      method: "GET",
      headers: this.headers({ "X-Gateway-Name": this.config.name }),
      signal: AbortSignal.any([this.shutdown.signal, AbortSignal.timeout((wait + 15) * 1000)]),
    });
    this.lastPollAt = new Date();
    if (response.status === 204) return [];
    if (!response.ok) throw new HttpStatusError(response.status, `HTTP ${response.status}`);
    const body = (await response.json().catch(() => null)) as { jobs?: unknown } | null;
    if (!body || !Array.isArray(body.jobs)) return [];
    const valid: TunnelJob[] = [];
    for (const job of body.jobs) {
      if (isValidJob(job)) valid.push(job);
      else this.warn("[tunnel] ignored malformed job");
    }
    return valid;
  }

  private dispatch(job: TunnelJob): void {
    // A redelivered job (lease expired while we were still running it) must
    // not run twice: its side effects are a CLI run, not an idempotent read.
    if (this.active.has(job.id)) return;
    const run = runJob(job, {
      localBase: this.deps.localBase,
      postEvents: (id, events, signal) => this.postEvents(id, events, signal),
      signal: this.shutdown.signal,
      drainSignal: this.drain.signal,
      fetchImpl: this.deps.localFetchImpl,
      flushIntervalMs: this.deps.flushIntervalMs,
      heartbeatIntervalMs: this.deps.heartbeatIntervalMs ?? this.timing?.heartbeatMs ?? DEFAULT_HEARTBEAT_MS,
      log: this.log,
    }).then(
      (outcome) => {
        if (outcome !== "completed") this.log(`[tunnel] job ${job.id} ${outcome}`);
      },
      (err) => this.warn(`[tunnel] job ${job.id} crashed: ${(err as Error).message}`),
    ).finally(() => {
      this.active.delete(job.id);
      const wake = this.slotWaiter;
      this.slotWaiter = null;
      wake?.();
    });
    this.active.set(job.id, run);
  }

  private async waitForSlot(): Promise<void> {
    while (this.active.size >= this.config.maxConcurrency && !this.shutdown.signal.aborted) {
      await new Promise<void>((resolve) => {
        this.slotWaiter = resolve;
      });
    }
  }

  /**
   * Uploads a batch of events, retrying transient failures. Events carry a seq,
   * so a retried batch the server already stored is deduplicated there. The
   * signal cuts the attempt in flight and any retry wait short.
   */
  private async postEvents(jobId: string, events: TunnelEvent[], signal?: AbortSignal): Promise<PostResult> {
    const bound = signal ?? new AbortController().signal;
    let lastError = "";
    for (let attempt = 1; attempt <= this.maxUploadAttempts; attempt++) {
      if (bound.aborted) throw new Error(`event upload for job ${jobId} aborted`);
      try {
        const response = await this.fetchImpl(this.url(`/gateway_tunnel/jobs/${encodeURIComponent(jobId)}/events`), {
          method: "POST",
          headers: this.headers({ "Content-Type": "application/json" }),
          body: JSON.stringify({ events }),
          signal: AbortSignal.any([bound, AbortSignal.timeout(uploadAttemptTimeoutMs(this.timing))]),
        });
        if (response.ok) return "ok";
        // 410: Collavre dropped the job (caller left, job timed out).
        // 404: it never knew it / already finalized. Either way stop working.
        if (response.status === 410 || response.status === 404) return "cancelled";
        if (response.status === 401 || response.status === 403) {
          void this.revoked();
          return "cancelled";
        }
        lastError = `HTTP ${response.status}`;
        if (response.status < 500 && response.status !== 408 && response.status !== 429) break;
      } catch (err) {
        lastError = (err as Error).message;
      }
      if (attempt < this.maxUploadAttempts) {
        await this.sleep(Math.min(BACKOFF_BASE_MS * 2 ** (attempt - 1), 8_000), bound);
      }
    }
    throw new Error(`event upload for job ${jobId} failed: ${lastError}`);
  }

  private async revoked(): Promise<void> {
    if (this.state === "revoked") return;
    this.state = "revoked";
    this.warn("[tunnel] Collavre rejected the gateway credential (revoked?). Tunnel stopped; re-register with a new COLLAVRE_REGISTRATION_TOKEN.");
    await clearCredential(this.config.credentialFile).catch(() => undefined);
    this.shutdown.abort();
    this.slotWaiter?.();
  }

  private async backoff(reason: string): Promise<void> {
    this.failures += 1;
    this.state = "backoff";
    const ceiling = Math.min(BACKOFF_BASE_MS * 2 ** (this.failures - 1), BACKOFF_MAX_MS);
    // Full jitter: many gateways restarting with one Collavre must not retry in lockstep.
    const delay = Math.round(ceiling / 2 + (this.random() * ceiling) / 2);
    this.warn(`[tunnel] ${reason}; retrying in ${delay}ms`);
    await this.sleep(delay, this.shutdown.signal);
  }
}
