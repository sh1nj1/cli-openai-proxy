/**
 * Replays one relayed HTTP request against the local proxy and streams the
 * response back to Collavre as ordered events.
 *
 * The relay is deliberately protocol-agnostic: a job is an HTTP request, the
 * result is an HTTP response. Every route keeps its own auth, validation and
 * streaming behaviour, so nothing behind this layer knows it is tunnelled.
 */
import { localFetch } from "./local-fetch.js";
import { checkJobTarget } from "./path-policy.js";

export interface TunnelJob {
  id: string;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body_base64?: string;
}

export type TunnelEvent =
  | { seq: number; type: "head"; status: number; headers: Record<string, string> }
  | { seq: number; type: "chunk"; data_base64: string }
  | { seq: number; type: "end" }
  | { seq: number; type: "error"; message: string };

/** Distributive Omit, so each event variant keeps its own fields. */
type Unsequenced<T> = T extends unknown ? Omit<T, "seq"> : never;
export type UnsequencedEvent = Unsequenced<TunnelEvent>;

/** "cancelled" = Collavre no longer wants this job (client gone, timed out). */
export type PostResult = "ok" | "cancelled";
/**
 * Uploads a batch. An empty batch is a heartbeat: it renews the job's lease and
 * lets Collavre answer 410 even while the job produces no output. The signal
 * bounds the whole upload, retries included.
 */
export type PostEvents = (jobId: string, events: TunnelEvent[], signal?: AbortSignal) => Promise<PostResult>;

export type JobOutcome = "completed" | "rejected" | "cancelled" | "failed";

export interface JobRunnerOptions {
  localBase: string;
  postEvents: PostEvents;
  /** Aborted when the proxy shuts down. */
  signal?: AbortSignal;
  /**
   * Bounds the final upload after shutdown (the stop() grace period). Without
   * it the final upload gets DEFAULT_DRAIN_MS.
   */
  drainSignal?: AbortSignal;
  /** Loopback transport; defaults to localFetch (no idle timeouts). */
  fetchImpl?: typeof fetch;
  flushIntervalMs?: number;
  maxBatchBytes?: number;
  /** Idle time after which an empty heartbeat batch is sent. */
  heartbeatIntervalMs?: number;
  log?: (message: string) => void;
}

export const DEFAULT_HEARTBEAT_MS = 10_000;
const DEFAULT_DRAIN_MS = 5_000;

const JOB_ID = /^[A-Za-z0-9_-]{1,128}$/;

// Connection-scoped headers (RFC 9110 §7.6.1) plus the ones fetch must own.
const STRIPPED_REQUEST_HEADERS = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection",
  "te", "trailer", "transfer-encoding", "upgrade", "host", "content-length", "expect",
  "forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip",
]);
const STRIPPED_RESPONSE_HEADERS = new Set([
  "connection", "keep-alive", "transfer-encoding", "trailer", "upgrade",
  "content-length", "content-encoding", "set-cookie",
]);

export function isValidJob(value: unknown): value is TunnelJob {
  if (!value || typeof value !== "object") return false;
  const job = value as Partial<TunnelJob>;
  if (typeof job.id !== "string" || !JOB_ID.test(job.id)) return false;
  if (typeof job.method !== "string" || typeof job.path !== "string") return false;
  if (job.headers !== undefined && (typeof job.headers !== "object" || job.headers === null)) return false;
  if (job.body_base64 !== undefined && typeof job.body_base64 !== "string") return false;
  return true;
}

export function sanitizeRequestHeaders(headers: Record<string, unknown> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (STRIPPED_REQUEST_HEADERS.has(lower) || typeof value !== "string") continue;
    if (/[\r\n]/.test(value) || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) continue;
    out[lower] = value;
  }
  return out;
}

export function sanitizeResponseHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, name) => {
    if (!STRIPPED_RESPONSE_HEADERS.has(name.toLowerCase())) out[name.toLowerCase()] = value;
  });
  return out;
}

/**
 * Orders and batches a job's events. Uploads are strictly sequential so the
 * server can append by seq; chunks coalesce up to maxBatchBytes or
 * flushIntervalMs, while head/end/error flush immediately.
 *
 * While nothing is being uploaded, an empty heartbeat batch goes out once
 * heartbeatMs have passed since the last upload settled, so a cancel (410)
 * reaches a job that is silent — waiting for response headers or between
 * stream chunks — and Collavre hears from the job at least every heartbeatMs
 * plus one upload round trip, which its liveness window is sized for.
 *
 * drain() (shutdown) abandons the regular upload chain — its retries could
 * outlast the grace period — and close() then sends every event Collavre has
 * not acknowledged as one final batch, bounded by the drain signal. The
 * terminal event is therefore never queued behind a slow retry, and seq order
 * is preserved because the final batch starts at the first unacknowledged seq.
 */
