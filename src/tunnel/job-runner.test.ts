import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import {
  EventSink,
  isValidJob,
  runJob,
  sanitizeRequestHeaders,
  sanitizeResponseHeaders,
  type TunnelEvent,
} from "./job-runner.js";
import { decodeChunks, listen, localApp } from "./test-helpers.js";

function recorder(result: (events: TunnelEvent[]) => "ok" | "cancelled" | Error = () => "ok") {
  const events: TunnelEvent[] = [];
  let batches = 0;
  return {
    events,
    get batches() {
      return batches;
    },
    post: async (_id: string, batch: TunnelEvent[], _signal?: AbortSignal) => {
      batches += 1;
      const r = result(batch);
      if (r instanceof Error) throw r;
      events.push(...batch);
      return r;
    },
  };
}

describe("isValidJob", () => {
  it("accepts a well-formed job and rejects malformed ones", () => {
    assert.equal(isValidJob({ id: "j-1", method: "GET", path: "/health" }), true);
    assert.equal(isValidJob({ id: "j-1", method: "POST", path: "/x", headers: {}, body_base64: "" }), true);
    for (const bad of [
      null,
      "job",
      { id: "../x", method: "GET", path: "/" },
      { id: "j", method: 1, path: "/" },
      { id: "j", method: "GET", path: "/", headers: null },
      { id: "j", method: "GET", path: "/", body_base64: 3 },
    ]) {
      assert.equal(isValidJob(bad), false, JSON.stringify(bad));
    }
  });
});

describe("header sanitizing", () => {
  it("drops hop-by-hop, forwarding and malformed request headers", () => {
    assert.deepEqual(
      sanitizeRequestHeaders({
        Authorization: "Bearer k",
        "X-CLI-Proxy-User-Key": "u",
        Host: "evil",
        Connection: "upgrade",
        "Content-Length": "9",
        "X-Forwarded-For": "1.2.3.4",
        "X-Bad": "a\r\nInjected: 1",
        "bad name": "x",
        "X-Num": 5,
      }),
      { authorization: "Bearer k", "x-cli-proxy-user-key": "u" },
    );
    assert.deepEqual(sanitizeRequestHeaders(), {});
  });

  it("drops connection-scoped and cookie response headers", () => {
    const h = new Headers({ "Content-Type": "text/plain", "Set-Cookie": "a=b", "Content-Length": "3", "X-Ok": "1" });
    assert.deepEqual(sanitizeResponseHeaders(h), { "content-type": "text/plain", "x-ok": "1" });
  });
});

