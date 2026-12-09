import { describe, it, before, after, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "fs/promises";
import { tmpdir } from "os";
import path from "path";
import type http from "http";
import { MAX_UPLOAD_ATTEMPT_MS, TunnelClient, TunnelConfigError, defaultSleep, uploadAttemptTimeoutMs } from "./client.js";
import type { TunnelConfig } from "./config.js";
import { saveCredential } from "./credential-store.js";
import type { TunnelEvent, TunnelJob } from "./job-runner.js";
import { prepareTunnelFromEnv, captureTunnelSecrets } from "./index.js";
import { resetCapturedProxySecrets, takeProxySecret } from "../config.js";
import { decodeChunks, listen, localApp, readBody } from "./test-helpers.js";

/** In-memory Collavre implementing the /gateway_tunnel contract. */
class FakeCollavre {
  queue: TunnelJob[] = [];
  events = new Map<string, TunnelEvent[]>();
  polls: Array<{ auth?: string; query: string; version?: string }> = [];
  registrations: unknown[] = [];
  pollStatus: number | null = null;
  registerStatus = 200;
  registerBody: unknown = { credential: "cred-1", gateway_id: 9 };
  eventStatus: (jobId: string, attempt: number) => number = () => 200;
  eventAttempts = new Map<string, number>();
  validCredentials = new Set(["cred-1", "env-token", "stored"]);
  configFetches: Array<string | undefined> = [];
  configStatus: number[] = [];
  configBody: unknown = { admin_key: "adm", completion_key: "cmp", identity_secret: null, workspace_mode: "shared", provisioning: true };
  private waiters: Array<() => void> = [];

  enqueue(job: TunnelJob): void {
    this.queue.push(job);
    this.waiters.splice(0).forEach((w) => w());
  }

  async waitFor(predicate: () => boolean, ms = 2000): Promise<void> {
    const deadline = Date.now() + ms;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error("timed out waiting");
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  handler: http.RequestListener = async (req, res) => {
    const body = await readBody(req);
    const url = new URL(req.url ?? "/", "http://x");
    const auth = req.headers.authorization?.replace(/^Bearer /, "");
    if (url.pathname === "/gateway_tunnel/register") {
      this.registrations.push(JSON.parse(body.toString()));
      res.writeHead(this.registerStatus, { "content-type": "application/json" });
      res.end(JSON.stringify(this.registerBody));
      return;
    }
    if (url.pathname === "/gateway_tunnel/config") {
      this.configFetches.push(auth);
      const status = this.configStatus.shift() ?? (auth && this.validCredentials.has(auth) ? 200 : 401);
      res.writeHead(status, { "content-type": "application/json" });
      res.end(status === 200 ? JSON.stringify(this.configBody) : "{}");
      return;
    }
    if (url.pathname === "/gateway_tunnel/jobs") {
      this.polls.push({ auth, query: url.search, version: req.headers["x-gateway-version"] as string });
      if (this.pollStatus) {
        res.writeHead(this.pollStatus);
        res.end();
        return;
      }
      if (!auth || !this.validCredentials.has(auth)) {
        res.writeHead(401);
        res.end();
        return;
      }
      if (this.queue.length === 0) {
        await new Promise<void>((resolve) => {
          this.waiters.push(resolve);
          setTimeout(resolve, 50);
        });
      }
      const capacity = Number(url.searchParams.get("capacity"));
      const jobs = this.queue.splice(0, capacity);
      if (jobs.length === 0) {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jobs }));
      return;
    }
    const match = url.pathname.match(/^\/gateway_tunnel\/jobs\/([^/]+)\/events$/);
    if (match) {
      const id = decodeURIComponent(match[1]);
      const attempt = (this.eventAttempts.get(id) ?? 0) + 1;
      this.eventAttempts.set(id, attempt);
      const status = this.eventStatus(id, attempt);
      if (status === 200) {
        const list = this.events.get(id) ?? [];
        list.push(...(JSON.parse(body.toString()).events as TunnelEvent[]));
        this.events.set(id, list);
      }
      res.writeHead(status);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  };

  finished(id: string): boolean {
    const list = this.events.get(id) ?? [];
    return list.some((e) => e.type === "end" || e.type === "error");
  }
}

const quiet = { log: () => undefined, warn: () => undefined };
const instantSleep = async () => undefined;

describe("TunnelClient", () => {
  let collavre: FakeCollavre;
  let remote: Awaited<ReturnType<typeof listen>>;
  let local: Awaited<ReturnType<typeof listen>>;
  let dir: string;
  let clients: TunnelClient[];

  function config(overrides: Partial<TunnelConfig> = {}): TunnelConfig {
    return {
      collavreUrl: remote.url,
      credentialFile: path.join(dir, "cred.json"),
      name: "office-1",
      maxConcurrency: 2,
      pollWaitSeconds: 1,
      ...overrides,
    };
  }

  /** Config whose credential file already holds the valid "env-token". */
  function tokenConfig(overrides: Partial<TunnelConfig> = {}): TunnelConfig {
    return config({ credentialFile: path.join(dir, "token.json"), ...overrides });
  }

  function client(cfg: TunnelConfig, extra: Record<string, unknown> = {}): TunnelClient {
    const c = new TunnelClient(cfg, { localBase: local.url, sleep: instantSleep, flushIntervalMs: 1, ...quiet, ...extra });
    clients.push(c);
    return c;
  }

  before(async () => {
    local = await listen(localApp());
  });
  after(async () => {
    await local.close();
  });
  beforeEach(async () => {
    collavre = new FakeCollavre();
    remote = await listen(collavre.handler);
    dir = await mkdtemp(path.join(tmpdir(), "tunnel-client-"));
    await saveCredential(path.join(dir, "token.json"), { collavreUrl: remote.url, credential: "env-token" });
    clients = [];
  });
  afterEach(async () => {
    await Promise.all(clients.map((c) => c.stop()));
    await remote.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("registers with a one-time token, persists the credential and relays a job", async () => {
    const c = client(config({ registrationToken: "reg-1" }));
    await c.start();
    assert.deepEqual(collavre.registrations, [{ registration_token: "reg-1", name: "office-1", version: (collavre.registrations[0] as { version: string }).version }]);
    const stored = JSON.parse(await readFile(path.join(dir, "cred.json"), "utf-8"));
    assert.deepEqual(stored, { collavreUrl: remote.url, credential: "cred-1", gatewayId: 9 });

    collavre.enqueue({ id: "a", method: "GET", path: "/health" });
    await collavre.waitFor(() => collavre.finished("a"));
    assert.equal(decodeChunks(collavre.events.get("a") ?? []), '{"status":"ok"}');
    assert.equal(collavre.polls[0].auth, "cred-1");
    assert.ok(collavre.polls[0].version);
    assert.match(collavre.polls[0].query, /capacity=2&wait=1/);
    assert.equal(c.state, "connected");
    assert.ok(c.lastPollAt);
  });

  it("reuses a stored credential without registering again", async () => {
    await saveCredential(path.join(dir, "cred.json"), { collavreUrl: remote.url, credential: "stored" });
    const c = client(config({ registrationToken: "reg" }));
    await c.start();
    await collavre.waitFor(() => collavre.polls.length > 0);
    assert.equal(collavre.polls[0].auth, "stored");
    assert.equal(collavre.registrations.length, 0);
  });

  it("refuses to start without any credential source", async () => {
    await assert.rejects(client(config()).start(), TunnelConfigError);
  });

  it("treats a rejected registration as a configuration error", async () => {
    collavre.registerStatus = 422;
    await assert.rejects(client(config({ registrationToken: "used" })).start(), /registration rejected \(HTTP 422\)/);
  });

  it("rejects a registration response without a credential", async () => {
    collavre.registerBody = { gateway_id: 1 };
    await assert.rejects(client(config({ registrationToken: "r" })).start(), /no credential/);
  });

  it("retries registration through transient failures", async () => {
    collavre.registerStatus = 503;
    const warnings: string[] = [];
    const c = client(config({ registrationToken: "r" }), {
      warn: (m: string) => warnings.push(m),
      sleep: async () => {
        collavre.registerStatus = 200;
      },
    });
    await c.start();
    assert.equal(collavre.registrations.length, 2);
    assert.match(warnings[0], /HTTP 503/);
  });

  it("retries registration through network errors and stops when shut down", async () => {
    const bad = config({ registrationToken: "r", collavreUrl: "http://127.0.0.1:1" });
    let sleeps = 0;
    const c = client(bad, {
      sleep: async () => {
        if (++sleeps === 2) void c.stop();
      },
    });
    await assert.rejects(c.start(), /stopped during registration/);
  });

  it("stops and clears the stored credential when a poll reveals revocation", async () => {
    collavre.pollStatus = 401;
    const warnings: string[] = [];
    const c = client(tokenConfig(), { warn: (m: string) => warnings.push(m) });
    await c.start();
    await c.done;
    assert.equal(c.state, "revoked");
    assert.match(warnings.join("\n"), /rejected the gateway credential/);
    await assert.rejects(readFile(path.join(dir, "token.json")), /ENOENT/);
  });

  it("backs off on server errors with jitter and recovers", async () => {
    collavre.pollStatus = 502;
    const delays: number[] = [];
    const c = client(tokenConfig(), {
      random: () => 0.5,
      sleep: async (ms: number) => {
        delays.push(ms);
        if (delays.length === 6) collavre.pollStatus = null;
      },
    });
    await c.start();
    await collavre.waitFor(() => c.state === "connected");
    assert.deepEqual(delays, [750, 1500, 3000, 6000, 12000, 22500]);
  });

  it("backs off when polls cannot reach Collavre", async () => {
    let c!: TunnelClient;
    let sleeps = 0;
    c = client(tokenConfig(), {
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).includes("/gateway_tunnel/jobs?")) throw new Error("ECONNREFUSED");
        return fetch(input, init);
      }) as typeof fetch,
      sleep: async () => {
        if (++sleeps === 2) void c.stop();
      },
    });
    await c.start();
    await c.done;
    assert.equal(c.state, "stopped");
  });

  describe("gateway settings", () => {
    it("fetches the settings with the credential, once, before polling", async () => {
      const c = client(tokenConfig());
      assert.deepEqual(await c.prepare(), {
        adminKey: "adm",
        completionKey: "cmp",
        identitySecret: null,
        workspaceMode: "shared",
        provisioning: true,
        tunnel: null,
      });
      await c.start();
      await collavre.waitFor(() => collavre.polls.length > 0);
      assert.deepEqual(collavre.configFetches, ["env-token"]);
    });

    it("returns null with a warning when Collavre predates the endpoint", async () => {
      collavre.configStatus = [404];
      const warnings: string[] = [];
      const c = client(tokenConfig(), { warn: (m: string) => warnings.push(m) });
      assert.equal(await c.prepare(), null);
      assert.match(warnings.join("\n"), /configure API_KEYS/);
    });

    it("retries server errors and network failures until Collavre answers", async () => {
      collavre.configStatus = [503];
      let thrown = false;
      const c = client(tokenConfig(), {
        fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
          if (String(input).endsWith("/gateway_tunnel/config") && !thrown) {
            thrown = true;
            throw new Error("ECONNRESET");
          }
          return fetch(input, init);
        }) as typeof fetch,
      });
      assert.equal((await c.prepare())?.adminKey, "adm");
      assert.equal(collavre.configFetches.length, 2);
    });

    it("stops retrying when shut down", async () => {
      let c!: TunnelClient;
      let sleeps = 0;
      c = client(tokenConfig({ collavreUrl: "http://127.0.0.1:1" }), {
        sleep: async () => {
          if (++sleeps === 2) void c.stop();
        },
      });
      await saveCredential(path.join(dir, "token.json"), { collavreUrl: "http://127.0.0.1:1", credential: "t" });
      await assert.rejects(c.start(), /stopped while fetching gateway settings/);
    });

    it("rejects a body without an admin key", async () => {
      collavre.configBody = { completion_key: "cmp" };
      await assert.rejects(client(tokenConfig()).prepare(), TunnelConfigError);
    });

    it("clears a revoked stored credential and fails without a registration token", async () => {
      collavre.validCredentials.delete("env-token");
      await assert.rejects(client(tokenConfig()).prepare(), /set a new COLLAVRE_REGISTRATION_TOKEN/);
      await assert.rejects(readFile(path.join(dir, "token.json")), /ENOENT/);
    });

    it("re-registers with a fresh token when the stored credential was revoked", async () => {
      collavre.validCredentials.delete("env-token");
      const c = client(tokenConfig({ registrationToken: "fresh" }));
      assert.equal((await c.prepare())?.adminKey, "adm");
      assert.equal(collavre.registrations.length, 1);
      assert.deepEqual(collavre.configFetches, ["env-token", "cred-1"]);
    });

    it("does not register twice when the new credential is rejected too", async () => {
      collavre.validCredentials.clear();
      const c = client(config({ registrationToken: "r" }));
      await assert.rejects(c.prepare(), /set a new COLLAVRE_REGISTRATION_TOKEN/);
      assert.equal(collavre.registrations.length, 1);
    });
  });

  it("ignores malformed jobs and bodies", async () => {
    const warnings: string[] = [];
    const c = client(tokenConfig(), { warn: (m: string) => warnings.push(m) });
    collavre.enqueue({ id: "../bad", method: "GET", path: "/health" });
    await c.start();
    await collavre.waitFor(() => warnings.some((w) => /malformed/.test(w)));
  });

  it("treats a non-array jobs body as no jobs", async () => {
    let served = false;
    const c = client(tokenConfig(), {
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).includes("/gateway_tunnel/jobs?") && !served) {
          served = true;
          return new Response(JSON.stringify({ jobs: "nope" }), { status: 200 });
        }
        return fetch(input, init);
      }) as typeof fetch,
    });
    await c.start();
    await collavre.waitFor(() => collavre.polls.length > 0);
    assert.equal(served, true);
  });

  it("caps concurrency and never runs a redelivered job twice", async () => {
    const c = client(tokenConfig({ maxConcurrency: 1 }));
    assert.equal(c.maxConcurrency, 1, "reported as runtime slots.max");
    collavre.enqueue({ id: "slow", method: "GET", path: "/health/ready" });
    await c.start();
    await collavre.waitFor(() => c.activeJobs === 1);
    collavre.enqueue({ id: "next", method: "GET", path: "/health" });
    await new Promise((r) => setTimeout(r, 60));
    // While the slot is busy the client must not even ask for more work.
    assert.equal(collavre.queue.length, 1);
    collavre.eventStatus = (id) => (id === "slow" ? 410 : 200);
    // The server records `end` before the client's job promise settles.
    await collavre.waitFor(() => collavre.finished("next") && c.activeJobs === 0);
  });

  it("skips a job id that is already running", async () => {
    const c = client(tokenConfig({ maxConcurrency: 3 }));
    collavre.enqueue({ id: "dup", method: "GET", path: "/health/ready" });
    collavre.enqueue({ id: "dup", method: "GET", path: "/health/ready" });
    await c.start();
    await collavre.waitFor(() => c.activeJobs === 1 && collavre.queue.length === 0);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(c.activeJobs, 1);
  });

  it("retries a failed event upload; gives up after the limit", async () => {
    collavre.eventStatus = (id, attempt) => (id === "ok" ? (attempt < 3 ? 503 : 200) : 500);
    const c = client(tokenConfig(), { maxUploadAttempts: 3 });
    collavre.enqueue({ id: "ok", method: "GET", path: "/health" });
    collavre.enqueue({ id: "dead", method: "GET", path: "/health" });
    await c.start();
    await collavre.waitFor(() => collavre.finished("ok"));
    await collavre.waitFor(() => (collavre.eventAttempts.get("dead") ?? 0) >= 3 && c.activeJobs === 0);
    assert.equal(collavre.events.get("dead"), undefined);
  });

  it("does not retry a permanent client error on upload", async () => {
    collavre.eventStatus = () => 400;
    const c = client(tokenConfig(), { maxUploadAttempts: 3 });
    collavre.enqueue({ id: "x", method: "GET", path: "/health" });
    await c.start();
    await collavre.waitFor(() => collavre.eventAttempts.get("x") === 1 && c.activeJobs === 0);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(collavre.eventAttempts.get("x"), 1);
  });

  it("retries network errors on upload up to the limit", async () => {
    let calls = 0;
    const c2 = client(tokenConfig(), {
      maxUploadAttempts: 2,
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).endsWith("/events")) {
          calls++;
          throw new Error("socket hang up");
        }
        return fetch(input, init);
      }) as typeof fetch,
    });
    collavre.enqueue({ id: "y", method: "GET", path: "/health" });
    await c2.start();
    await collavre.waitFor(() => calls === 2 && c2.activeJobs === 0);
  });

  it("stops everything when an upload reveals a revoked credential", async () => {
    collavre.eventStatus = () => 401;
    const c = client(tokenConfig());
    collavre.enqueue({ id: "z", method: "GET", path: "/health" });
    await c.start();
    await c.done;
    assert.equal(c.state, "revoked");
  });

  it("heartbeats a silent job at the interval Collavre sets", async () => {
    collavre.configBody = {
      admin_key: "adm",
      provisioning: true,
      tunnel: { heartbeat_ms: 1_000, liveness_ms: 3_000 },
    };
    const c = client(tokenConfig(), {
      // The local CLI run has not sent response headers yet.
      localFetchImpl: ((_input: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) =>
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
        )) as typeof fetch,
    });
    collavre.enqueue({ id: "quiet", method: "GET", path: "/health" });
    const started = Date.now();
    await c.start();
    await collavre.waitFor(() => (collavre.eventAttempts.get("quiet") ?? 0) >= 1, 2_500);
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 900 && elapsed < 2_000, `first heartbeat after ${elapsed} ms`);
    assert.deepEqual(collavre.events.get("quiet"), []);
  });

  it("cancels a job that has produced no output yet when Collavre answers a heartbeat with 410", async () => {
    let localAborted = false;
    const c = client(tokenConfig(), {
      heartbeatIntervalMs: 5,
      // The local CLI run has not sent response headers yet.
      localFetchImpl: ((_input: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) =>
          init?.signal?.addEventListener("abort", () => {
            localAborted = true;
            reject(new Error("aborted"));
          }),
        )) as typeof fetch,
    });
    collavre.eventStatus = (id) => (id === "silent" ? 410 : 200);
    collavre.enqueue({ id: "silent", method: "GET", path: "/health" });
    await c.start();
    await collavre.waitFor(() => (collavre.eventAttempts.get("silent") ?? 0) >= 1 && c.activeJobs === 0);
    assert.equal(localAborted, true);
  });

  it("stop() delivers the terminal error even while an earlier upload is in retry backoff", async () => {
    // The head upload fails once; the retry wait (1s) outlasts the grace period.
    collavre.eventStatus = (id, attempt) => (id === "retry" && attempt === 1 ? 503 : 200);
    const c = client(tokenConfig(), { sleep: defaultSleep });
    collavre.enqueue({ id: "retry", method: "GET", path: "/health/ready" });
    await c.start();
    await collavre.waitFor(() => collavre.eventAttempts.get("retry") === 1);
    const started = Date.now();
    await c.stop(800);
    assert.ok(Date.now() - started < 800, "terminal event must not wait for the retry backoff");
    const events = collavre.events.get("retry") ?? [];
    assert.equal(events[0]?.seq, 0);
    assert.equal(events[0]?.type, "head");
    assert.deepEqual(events.at(-1), { seq: events.length - 1, type: "error", message: "gateway shutting down" });
  });

  it("stop() aborts a final upload that outlasts the grace period", async () => {
    let uploadAborted = false;
    const c = client(tokenConfig(), {
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).endsWith("/events")) {
          return new Promise<Response>((_resolve, reject) =>
            init?.signal?.addEventListener("abort", () => {
              uploadAborted = true;
              reject(new Error("aborted"));
            }),
          );
        }
        return fetch(input, init);
      }) as typeof fetch,
    });
    collavre.enqueue({ id: "stuck", method: "GET", path: "/health/ready" });
    await c.start();
    await collavre.waitFor(() => c.activeJobs === 1);
    await c.stop(30);
    await collavre.waitFor(() => uploadAborted && c.activeJobs === 0);
  });

  it("stop() is bounded even if a job never reports back", async () => {
    let release!: () => void;
    const c = client(tokenConfig(), {
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).endsWith("/events")) {
          await new Promise<void>((r) => (release = r));
          return new Response(null, { status: 200 });
        }
        return fetch(input, init);
      }) as typeof fetch,
    });
    collavre.enqueue({ id: "hang", method: "GET", path: "/health" });
    await c.start();
    await collavre.waitFor(() => c.activeJobs === 1 && release !== undefined);
    const started = Date.now();
    await c.stop(20);
    assert.ok(Date.now() - started < 1000);
    assert.equal(c.state, "stopped");
    release();
  });
});

