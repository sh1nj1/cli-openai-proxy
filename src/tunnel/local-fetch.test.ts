import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { localFetch } from "./local-fetch.js";
import { listen, readBody } from "./test-helpers.js";

describe("localFetch", () => {
  let local: Awaited<ReturnType<typeof listen>>;
  let closed = false;

  before(async () => {
    local = await listen(async (req, res) => {
      const body = await readBody(req);
      if (req.url === "/echo") {
        res.writeHead(201, { "content-type": "text/plain", "x-multi": ["a", "b"] });
        res.end(`${req.method} ${req.headers["x-test"]} ${body.toString()}`);
      } else if (req.url === "/empty") {
        res.writeHead(204, { "x-empty": "1" });
        res.end();
      } else if (req.url === "/late") {
        // Headers arrive only after a pause, like a non-streaming completion.
        setTimeout(() => res.end("done"), 30);
      } else {
        res.on("close", () => {
          closed = true;
        });
      }
    });
  });
  after(() => local.close());

  it("sends method, headers and body and exposes status, headers and body", async () => {
    const res = await localFetch(`${local.url}/echo`, {
      method: "POST",
      headers: { "x-test": "hi" },
      body: Buffer.from("payload"),
    });
    assert.equal(res.status, 201);
    assert.equal(res.headers.get("x-multi"), "a, b");
    assert.equal(await res.text(), "POST hi payload");
  });

  it("defaults to GET and waits for late response headers", async () => {
    const res = await localFetch(`${local.url}/late`);
    assert.equal(await res.text(), "done");
  });

  it("returns a bodiless Response for null-body statuses", async () => {
    const res = await localFetch(`${local.url}/empty`, { method: "DELETE" });
    assert.equal(res.status, 204);
    assert.equal(res.body, null);
    assert.equal(res.headers.get("x-empty"), "1");
  });

  it("aborts an in-flight request and closes the local connection", async () => {
    const controller = new AbortController();
    const pending = localFetch(`${local.url}/hang`, { signal: controller.signal });
    setTimeout(() => controller.abort(new Error("cancel")), 10);
    await assert.rejects(pending);
    for (let i = 0; i < 50 && !closed; i++) await new Promise((r) => setTimeout(r, 5));
    assert.equal(closed, true);
  });

  it("rejects immediately when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort(new Error("already"));
    await assert.rejects(localFetch(`${local.url}/echo`, { signal: controller.signal }), /already/);
  });

  it("rejects on connection errors", async () => {
    await assert.rejects(localFetch("http://127.0.0.1:1/"));
  });
});