export class EventSink {
  private seq = 0;
  private pending: TunnelEvent[] = [];
  private pendingBytes = 0;
  private unsentBytes = 0;
  /** Every pushed event not yet acknowledged, in seq order. */
  private unacked: TunnelEvent[] = [];
  private chain: Promise<void> = Promise.resolve();
  private inFlight = 0;
  private lastActivity = Date.now();
  private timer: NodeJS.Timeout | null = null;
  private heartbeat: NodeJS.Timeout | null = null;
  private readonly uploads = new AbortController();
  private stopped = false;
  /** Set once Collavre cancels the job or an upload ultimately fails. */
  stopReason: "cancelled" | "failed" | null = null;

  constructor(
    private readonly jobId: string,
    private readonly postEvents: PostEvents,
    private readonly onStop: () => void,
    private readonly flushIntervalMs: number,
    private readonly maxBatchBytes: number,
    private readonly heartbeatMs = 0,
  ) {
    this.armHeartbeat();
  }

  get draining(): boolean {
    return this.uploads.signal.aborted;
  }

  push(event: UnsequencedEvent): void {
    if (this.stopped) return;
    const sequenced = { ...event, seq: this.seq++ } as TunnelEvent;
    this.unacked.push(sequenced);
    if (this.draining) return;
    const size = event.type === "chunk" ? event.data_base64.length : 64;
    this.pending.push(sequenced);
    this.pendingBytes += size;
    this.unsentBytes += size;
    if (event.type !== "chunk" || this.pendingBytes >= this.maxBatchBytes) {
      this.flush();
    } else if (!this.timer) {
      this.timer = setTimeout(() => this.flush(), this.flushIntervalMs);
    }
  }

  /** Resolves once the backlog is small enough to keep reading the source. */
  async backpressure(): Promise<void> {
    if (this.unsentBytes > this.maxBatchBytes * 4) await this.chain;
  }

  flush(): void {
    this.clearFlushTimer();
    if (this.pending.length === 0 || this.draining) return;
    const batch = this.pending;
    const batchBytes = this.pendingBytes;
    this.pending = [];
    this.pendingBytes = 0;
    this.enqueue(batch, () => {
      this.unsentBytes -= batchBytes;
    });
  }

  /** Shutdown: cut the regular upload chain short; close() sends the rest. */
  drain(): void {
    if (this.draining) return;
    this.clearFlushTimer();
    this.pending = [];
    this.pendingBytes = 0;
    this.unsentBytes = 0;
    this.uploads.abort();
  }

  async close(drainSignal?: AbortSignal): Promise<void> {
    this.flush();
    await this.chain;
    this.stopHeartbeat();
    if (!this.draining || this.stopped || this.unacked.length === 0) return;
    const finalBatch = this.unacked;
    this.unacked = [];
    try {
      const result = await this.postEvents(this.jobId, finalBatch, drainSignal ?? AbortSignal.timeout(DEFAULT_DRAIN_MS));
      if (result === "cancelled") this.markStopped("cancelled");
    } catch {
      this.markStopped("failed");
    }
  }

  private enqueue(batch: TunnelEvent[], settled: () => void = () => undefined): void {
    this.chain = this.chain.then(async () => {
      if (this.stopped || this.draining) return settled();
      this.inFlight += 1;
      try {
        const result = await this.postEvents(this.jobId, batch, this.uploads.signal);
        // Uploads are sequential, so an acknowledged batch is the unacked head.
        if (!this.draining) this.unacked.splice(0, batch.length);
        if (result === "cancelled") this.stop("cancelled");
      } catch {
        // A drain-aborted upload is not a failure: close() resends its events.
        // A failed heartbeat is not fatal either; the next one may get through.
        if (!this.draining && batch.length > 0) this.stop("failed");
      } finally {
        this.inFlight -= 1;
        this.lastActivity = Date.now();
        this.armHeartbeat();
        settled();
      }
    });
  }