describe("prepareTunnelFromEnv / captureTunnelSecrets", () => {
  afterEach(() => {
    resetCapturedProxySecrets();
  });

  it("returns null when COLLAVRE_URL is unset", async () => {
    assert.equal(await prepareTunnelFromEnv({ env: {}, secrets: {}, host: "0.0.0.0", port: 1, perUserWorkers: false }), null);
  });

  it("registers, installs the handed-out keys and starts against the local bind address", async () => {
    resetCapturedProxySecrets();
    const collavre = new FakeCollavre();
    const remote = await listen(collavre.handler);
    const dir = await mkdtemp(path.join(tmpdir(), "tunnel-env-"));
    const env: NodeJS.ProcessEnv = { COLLAVRE_URL: remote.url, TUNNEL_CREDENTIAL_FILE: path.join(dir, "cred.json") };
    try {
      const c = await prepareTunnelFromEnv({
        env,
        secrets: { registrationToken: "reg" },
        host: "0.0.0.0",
        port: 1,
        perUserWorkers: false,
        deps: quiet,
      });
      assert.ok(c);
      assert.equal(takeProxySecret("AUTH_ADMIN_KEYS"), "adm");
      assert.equal(takeProxySecret("API_KEYS"), "cmp");
      assert.equal(env.PROVISION_SYNC, "1");
      await c.start();
      await collavre.waitFor(() => collavre.polls.length > 0);
      await c.stop();
    } finally {
      await remote.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reports settings warnings on stderr by default", async () => {
    resetCapturedProxySecrets();
    const collavre = new FakeCollavre();
    collavre.configBody = { admin_key: "adm", workspace_mode: "per_user" };
    const remote = await listen(collavre.handler);
    const dir = await mkdtemp(path.join(tmpdir(), "tunnel-env-"));
    const stderr = mock.method(console, "error", () => undefined);
    try {
      await prepareTunnelFromEnv({
        env: { COLLAVRE_URL: remote.url, TUNNEL_CREDENTIAL_FILE: path.join(dir, "cred.json") },
        secrets: { registrationToken: "reg" },
        host: "127.0.0.1",
        port: 1,
        perUserWorkers: false,
        deps: { log: () => undefined },
      });
      assert.match(stderr.mock.calls.map((call) => String(call.arguments[0])).join("\n"), /USER_WORKER_MODE is off/);
    } finally {
      stderr.mock.restore();
      await remote.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("installs nothing when Collavre hands out no settings", async () => {
    resetCapturedProxySecrets();
    const collavre = new FakeCollavre();
    collavre.configStatus = [404];
    const remote = await listen(collavre.handler);
    const dir = await mkdtemp(path.join(tmpdir(), "tunnel-env-"));
    const env: NodeJS.ProcessEnv = { COLLAVRE_URL: remote.url, TUNNEL_CREDENTIAL_FILE: path.join(dir, "cred.json") };
    try {
      const c = await prepareTunnelFromEnv({
        env,
        secrets: { registrationToken: "reg" },
        host: "127.0.0.1",
        port: 1,
        perUserWorkers: false,
        deps: quiet,
      });
      assert.ok(c);
      assert.equal(takeProxySecret("AUTH_ADMIN_KEYS"), undefined);
      assert.equal(env.PROVISION_SYNC, undefined);
    } finally {
      await remote.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("removes the registration token and the retired gateway token from the environment", () => {
    process.env.COLLAVRE_REGISTRATION_TOKEN = "r";
    process.env.COLLAVRE_GATEWAY_TOKEN = "legacy";
    assert.deepEqual(captureTunnelSecrets(), { registrationToken: "r" });
    assert.equal(process.env.COLLAVRE_REGISTRATION_TOKEN, undefined);
    assert.equal(process.env.COLLAVRE_GATEWAY_TOKEN, undefined);
  });
});

describe("defaultSleep", () => {
  it("resolves after the delay, early on abort, and immediately when already aborted", async () => {
    const ac = new AbortController();
    let t = Date.now();
    await defaultSleep(10, ac.signal);
    assert.ok(Date.now() - t >= 9);
    t = Date.now();
    const pending = defaultSleep(10_000, ac.signal);
    ac.abort();
    await pending;
    await defaultSleep(10_000, ac.signal);
    assert.ok(Date.now() - t < 1000);
  });
});

describe("uploadAttemptTimeoutMs", () => {
  it("keeps the default attempt timeout without Collavre timing", () => {
    assert.equal(uploadAttemptTimeoutMs(null), MAX_UPLOAD_ATTEMPT_MS);
    assert.equal(uploadAttemptTimeoutMs({ heartbeatMs: 10_000, livenessMs: 60_000 }), MAX_UPLOAD_ATTEMPT_MS);
  });

  it("gives up on an attempt before the liveness window would lapse", () => {
    assert.equal(uploadAttemptTimeoutMs({ heartbeatMs: 10_000, livenessMs: 25_000 }), 15_000);
  });
});
