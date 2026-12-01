import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { homedir, hostname } from "os";
import path from "path";
import { localTargetUrl, normalizeCollavreUrl, readTunnelConfig } from "./config.js";

describe("normalizeCollavreUrl", () => {
  it("accepts https and strips trailing slash, query and fragment", () => {
    assert.equal(normalizeCollavreUrl(" https://collavre.example.com/base/?x=1#y "), "https://collavre.example.com/base");
  });

  it("refuses plain http to a non-loopback host", () => {
    assert.throws(() => normalizeCollavreUrl("http://collavre.example.com"), /must use https/);
  });

  it("allows plain http to loopback and with the explicit opt-in", () => {
    assert.equal(normalizeCollavreUrl("http://localhost:3000"), "http://localhost:3000");
    assert.equal(normalizeCollavreUrl("http://127.0.0.1:3000/"), "http://127.0.0.1:3000");
    assert.equal(normalizeCollavreUrl("http://[::1]:3000"), "http://[::1]:3000");
    assert.equal(normalizeCollavreUrl("http://collavre.internal", true), "http://collavre.internal");
  });

  it("rejects unparseable, non-http and credential-bearing URLs", () => {
    assert.throws(() => normalizeCollavreUrl("not a url"), /not a valid URL/);
    assert.throws(() => normalizeCollavreUrl("ftp://collavre.example.com"), /must be http/);
    assert.throws(() => normalizeCollavreUrl("https://u:p@collavre.example.com"), /must not embed credentials/);
  });
});

describe("readTunnelConfig", () => {
  it("is disabled without COLLAVRE_URL", () => {
    assert.equal(readTunnelConfig({}, {}), null);
    assert.equal(readTunnelConfig({ COLLAVRE_URL: "  " }, {}), null);
  });

  it("applies defaults", () => {
    const config = readTunnelConfig({ COLLAVRE_URL: "https://c.example.com" }, { registrationToken: " reg " });
    assert.deepEqual(config, {
      collavreUrl: "https://c.example.com",
      gatewayToken: undefined,
      registrationToken: "reg",
      credentialFile: path.join(homedir(), ".cli-openai-proxy", "tunnel-credential.json"),
      name: hostname(),
      maxConcurrency: 4,
      allowAdmin: true,
      pollWaitSeconds: 25,
    });
  });

  it("reads overrides and clamps numbers", () => {
    const config = readTunnelConfig(
      {
        COLLAVRE_URL: "http://c.internal",
        TUNNEL_ALLOW_INSECURE: "yes",
        TUNNEL_CREDENTIAL_FILE: "/tmp/cred.json",
        TUNNEL_NAME: "office-1",
        TUNNEL_MAX_CONCURRENCY: "1000",
        TUNNEL_ALLOW_ADMIN: "false",
        TUNNEL_POLL_WAIT_SECONDS: "5",
      },
      { gatewayToken: "tok", registrationToken: "" },
    );
    assert.equal(config?.collavreUrl, "http://c.internal");
    assert.equal(config?.gatewayToken, "tok");
    assert.equal(config?.registrationToken, undefined);
    assert.equal(config?.credentialFile, "/tmp/cred.json");
    assert.equal(config?.name, "office-1");
    assert.equal(config?.maxConcurrency, 64);
    assert.equal(config?.allowAdmin, false);
    assert.equal(config?.pollWaitSeconds, 5);
  });

  it("falls back on invalid numbers", () => {
    const config = readTunnelConfig(
      { COLLAVRE_URL: "https://c.example.com", TUNNEL_MAX_CONCURRENCY: "zero", TUNNEL_POLL_WAIT_SECONDS: "-1" },
      {},
    );
    assert.equal(config?.maxConcurrency, 4);
    assert.equal(config?.pollWaitSeconds, 25);
  });
});

describe("localTargetUrl", () => {
  it("maps wildcard binds to loopback and brackets IPv6", () => {
    assert.equal(localTargetUrl("0.0.0.0", 1), "http://127.0.0.1:1");
    assert.equal(localTargetUrl("", 2), "http://127.0.0.1:2");
    assert.equal(localTargetUrl("::", 3), "http://[::1]:3");
    assert.equal(localTargetUrl("[::]", 3), "http://[::1]:3");
    assert.equal(localTargetUrl("fe80::1", 4), "http://[fe80::1]:4");
    assert.equal(localTargetUrl("[fe80::1]", 4), "http://[fe80::1]:4");
    assert.equal(localTargetUrl("10.0.0.5", 5), "http://10.0.0.5:5");
  });
});