  /** (Re)starts the heartbeat countdown from the last settled upload. */
  private armHeartbeat(): void {
    this.stopHeartbeat();
    if (this.heartbeatMs <= 0 || this.stopped || this.draining) return;
    const delay = Math.max(0, this.lastActivity + this.heartbeatMs - Date.now());
    this.heartbeat = setTimeout(() => this.beat(), delay);
    this.heartbeat.unref();
  }

  /** Skipped while a batch is queued or uploading: its completion re-arms. */
  private beat(): void {
    this.heartbeat = null;
    if (this.stopped || this.draining || this.inFlight > 0 || this.pending.length > 0) return;
    this.enqueue([]);
  }

  private clearFlushTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private stopHeartbeat(): void {
    if (this.heartbeat) {
      clearTimeout(this.heartbeat);
      this.heartbeat = null;
    }
  }

  private markStopped(reason: "cancelled" | "failed"): void {
    this.stopped = true;
    this.stopReason = reason;
    this.stopHeartbeat();
  }

  private stop(reason: "cancelled" | "failed"): void {
    if (this.stopped) return;
    this.markStopped(reason);
    this.onStop();
  }
}

function errorBody(code: string, message: string): Buffer {
  return Buffer.from(JSON.stringify({ error: { message, type: "tunnel_error", code } }));
}

/** Runs one job to completion. Never throws; the outcome says what happened. */
export async function runJob(job: TunnelJob, options: JobRunnerOptions): Promise<JobOutcome> {
  const fetchImpl = options.fetchImpl ?? localFetch;
  const local = new AbortController();
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  // Cancel the body reader too: a pending read() must end even if the fetch
  // implementation does not tie the body stream to the abort signal.
  const abortSource = () => {
    local.abort();
    void reader?.cancel().catch(() => undefined);
  };
  const sink = new EventSink(
    job.id,
    options.postEvents,
    abortSource,
    options.flushIntervalMs ?? 25,
    options.maxBatchBytes ?? 64 * 1024,
    options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_MS,
  );
  const close = () => sink.close(options.drainSignal);
  const onShutdown = () => {
    sink.drain();
    abortSource();
  };
  options.signal?.addEventListener("abort", onShutdown, { once: true });
  const method = job.method.toUpperCase();

  try {
    if (options.signal?.aborted) onShutdown();
    const decision = checkJobTarget(method, job.path);
    if (!decision.allowed) {
      options.log?.(`[tunnel] rejected job ${job.id}: ${decision.reason}`);
      sink.push({ type: "head", status: 403, headers: { "content-type": "application/json" } });
      sink.push({ type: "chunk", data_base64: errorBody("tunnel_route_forbidden", decision.reason).toString("base64") });
      sink.push({ type: "end" });
      await close();
      return sink.stopReason ?? "rejected";
    }

    const hasBody = method !== "GET" && method !== "DELETE" && job.body_base64 !== undefined;
    let response: Response;
    try {
      response = await fetchImpl(`${options.localBase}${decision.pathname}${decision.search}`, {
        method,
        headers: sanitizeRequestHeaders(job.headers),
        body: hasBody ? Buffer.from(job.body_base64 as string, "base64") : undefined,
        redirect: "manual",
        signal: local.signal,
      });
    } catch (err) {
      return await finishWithError(sink, options, close, err);
    }

    sink.push({ type: "head", status: response.status, headers: sanitizeResponseHeaders(response.headers) });
    if (response.body) {
      reader = response.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            sink.push({ type: "chunk", data_base64: Buffer.from(value).toString("base64") });
            await sink.backpressure();
          }
          if (sink.stopReason) break;
        }
        // A cancel/stop aborts the source, and an aborted stream may end as
        // done rather than reject; it is not a complete response either way.
        if (local.signal.aborted) throw local.signal.reason;
      } catch (err) {
        return await finishWithError(sink, options, close, err);
      } finally {
        await reader.cancel().catch(() => undefined);
      }
    }
    sink.push({ type: "end" });
    await close();
    return sink.stopReason ?? "completed";
  } finally {
    options.signal?.removeEventListener("abort", onShutdown);
  }
}

async function finishWithError(
  sink: EventSink,
  options: JobRunnerOptions,
  close: () => Promise<void>,
  err: unknown,
): Promise<JobOutcome> {
  if (sink.stopReason) {
    await close();
    return sink.stopReason;
  }
  const message = options.signal?.aborted
    ? "gateway shutting down"
    : `local request failed: ${(err as Error)?.message ?? String(err)}`;
  sink.push({ type: "error", message });
  await close();
  return sink.stopReason ?? (options.signal?.aborted ? "cancelled" : "failed");
}