describe("runJob", () => {
  const state: { streamClosed?: boolean } = {};
  let local: Awaited<ReturnType<typeof listen>>;
  before(async () => {
    local = await listen(localApp(state));
  });
  after(async () => {
    await local.close();
  });

  it("replays a request with body and headers and returns head, body and end in order", async () => {
    const rec = recorder();
    const outcome = await runJob(
      {
        id: "j1",
        method: "post",
        path: "/v1/chat/completions",
        headers: { Authorization: "Bearer k", Host: "evil", "Content-Type": "application/json" },
        body_base64: Buffer.from('{"hi":1}').toString("base64"),
      },
      { localBase: local.url, postEvents: rec.post },
    );
    assert.equal(outcome, "completed");
    assert.deepEqual(rec.events.map((e) => e.seq), rec.events.map((_, i) => i));
    assert.equal(rec.events[0].type, "head");
    assert.equal((rec.events[0] as { status: number }).status, 200);
    assert.equal(rec.events.at(-1)?.type, "end");
    const echoed = JSON.parse(decodeChunks(rec.events));
    assert.equal(echoed.method, "POST");
    assert.equal(echoed.body, '{"hi":1}');
    assert.equal(echoed.headers.authorization, "Bearer k");
    assert.notEqual(echoed.headers.host, "evil");
  });

  it("ignores a body on GET and strips response cookies", async () => {
    const rec = recorder();
    const outcome = await runJob(
      { id: "j2", method: "GET", path: "/health", body_base64: "eA==" },
      { localBase: local.url, postEvents: rec.post },
    );
    assert.equal(outcome, "completed");
    const head = rec.events[0] as { headers: Record<string, string> };
    assert.equal(head.headers["set-cookie"], undefined);
    assert.equal(head.headers.connection, undefined);
    assert.equal(decodeChunks(rec.events), '{"status":"ok"}');
  });

  it("streams a multi-write response, batching chunks", async () => {
    const rec = recorder();
    const outcome = await runJob(
      { id: "j3", method: "GET", path: "/v1/models" },
      { localBase: local.url, postEvents: rec.post, flushIntervalMs: 1, maxBatchBytes: 8 },
    );
    assert.equal(outcome, "completed");
    assert.equal(decodeChunks(rec.events), "data: 0\n\ndata: 1\n\ndata: 2\n\ndata: [DONE]\n\n");
  });

  it("handles an empty-body response", async () => {
    const rec = recorder();
    const outcome = await runJob(
      { id: "j4", method: "DELETE", path: "/v1/auth/claude/sessions/s1" },
      { localBase: local.url, postEvents: rec.post },
    );
    assert.equal(outcome, "completed");
    assert.deepEqual(rec.events.map((e) => e.type), ["head", "end"]);
  });

  it("answers a forbidden route with a 403 without touching the local server", async () => {
    const rec = recorder();
    let fetched = false;
    const outcome = await runJob(
      { id: "j5", method: "GET", path: "/v1/usage" },
      {
        localBase: local.url,
        postEvents: rec.post,
        fetchImpl: (async () => {
          fetched = true;
          throw new Error("unexpected");
        }) as typeof fetch,
      },
    );
    assert.equal(outcome, "rejected");
    assert.equal(fetched, false);
    assert.equal((rec.events[0] as { status: number }).status, 403);
    assert.match(decodeChunks(rec.events), /tunnel_route_forbidden/);
  });

  it("reports a forbidden route as cancelled when Collavre already dropped it", async () => {
    const rec = recorder(() => "cancelled");
    const outcome = await runJob(
      { id: "j5b", method: "GET", path: "/nope" },
      { localBase: local.url, postEvents: rec.post },
    );
    assert.equal(outcome, "cancelled");
  });

  it("reports an unreachable local server as an error event", async () => {
    const rec = recorder();
    const outcome = await runJob(
      { id: "j6", method: "GET", path: "/health" },
      { localBase: "http://127.0.0.1:1", postEvents: rec.post },
    );
    assert.equal(outcome, "failed");
    assert.deepEqual(rec.events.map((e) => e.type), ["error"]);
    assert.match((rec.events[0] as { message: string }).message, /local request failed/);
  });

  it("aborts the local request when Collavre cancels mid-stream", async () => {
    state.streamClosed = false;
    let calls = 0;
    const rec = recorder(() => (++calls >= 2 ? "cancelled" : "ok"));
    const outcome = await runJob(
      { id: "j7", method: "GET", path: "/health/ready" },
      { localBase: local.url, postEvents: rec.post, flushIntervalMs: 1 },
    );
    assert.equal(outcome, "cancelled");
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(state.streamClosed, true);
  });

  it("stops as failed when an upload ultimately fails", async () => {
    const rec = recorder(() => new Error("network"));
    const outcome = await runJob(
      { id: "j8", method: "GET", path: "/health/ready" },
      { localBase: local.url, postEvents: rec.post, flushIntervalMs: 1 },
    );
    assert.equal(outcome, "failed");
  });

  it("tells Collavre the gateway is shutting down when aborted mid-stream", async () => {
    const shutdown = new AbortController();
    const rec = recorder((batch) => {
      if (batch.some((e) => e.type === "chunk")) shutdown.abort();
      return "ok";
    });
    const outcome = await runJob(
      { id: "j9", method: "GET", path: "/health/ready" },
      { localBase: local.url, postEvents: rec.post, signal: shutdown.signal, flushIntervalMs: 1 },
    );
    assert.equal(outcome, "cancelled");
    const last = rec.events.at(-1) as { type: string; message: string };
    assert.equal(last.type, "error");
    assert.equal(last.message, "gateway shutting down");
  });

  it("does not start a request when already shut down", async () => {
    const shutdown = new AbortController();
    shutdown.abort();
    const rec = recorder();
    const outcome = await runJob(
      { id: "j10", method: "GET", path: "/health" },
      { localBase: local.url, postEvents: rec.post, signal: shutdown.signal, log: () => undefined },
    );
    assert.equal(outcome, "cancelled");
    assert.equal((rec.events[0] as { message: string }).message, "gateway shutting down");
  });

  it("reports a cancel that arrives while the local error is reported", async () => {
    const rec = recorder(() => "cancelled");
    const outcome = await runJob(
      { id: "j11", method: "GET", path: "/health" },
      { localBase: "http://127.0.0.1:1", postEvents: rec.post },
    );
    assert.equal(outcome, "cancelled");
  });

  it("finishes a source that errors mid-body with an error event", async () => {
    const rec = recorder();
    const fetchImpl = (async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("partial"));
            controller.error(new Error("boom"));
          },
        }),
        { status: 200 },
      )) as typeof fetch;
    const outcome = await runJob(
      { id: "j12", method: "GET", path: "/health" },
      { localBase: local.url, postEvents: rec.post, fetchImpl },
    );
    assert.equal(outcome, "failed");
    assert.equal(rec.events.at(-1)?.type, "error");
  });

  it("reports cancellation when the stream ends right after Collavre cancels", async () => {
    let calls = 0;
    const rec = recorder(() => (++calls >= 1 ? "cancelled" : "ok"));
    const fetchImpl = (async () =>
      new Response(
        new ReadableStream({
          async pull(controller) {
            await new Promise((r) => setTimeout(r, 5));
            controller.close();
          },
        }),
        { status: 200 },
      )) as typeof fetch;
    const outcome = await runJob(
      { id: "j13", method: "GET", path: "/health" },
      { localBase: local.url, postEvents: rec.post, fetchImpl },
    );
    assert.equal(outcome, "cancelled");
  });
});

