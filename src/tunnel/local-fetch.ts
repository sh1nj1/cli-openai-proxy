/**
 * fetch() for the loopback replay, built on node:http.
 *
 * Global fetch (undici) gives up after 300s without response headers or
 * between body chunks. A non-streaming completion sends nothing until the CLI
 * finishes, so that limit would abort — and, via the route's close handler,
 * kill — any run longer than five minutes. The proxy's own TIMEOUT and
 * Collavre's cancellation (heartbeat 410) are the deadlines that should apply,
 * so this transport has none of its own.
 */
import http from "http";
import { Readable } from "stream";

// Statuses whose Response must not carry a body (fetch spec "null body status").
const NULL_BODY_STATUS = new Set([204, 205, 304]);

export const localFetch: typeof fetch = (input, init = {}) =>
  new Promise<Response>((resolve, reject) => {
    const { signal } = init;
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const req = http.request(String(input), {
      method: init.method ?? "GET",
      headers: init.headers as http.OutgoingHttpHeaders | undefined,
      signal: signal ?? undefined,
    });
    req.once("error", reject);
    req.once("response", (res) => {
      const headers = new Headers();
      for (const [name, value] of Object.entries(res.headers)) {
        for (const v of ([] as string[]).concat(value ?? [])) headers.append(name, v);
      }
      const status = res.statusCode as number;
      const nullBody = NULL_BODY_STATUS.has(status);
      if (nullBody) res.resume();
      resolve(
        new Response(nullBody ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>), {
          status,
          statusText: res.statusMessage,
          headers,
        }),
      );
    });
    req.end(init.body as Buffer | undefined);
  });
