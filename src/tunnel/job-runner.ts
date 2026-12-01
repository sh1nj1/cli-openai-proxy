/**
 * Replays one relayed HTTP request against the local proxy and streams the
 * response back to Collavre as ordered events.
 *
 * The relay is deliberately protocol-agnostic: a job is an HTTP request, the
 * result is an HTTP response. Every route keeps its own auth, validation and
 * streaming behaviour, so nothing behind this layer knows it is tunnelled.
 */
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
export type PostEvents = (jobId: string, events: TunnelEvent[]) => Promise<PostResult>;

export type JobOutcome = "completed" | "rejected" | "cancelled" | "failed";

export interface JobRunnerOptions {
  localBase: string;
  allowAdmin: boolean;
  postEvents: PostEvents;
  /** Aborted when the proxy shuts down. */
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  flushIntervalMs?: number;
  maxBatchBytes?: number;
  log?: (message: string) => void;
}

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
 */
export class EventSink {
  private seq = 0;
  private pending: TunnelEvent[] = [];
  private pendingBytes = 0;
  private unsentBytes = 0;
  private chain: Promise<void> = Promise.resolve();
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  /** Set once Collavre cancels the job or an upload ultimately fails. */
  stopReason: "cancelled" | "failed" | null = null;

  constructor(
    private readonly jobId: string,
    private readonly postEvents: PostEvents,
    private readonly onStop: () => void,
    private readonly flushIntervalMs: number,
    private readonly maxBatchBytes: number,
  ) {}

  push(event: UnsequencedEvent): void {
    if (this.stopped) return;
    const sequenced = { ...event, seq: this.seq++ } as TunnelEvent;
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
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.pending.length === 0) return;
    const batch = this.pending;
    const batchBytes = this.pendingBytes;
    this.pending = [];
    this.pendingBytes = 0;
    this.chain = this.chain.then(async () => {
      if (this.stopped) return;
      try {
        const result = await this.postEvents(this.jobId, batch);
        if (result === "cancelled") this.stop("cancelled");
      } catch {
        this.stop("failed");
      } finally {
        this.unsentBytes -= batchBytes;
      }
    });
  }

  async close(): Promise<void> {
    this.flush();
    await this.chain;
  }

  private stop(reason: "cancelled" | "failed"): void {
    if (this.stopped) return;
    this.stopped = true;
    this.stopReason = reason;
    this.onStop();
  }
}

function errorBody(code: string, message: string): Buffer {
  return Buffer.from(JSON.stringify({ error: { message, type: "tunnel_error", code } }));
}

/** Runs one job to completion. Never throws; the outcome says what happened. */
export async function runJob(job: TunnelJob, options: JobRunnerOptions): Promise<JobOutcome> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const local = new AbortController();
  const onShutdown = () => local.abort();
  options.signal?.addEventListener("abort", onShutdown, { once: true });
  const sink = new EventSink(
    job.id,
    options.postEvents,
    () => local.abort(),
    options.flushIntervalMs ?? 25,
    options.maxBatchBytes ?? 64 * 1024,
  );
  const method = job.method.toUpperCase();

  try {
    if (options.signal?.aborted) local.abort();
    const decision = checkJobTarget(method, job.path, options.allowAdmin);
    if (!decision.allowed) {
      options.log?.(`[tunnel] rejected job ${job.id}: ${decision.reason}`);
      sink.push({ type: "head", status: 403, headers: { "content-type": "application/json" } });
      sink.push({ type: "chunk", data_base64: errorBody("tunnel_route_forbidden", decision.reason).toString("base64") });
      sink.push({ type: "end" });
      await sink.close();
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
      return await finishWithError(sink, options, err);
    }

    sink.push({ type: "head", status: response.status, headers: sanitizeResponseHeaders(response.headers) });
    if (response.body) {
      const reader = response.body.getReader();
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
      } catch (err) {
        return await finishWithError(sink, options, err);
      } finally {
        await reader.cancel().catch(() => undefined);
      }
    }
    if (sink.stopReason) {
      await sink.close();
      return sink.stopReason;
    }
    sink.push({ type: "end" });
    await sink.close();
    return sink.stopReason ?? "completed";
  } finally {
    options.signal?.removeEventListener("abort", onShutdown);
  }
}

async function finishWithError(sink: EventSink, options: JobRunnerOptions, err: unknown): Promise<JobOutcome> {
  if (sink.stopReason) {
    await sink.close();
    return sink.stopReason;
  }
  const message = options.signal?.aborted
    ? "gateway shutting down"
    : `local request failed: ${(err as Error)?.message ?? String(err)}`;
  sink.push({ type: "error", message });
  await sink.close();
  return sink.stopReason ?? (options.signal?.aborted ? "cancelled" : "failed");
}