describe("runJob: silent jobs and shutdown drain", () => {
  const base = "http://127.0.0.1:9";
  /** A local request that never answers until it is aborted. */
  const hangingFetch = (seen: { aborted?: boolean }) =>
    ((_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          seen.aborted = true;
          reject(new Error("aborted"));
        });
      })) as typeof fetch;

  it("delivers a cancel to a job still waiting for response headers via heartbeat", async () => {
    const seen: { aborted?: boolean } = {};
    const rec = recorder((batch) => (batch.length === 0 ? "cancelled" : "ok"));
    const outcome = await runJob(
      { id: "h1", method: "POST", path: "/v1/chat/completions", body_base64: "" },
      { localBase: base, postEvents: rec.post, fetchImpl: hangingFetch(seen), heartbeatIntervalMs: 5 },
    );
    assert.equal(outcome, "cancelled");
    assert.equal(seen.aborted, true);
    assert.deepEqual(rec.events, []);
  });

  it("delivers a cancel to a stream that stops producing output", async () => {
    let streamCancelled = false;
    const fetchImpl = (async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("first"));
          },
          cancel() {
            streamCancelled = true;
          },
        }),
        { status: 200 },
      )) as typeof fetch;
    let sawChunk = false;
    const rec = recorder((batch) => {
      if (batch.some((e) => e.type === "chunk")) sawChunk = true;
      return batch.length === 0 && sawChunk ? "cancelled" : "ok";
    });
    const outcome = await runJob(
      { id: "h2", method: "GET", path: "/health" },
      { localBase: base, postEvents: rec.post, fetchImpl, flushIntervalMs: 1, heartbeatIntervalMs: 5 },
    );
    assert.equal(outcome, "cancelled");
    assert.equal(streamCancelled, true);
  });

  it("keeps running when a heartbeat upload fails", async () => {
    const fetchImpl = (async () => {
      await new Promise((r) => setTimeout(r, 40));
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    let beats = 0;
    const rec = recorder((batch) => (batch.length === 0 ? (beats++, new Error("network")) : "ok"));
    const outcome = await runJob(
      { id: "h3", method: "GET", path: "/health" },
      { localBase: base, postEvents: rec.post, fetchImpl, heartbeatIntervalMs: 5 },
    );
    assert.equal(outcome, "completed");
    assert.ok(beats >= 1);
    assert.equal(decodeChunks(rec.events), "ok");
  });

  it("sends the terminal error without waiting behind a stuck upload on shutdown", async () => {
    const shutdown = new AbortController();
    const batches: TunnelEvent[][] = [];
    const post = async (_id: string, batch: TunnelEvent[], signal?: AbortSignal) => {
      batches.push(batch);
      if (batches.length === 1) {
        // The head upload hangs (retrying) until the drain aborts it.
        setTimeout(() => shutdown.abort(), 5);
        await new Promise<void>((_r, reject) => signal?.addEventListener("abort", () => reject(new Error("aborted"))));
      }
      return "ok" as const;
    };
    const started = Date.now();
    const outcome = await runJob(
      { id: "d1", method: "GET", path: "/health/ready" },
      { localBase: drainLocal.url, postEvents: post, signal: shutdown.signal, flushIntervalMs: 1 },
    );
    assert.equal(outcome, "cancelled");
    assert.ok(Date.now() - started < 1000);
    const final = batches.at(-1) as TunnelEvent[];
    // The final batch restarts at the first unacknowledged seq, so nothing is lost.
    assert.equal(final[0].seq, 0);
    assert.equal(final[0].type, "head");
    assert.deepEqual(final.map((e) => e.seq), final.map((_, i) => i));
    assert.deepEqual(final.at(-1), { seq: final.length - 1, type: "error", message: "gateway shutting down" });
  });

  it("resends an unacknowledged end when shutdown interrupts its upload", async () => {
    const shutdown = new AbortController();
    const batches: TunnelEvent[][] = [];
    const post = async (_id: string, batch: TunnelEvent[], signal?: AbortSignal) => {
      batches.push(batch);
      if (batch.some((e) => e.type === "end") && batches.length < 10 && !shutdown.signal.aborted) {
        shutdown.abort();
        if (signal?.aborted) throw new Error("aborted");
      }
      return "ok" as const;
    };
    const outcome = await runJob(
      { id: "d2", method: "GET", path: "/health" },
      { localBase: drainLocal.url, postEvents: post, signal: shutdown.signal, flushIntervalMs: 1 },
    );
    assert.equal(outcome, "completed");
    // The interrupted batch is resent as-is (Collavre dedups by seq).
    assert.equal(batches.at(-1)?.at(-1)?.type, "end");
    assert.deepEqual(batches.at(-1), batches.at(-2));
  });

  it("reports the final upload's verdict after shutdown", async () => {
    const shutdown = new AbortController();
    shutdown.abort();
    const cancelled = recorder(() => "cancelled");
    assert.equal(
      await runJob(
        { id: "d3", method: "GET", path: "/health" },
        { localBase: base, postEvents: cancelled.post, signal: shutdown.signal },
      ),
      "cancelled",
    );
    const drain = new AbortController();
    drain.abort();
    const failing = async (_id: string, _batch: TunnelEvent[], signal?: AbortSignal) => {
      if (signal?.aborted) throw new Error("grace period over");
      return "ok" as const;
    };
    assert.equal(
      await runJob(
        { id: "d4", method: "GET", path: "/health" },
        { localBase: base, postEvents: failing, signal: shutdown.signal, drainSignal: drain.signal },
      ),
      "failed",
    );
  });

  let drainLocal: Awaited<ReturnType<typeof listen>>;
  before(async () => {
    drainLocal = await listen(localApp());
  });
  after(async () => {
    await drainLocal.close();
  });
});

