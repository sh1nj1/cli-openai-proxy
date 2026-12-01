import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { checkJobTarget } from "./path-policy.js";

describe("checkJobTarget", () => {
  it("allows the public routes Collavre drives, keeping the query", () => {
    for (const p of ["/health", "/health/ready", "/v1/models", "/v1/chat/completions"]) {
      assert.deepEqual(checkJobTarget("GET", p, false), { allowed: true, pathname: p, search: "" });
    }
    assert.deepEqual(checkJobTarget("GET", "/health/ready?x=1", false), {
      allowed: true,
      pathname: "/health/ready",
      search: "?x=1",
    });
  });

  it("gates admin routes on allowAdmin", () => {
    for (const p of ["/v1/auth/engines", "/v1/auth/claude/sessions/abc", "/v1/provision", "/v1/provision/items/skill/x/approve"]) {
      assert.equal(checkJobTarget("POST", p, true).allowed, true, p);
      const denied = checkJobTarget("POST", p, false);
      assert.equal(denied.allowed, false);
      assert.match((denied as { reason: string }).reason, /TUNNEL_ALLOW_ADMIN/);
    }
  });

  it("refuses unlisted routes and methods", () => {
    assert.match((checkJobTarget("GET", "/v1/usage", true) as { reason: string }).reason, /not relayed/);
    assert.match((checkJobTarget("GET", "/auth", true) as { reason: string }).reason, /not relayed/);
    assert.match((checkJobTarget("CONNECT", "/health", true) as { reason: string }).reason, /method/);
  });

  it("refuses targets that could escape normalization or the host", () => {
    for (const t of [
      "health",
      "//evil.example.com/health",
      "/v1/../auth",
      "/v1/./models",
      "/v1/auth/%2e%2e/x",
      "/v1%2fmodels",
      "/v1\\models",
      "/v1/models#frag",
      "/v1/ models",
    ]) {
      assert.equal(checkJobTarget("GET", t, true).allowed, false, t);
    }
    assert.equal(checkJobTarget("GET", 42 as unknown as string, true).allowed, false);
  });
});
