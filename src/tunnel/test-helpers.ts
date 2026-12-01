import http from "http";
import type { AddressInfo } from "net";

/** Starts a throwaway HTTP server on an ephemeral loopback port. */
export async function listen(handler: http.RequestListener): Promise<{ url: string; server: http.Server; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    server,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export async function readBody(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

/** The local proxy stand-in used by the relay tests. */
export function localApp(state: { streamClosed?: boolean } = {}): http.RequestListener {
  return async (req, res) => {
    const body = await readBody(req);
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json", "set-cookie": "a=b", connection: "close" });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }
    if (req.url === "/v1/chat/completions") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ method: req.method, headers: req.headers, body: body.toString() }));
      return;
    }
    if (req.url === "/v1/models") {
      // An SSE-like stream emitted in several writes.
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (let i = 0; i < 3; i++) {
        res.write(`data: ${i}\n\n`);
        await new Promise((r) => setTimeout(r, 5));
      }
      res.end("data: [DONE]\n\n");
      return;
    }
    if (req.url === "/health/ready") {
      // Never finishes on its own: used to prove cancellation reaches the source.
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: first\n\n");
      const tick = setInterval(() => res.write(": keepalive\n\n"), 5);
      res.on("close", () => {
        clearInterval(tick);
        state.streamClosed = true;
      });
      return;
    }
    if (req.url?.startsWith("/v1/auth/")) {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  };
}

export function decodeChunks(events: Array<{ type: string; data_base64?: string }>): string {
  return events
    .filter((e) => e.type === "chunk")
    .map((e) => Buffer.from(e.data_base64 as string, "base64").toString())
    .join("");
}