describe("EventSink", () => {
  it("applies backpressure until the backlog drains and ignores pushes after stop", async () => {
    const posted: TunnelEvent[][] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let stopped = 0;
    const sink = new EventSink(
      "j",
      async (_id, batch) => {
        await gate;
        posted.push(batch);
        return posted.length === 1 ? "ok" : "cancelled";
      },
      () => stopped++,
      1000,
      4,
    );
    for (let i = 0; i < 5; i++) sink.push({ type: "chunk", data_base64: "AAAAAAAA" });
    let drained = false;
    const bp = sink.backpressure().then(() => (drained = true));
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(drained, false);
    release();
    await bp;
    await sink.close();
    assert.equal(stopped, 1);
    assert.equal(sink.stopReason, "cancelled");
    sink.push({ type: "end" });
    await sink.close();
    assert.equal(posted.flat().some((e) => e.type === "end"), false);
    await sink.backpressure();
  });

  it("drops batches queued behind a cancellation", async () => {
    const posted: TunnelEvent[][] = [];
    const sink = new EventSink(
      "j",
      async (_id, batch) => {
        posted.push(batch);
        return "cancelled";
      },
      () => undefined,
      1000,
      1,
    );
    sink.push({ type: "chunk", data_base64: "AA" });
    sink.push({ type: "chunk", data_base64: "AA" });
    await sink.close();
    assert.equal(posted.length, 1);
  });

  it("sends heartbeats only while idle and stops them on close", async () => {
    const posted: TunnelEvent[][] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const sink = new EventSink(
      "j",
      async (_id, batch) => {
        posted.push(batch);
        if (batch.length > 0) await gate;
        return "ok";
      },
      () => undefined,
      1000,
      1_000_000,
      5,
    );
    // A buffered chunk and then an in-flight upload both suppress heartbeats.
    sink.push({ type: "chunk", data_base64: "AA" });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(posted.length, 0);
    sink.flush();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(posted.length, 1);
    release();
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(posted.slice(1).every((b) => b.length === 0) && posted.length > 1);
    await sink.close();
    const count = posted.length;
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(posted.length, count);
  });

  it("times the heartbeat from the last settled upload, not a fixed tick", async () => {
    const posted: Array<{ at: number; size: number }> = [];
    const started = Date.now();
    const sink = new EventSink(
      "j",
      async (_id, batch) => {
        posted.push({ at: Date.now() - started, size: batch.length });
        return "ok";
      },
      () => undefined,
      1,
      1_000_000,
      100,
    );
    // An upload 60 ms in moves the next heartbeat to ~160 ms. A fixed 100 ms
    // tick would skip at 100 ms (too recent) and only beat at ~200 ms.
    await new Promise((r) => setTimeout(r, 60));
    sink.push({ type: "chunk", data_base64: "AA" });
    await new Promise((r) => setTimeout(r, 140));
    await sink.close();
    const beats = posted.filter((p) => p.size === 0);
    assert.equal(posted[0]?.size, 1);
    assert.equal(beats.length, 1);
    assert.ok(beats[0].at >= 150 && beats[0].at < 195, `heartbeat at ${beats[0].at} ms`);
  });

  it("drain is idempotent and keeps later events for the final batch", async () => {
    const posted: TunnelEvent[][] = [];
    const sink = new EventSink(
      "j",
      async (_id, batch) => {
        posted.push(batch);
        return "ok";
      },
      () => undefined,
      1000,
      1_000_000,
    );
    sink.push({ type: "chunk", data_base64: "AA" });
    sink.drain();
    sink.drain();
    assert.equal(sink.draining, true);
    sink.push({ type: "error", message: "bye" });
    await sink.backpressure();
    await sink.close();
    assert.deepEqual(posted, [[{ seq: 0, type: "chunk", data_base64: "AA" }, { seq: 1, type: "error", message: "bye" }]]);
  });
});
