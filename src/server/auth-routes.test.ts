import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs, { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Request, Response } from "express";
import {
  authAdminMiddleware,
  handleAuthEngines,
  handleAuthStatus,
  handleCreateAuthSession,
  handleForgetCredential,
  handleGetAuthSession,
  handleSubmitAuthSession,
  initAuthAdmin,
} from "./auth-routes.js";
import { authMiddleware, initAuth } from "./auth.js";
import { CREDENTIALS_FILE_VAR, PERSIST_CREDENTIALS_VAR } from "../config.js";
import { engineRegistry } from "../auth/registry.js";
import { resetSessions } from "../auth/session-manager.js";
import { clearAllCredentials, setCredential } from "../auth/token-store.js";
import type { EngineAuthDescriptor, EngineAuthSession } from "../auth/types.js";
import { initProvisioning, resetProvisioning } from "../provision/sync.js";
import {
  AUTHORIZED_PROVISIONING_HEADER,
  PROVISIONING_GENERATION_HEADER,
  PROVISIONING_SESSION_TTL_HEADER,
  SUPERSEDED_PROVISIONING_GENERATION_HEADER,
  decodeProvisioningUrl,
} from "../isolation/worker-protocol.js";

interface FakeRes extends Response {
  statusCode: number;
  payload: unknown;
  headers: Record<string, string>;
}

function fakeRes(): FakeRes {
  const res: any = {};
  res.statusCode = 200;
  res.payload = undefined;
  res.headers = {};
  res.status = (code: number) => { res.statusCode = code; return res; };
  res.setHeader = (name: string, value: string) => { res.headers[name.toLowerCase()] = value; return res; };
  res.json = (obj: unknown) => { res.payload = obj; return res; };
  return res as FakeRes;
}

function fakeReq(overrides: Partial<Request> = {}): Request {
  return { headers: {}, params: {}, body: {}, path: "/v1/auth/fake/sessions", ...overrides } as Request;
}

const errorOf = (res: FakeRes) => (res.payload as { error: { code: string; message: string } }).error;

class FakeSession implements EngineAuthSession {
  async start() { return { verificationUrl: "https://example.test/authorize", instructions: "open it" }; }
  async submit(input: string) {
    return { credential: { envVar: "FAKE_TOKEN", value: `tok-${input}` } };
  }
  cancel() {}
}

const fakeDescriptor: EngineAuthDescriptor = {
  engine: "fake",
  flows: [{ flow: "paste-code", createSession: () => new FakeSession() }],
  checkStatus: async () => ({ state: "authenticated", source: "provisioned" }),
};

const realResolve = engineRegistry.resolve;
const realIds = engineRegistry.ids;
let savedAdminKeys: string | undefined;

describe("auth-routes", () => {
  beforeEach(() => {
    savedAdminKeys = process.env.AUTH_ADMIN_KEYS;
    clearAllCredentials();
    engineRegistry.resolve = (engine) => (engine === "fake" ? fakeDescriptor : realResolve(engine));
    engineRegistry.ids = () => ["fake", ...realIds()];
  });

  afterEach(() => {
    resetSessions();
    engineRegistry.resolve = realResolve;
    engineRegistry.ids = realIds;
    if (savedAdminKeys === undefined) delete process.env.AUTH_ADMIN_KEYS;
    else process.env.AUTH_ADMIN_KEYS = savedAdminKeys;
    initAuthAdmin();
  });

  // Fail-closed: upgrading the proxy must not silently expose a login endpoint.
  test("the whole surface is disabled (404) when AUTH_ADMIN_KEYS is unset", () => {
    delete process.env.AUTH_ADMIN_KEYS;
    assert.equal(initAuthAdmin().enabled, false);

    const res = fakeRes();
    let nexted = false;
    authAdminMiddleware(fakeReq(), res, () => { nexted = true; });

    assert.equal(nexted, false);
    assert.equal(res.statusCode, 404);
    assert.equal(errorOf(res).code, "auth_provisioning_disabled");
  });

  test("a request without the admin key is rejected with 401", () => {
    process.env.AUTH_ADMIN_KEYS = "admin-1";
    initAuthAdmin();

    const res = fakeRes();
    authAdminMiddleware(fakeReq(), res, () => assert.fail("must not pass"));
    assert.equal(res.statusCode, 401);
    assert.equal(errorOf(res).code, "invalid_admin_key");
  });

  // The two key sets are separate trust levels; a completion key must not
  // become a credential-mutation key.
  test("a completion API key is not accepted as an admin key", () => {
    process.env.API_KEYS = "sk-completion";
    process.env.AUTH_ADMIN_KEYS = "admin-1";
    initAuth();
    initAuthAdmin();

    const res = fakeRes();
    authAdminMiddleware(
      fakeReq({ headers: { authorization: "Bearer sk-completion" } }),
      res,
      () => assert.fail("must not pass"),
    );
    assert.equal(res.statusCode, 401);
    delete process.env.API_KEYS;
    initAuth();
  });

  // The completion gate would otherwise reject the (correct) admin key, making
  // the auth routes unreachable whenever API_KEYS is set.
  test("the completion middleware defers /v1/auth to the admin gate", () => {
    process.env.API_KEYS = "sk-completion";
    initAuth();

    const res = fakeRes();
    let nexted = false;
    authMiddleware(fakeReq({ path: "/v1/auth/codex/sessions" }), res, () => { nexted = true; });

    assert.equal(nexted, true, "must fall through to authAdminMiddleware");
    assert.equal(res.statusCode, 200);
    delete process.env.API_KEYS;
    initAuth();
  });

  /**
   * Both inits keep their keys in module state, so the process variable is dead
   * weight afterwards — and dead weight that every CLI child would inherit. The
   * Paperclip adapters build the child env inside a dependency, so removing it at
   * the source is what makes the guarantee hold for run paths this repo cannot filter.
   */
  test("the inits take their keys out of the process environment", () => {
    process.env.AUTH_ADMIN_KEYS = "admin-1";
    process.env.API_KEYS = "sk-completion";
    assert.equal(initAuthAdmin().keyCount, 1);
    assert.equal(initAuth().keyCount, 1);

    assert.equal("AUTH_ADMIN_KEYS" in process.env, false);
    assert.equal("API_KEYS" in process.env, false);

    // Still enforced from module state, so removal costs nothing at the gate.
    const res = fakeRes();
    let nexted = false;
    authAdminMiddleware(fakeReq({ headers: { authorization: "Bearer admin-1" } }), res, () => { nexted = true; });
    assert.equal(nexted, true);
    initAuth();
  });

  test("a valid admin key passes the gate", () => {
    process.env.AUTH_ADMIN_KEYS = " admin-1 , admin-2 ";
    assert.equal(initAuthAdmin().keyCount, 2);

    const res = fakeRes();
    let nexted = false;
    authAdminMiddleware(fakeReq({ headers: { authorization: "Bearer admin-2" } }), res, () => { nexted = true; });
    assert.equal(nexted, true);
  });

  test("GET engines advertises each engine's flows so the caller can branch its UI", () => {
    const res = fakeRes();
    handleAuthEngines(fakeReq(), res);
    const data = (res.payload as {
      data: Array<{ engine: string; flows: string[]; base_url_flows: string[] }>;
    }).data;
    // Order is the contract: the first flow is the default a caller naming none gets.
    assert.deepEqual(data.find((e) => e.engine === "claude"), {
      engine: "claude", flows: ["paste-code", "api-key"], base_url_flows: [],
    });
    assert.deepEqual(data.find((e) => e.engine === "codex"), {
      engine: "codex", flows: ["api-key", "device-code"], base_url_flows: [],
    });
    // A flow needing more than the secret says so here, so the caller renders
    // the extra field without learning which engine names need one.
    assert.deepEqual(data.find((e) => e.engine === "codex_custom"), {
      engine: "codex_custom", flows: ["api-key"], base_url_flows: ["api-key"],
    });
  });

  test("an unregistered engine answers 404 rather than starting anything", async () => {
    const res = fakeRes();
    await handleCreateAuthSession(fakeReq({ params: { engine: "gemini" } as any }), res);
    assert.equal(res.statusCode, 404);
    assert.equal(errorOf(res).code, "unknown_engine");
  });

  test("inherited Object.prototype names answer unknown_engine on status and session routes", async () => {
    const cases = ["toString", "constructor", "__proto__"].flatMap((engine) =>
      [handleAuthStatus, handleCreateAuthSession].map((handler) => ({ engine, handler })),
    );
    for (const { engine, handler } of cases) {
      const res = fakeRes();
      await handler(fakeReq({ params: { engine } as any }), res);
      assert.equal(res.statusCode, 404, `${engine} via ${handler.name}`);
      assert.equal(errorOf(res).code, "unknown_engine", `${engine} via ${handler.name}`);
    }
  });

  test("creating a session answers 201 with the verification URL", async () => {
    const res = fakeRes();
    await handleCreateAuthSession(fakeReq({ params: { engine: "fake" } as any }), res);

    assert.equal(res.statusCode, 201);
    const view = res.payload as { sessionId: string; flow: string; verificationUrl: string; status: string };
    assert.equal(view.flow, "paste-code");
    assert.equal(view.status, "pending");
    assert.equal(view.verificationUrl, "https://example.test/authorize");
    assert.ok(view.sessionId);
  });

  test("a non-string `flow` is refused before reaching the session manager", async () => {
    const res = fakeRes();
    await handleCreateAuthSession(fakeReq({ params: { engine: "fake" } as any, body: { flow: 42 } }), res);
    assert.equal(res.statusCode, 400);
    assert.equal(errorOf(res).code, "invalid_flow");
  });

  test("a flow the engine does not offer answers 400 naming the supported ones", async () => {
    const res = fakeRes();
    await handleCreateAuthSession(
      fakeReq({ params: { engine: "fake" } as any, body: { flow: "device-code" } }),
      res,
    );
    assert.equal(res.statusCode, 400);
    assert.equal(errorOf(res).code, "unsupported_flow");
    assert.match(errorOf(res).message, /paste-code/);
  });

  test("an explicitly empty flow is unsupported rather than defaulted", async () => {
    const res = fakeRes();
    await handleCreateAuthSession(
      fakeReq({ params: { engine: "fake" } as any, body: { flow: "" } }),
      res,
    );
    assert.equal(res.statusCode, 400);
    assert.equal(errorOf(res).code, "unsupported_flow");
  });

  test("submit accepts `code` and `api_key` as aliases of `value`", async () => {
    for (const body of [{ value: "a" }, { code: "b" }, { api_key: "c" }]) {
      const created = fakeRes();
      await handleCreateAuthSession(fakeReq({ params: { engine: "fake" } as any }), created);
      const { sessionId } = created.payload as { sessionId: string };

      const res = fakeRes();
      await handleSubmitAuthSession(
        fakeReq({ params: { engine: "fake", sessionId } as any, body }),
        res,
      );
      assert.equal((res.payload as { status: string }).status, "authorized");
    }
  });

  test("worker submit returns an internal provisioning notification on authorization", async () => {
    const manifestUrl = "https://collavre.test/agents/vrex/provision.json?token=secret";
    const generation = "019865f4-50d6-7000-8000-000000000001";
    const created = fakeRes();
    await handleCreateAuthSession(fakeReq({
      app: { locals: { cliProxyRole: "worker" } } as any,
      headers: { [PROVISIONING_GENERATION_HEADER]: generation },
      params: { engine: "fake" } as any,
      body: { provisioning_url: manifestUrl },
    }), created);
    const { sessionId } = created.payload as { sessionId: string };

    const res = fakeRes();
    await handleSubmitAuthSession(fakeReq({
      app: { locals: { cliProxyRole: "worker" } } as any,
      params: { engine: "fake", sessionId } as any,
      body: { value: "code" },
    }), res);

    assert.equal((res.payload as { status: string }).status, "authorized");
    assert.equal(decodeProvisioningUrl(res.headers[AUTHORIZED_PROVISIONING_HEADER]), manifestUrl);
    assert.equal(res.headers[PROVISIONING_GENERATION_HEADER], generation);
    assert.equal(JSON.stringify(res.payload).includes(manifestUrl), false, "private URL must stay out of JSON");

    const retried = fakeRes();
    await handleSubmitAuthSession(fakeReq({
      app: { locals: { cliProxyRole: "worker" } } as any,
      params: { engine: "fake", sessionId } as any,
      body: { value: "code" },
    }), retried);
    assert.equal((retried.payload as { status: string }).status, "authorized");
    assert.equal(
      decodeProvisioningUrl(retried.headers[AUTHORIZED_PROVISIONING_HEADER]),
      manifestUrl,
      "a retried submit must recover a notification lost before the gateway received it",
    );

    const polled = fakeRes();
    handleGetAuthSession(fakeReq({
      app: { locals: { cliProxyRole: "worker" } } as any,
      params: { engine: "fake", sessionId } as any,
    }), polled);
    assert.equal((polled.payload as { status: string }).status, "authorized");
    assert.equal(decodeProvisioningUrl(polled.headers[AUTHORIZED_PROVISIONING_HEADER]), manifestUrl);
  });

  // A worker running its own provisioning engine already applies the URL locally
  // (in this user's HOME); echoing it upward would additionally overwrite the
  // gateway-global manifest, re-introducing the bug per-user provisioning fixes.
  test("worker with local provisioning enabled does not echo the provisioning header", async () => {
    const savedSync = process.env.PROVISION_SYNC;
    const savedStateDir = process.env.PROVISION_STATE_DIR;
    const savedAllowlist = process.env.PROVISION_ALLOWLIST;
    const stateDir = mkdtempSync(path.join(tmpdir(), "auth-routes-provision-"));
    process.env.PROVISION_SYNC = "1";
    process.env.PROVISION_STATE_DIR = stateDir;
    // Off the manifest's own host, so the worker's local apply (Task 2) rejects
    // the URL before fetching it — this test only cares that the header stays
    // suppressed, not that the local apply itself succeeds.
    process.env.PROVISION_ALLOWLIST = "provisioning.example";
    initProvisioning();

    try {
      const manifestUrl = "https://collavre.test/agents/vrex/provision.json?token=secret";
      const generation = "019865f4-50d6-7000-8000-000000000003";
      const created = fakeRes();
      await handleCreateAuthSession(fakeReq({
	app: { locals: { cliProxyRole: "worker" } } as any,
	headers: { [PROVISIONING_GENERATION_HEADER]: generation },
	params: { engine: "fake" } as any,
	body: { provisioning_url: manifestUrl },
      }), created);
      const { sessionId } = created.payload as { sessionId: string };

      const res = fakeRes();
      await handleSubmitAuthSession(fakeReq({
	app: { locals: { cliProxyRole: "worker" } } as any,
	params: { engine: "fake", sessionId } as any,
	body: { value: "code" },
      }), res);

      assert.equal((res.payload as { status: string }).status, "authorized");
      assert.equal(res.headers[AUTHORIZED_PROVISIONING_HEADER], undefined);
      assert.equal(res.headers[PROVISIONING_GENERATION_HEADER], undefined);
    } finally {
      resetProvisioning();
      if (savedSync === undefined) delete process.env.PROVISION_SYNC;
      else process.env.PROVISION_SYNC = savedSync;
      if (savedStateDir === undefined) delete process.env.PROVISION_STATE_DIR;
      else process.env.PROVISION_STATE_DIR = savedStateDir;
      if (savedAllowlist === undefined) delete process.env.PROVISION_ALLOWLIST;
      else process.env.PROVISION_ALLOWLIST = savedAllowlist;
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("worker provisioning sessions use the gateway-supplied TTL", async () => {
    const generation = "019865f4-50d6-7000-8000-000000000001";
    const before = Date.now();
    const created = fakeRes();
    await handleCreateAuthSession(fakeReq({
      app: { locals: { cliProxyRole: "worker" } } as any,
      headers: {
	[PROVISIONING_GENERATION_HEADER]: generation,
	[PROVISIONING_SESSION_TTL_HEADER]: "300000",
      },
      params: { engine: "fake" } as any,
      body: { provisioning_url: "https://collavre.test/provision.json" },
    }), created);

    const expiresAt = Date.parse((created.payload as { expiresAt: string }).expiresAt);
    assert.ok(expiresAt >= before + 300_000);
    assert.ok(expiresAt <= Date.now() + 300_000);
  });

  test("worker create reports only the provisioning generation it actually superseded", async () => {
    const generation = "019865f4-50d6-7000-8000-000000000001";
    const first = fakeRes();
    await handleCreateAuthSession(fakeReq({
      app: { locals: { cliProxyRole: "worker" } } as any,
      headers: { [PROVISIONING_GENERATION_HEADER]: generation },
      params: { engine: "fake" } as any,
      body: { provisioning_url: "https://collavre.test/provision.json" },
    }), first);

    const replacement = fakeRes();
    await handleCreateAuthSession(fakeReq({
      app: { locals: { cliProxyRole: "worker" } } as any,
      params: { engine: "fake" } as any,
    }), replacement);

    assert.equal(replacement.statusCode, 201);
    assert.equal(replacement.headers[SUPERSEDED_PROVISIONING_GENERATION_HEADER], generation);

    const next = fakeRes();
    await handleCreateAuthSession(fakeReq({
      app: { locals: { cliProxyRole: "worker" } } as any,
      params: { engine: "fake" } as any,
    }), next);
    assert.equal(next.headers[SUPERSEDED_PROVISIONING_GENERATION_HEADER], undefined);

    const retainedGeneration = "019865f4-50d6-7000-8000-000000000002";
    const retained = fakeRes();
    await handleCreateAuthSession(fakeReq({
      app: { locals: { cliProxyRole: "worker" } } as any,
      headers: { [PROVISIONING_GENERATION_HEADER]: retainedGeneration },
      params: { engine: "fake" } as any,
      body: { provisioning_url: "https://collavre.test/retained.json" },
    }), retained);
    const { sessionId } = retained.payload as { sessionId: string };
    const authorized = fakeRes();
    await handleSubmitAuthSession(fakeReq({
      app: { locals: { cliProxyRole: "worker" } } as any,
      params: { engine: "fake", sessionId } as any,
      body: { value: "code" },
    }), authorized);

    const afterAuthorized = fakeRes();
    await handleCreateAuthSession(fakeReq({
      app: { locals: { cliProxyRole: "worker" } } as any,
      params: { engine: "fake" } as any,
    }), afterAuthorized);
    assert.equal(afterAuthorized.headers[SUPERSEDED_PROVISIONING_GENERATION_HEADER], undefined);
  });

  test("provisioning_url is rejected before it can exceed the worker response-header budget", async () => {
    const res = fakeRes();
    await handleCreateAuthSession(fakeReq({
      params: { engine: "fake" } as any,
      body: { provisioning_url: `https://collavre.test/provision.json?token=${"a".repeat(16 * 1024)}` },
    }), res);

    assert.equal(res.statusCode, 400);
    assert.equal((res.payload as { error: { code: string } }).error.code, "invalid_provisioning_url");
    assert.match((res.payload as { error: { message: string } }).error.message, /too long/i);
  });

  test("worker polling repeats a device-code provisioning notification until the session expires", async () => {
    let authorize!: () => void;
    const authorized = new Promise<void>((resolve) => { authorize = resolve; });
    const deviceDescriptor: EngineAuthDescriptor = {
      engine: "fake",
      flows: [{
	flow: "device-code",
	createSession: () => ({
	  async start() { return { instructions: "wait" }; },
	  async submit() { return {}; },
	  cancel() {},
	  async wait() { await authorized; return {}; },
	}),
      }],
      checkStatus: async () => ({ state: "unknown" }),
    };
    engineRegistry.resolve = (engine) => (engine === "fake" ? deviceDescriptor : realResolve(engine));
    const manifestUrl = "https://collavre.test/agents/vrex/provision.json";
    const generation = "019865f4-50d6-7000-8000-000000000002";
    const created = fakeRes();
    await handleCreateAuthSession(fakeReq({
      app: { locals: { cliProxyRole: "worker" } } as any,
      headers: { [PROVISIONING_GENERATION_HEADER]: generation },
      params: { engine: "fake" } as any,
      body: { provisioning_url: manifestUrl },
    }), created);
    const { sessionId } = created.payload as { sessionId: string };
    authorize();
    await new Promise((resolve) => setImmediate(resolve));

    const request = fakeReq({
      app: { locals: { cliProxyRole: "worker" } } as any,
      params: { engine: "fake", sessionId } as any,
    });
    const first = fakeRes();
    handleGetAuthSession(request, first);
    assert.equal(decodeProvisioningUrl(first.headers[AUTHORIZED_PROVISIONING_HEADER]), manifestUrl);
    assert.equal(first.headers[PROVISIONING_GENERATION_HEADER], generation);

    const second = fakeRes();
    handleGetAuthSession(request, second);
    assert.equal(
      decodeProvisioningUrl(second.headers[AUTHORIZED_PROVISIONING_HEADER]),
      manifestUrl,
      "a retry must recover when the first worker response was lost before the gateway received it",
    );
  });

  test("a submit with no credential in the body is a 400, not a 500", async () => {
    const res = fakeRes();
    await handleSubmitAuthSession(
      fakeReq({ params: { engine: "fake", sessionId: "whatever" } as any, body: { value: "  " } }),
      res,
    );
    assert.equal(res.statusCode, 400);
    assert.equal(errorOf(res).code, "missing_value");
  });

  test("an unknown session id answers 404", async () => {
    const res = fakeRes();
    await handleSubmitAuthSession(
      fakeReq({ params: { engine: "fake", sessionId: "nope" } as any, body: { value: "x" } }),
      res,
    );
    assert.equal(res.statusCode, 404);
    assert.equal(errorOf(res).code, "unknown_session");
  });

  test("status reports the engine's own verdict", async () => {
    const res = fakeRes();
    await handleAuthStatus(fakeReq({ params: { engine: "fake" } as any }), res);
    assert.deepEqual(res.payload, {
      engine: "fake", flows: ["paste-code"], base_url_flows: [],
      state: "authenticated", source: "provisioned",
    });
  });

  test("forgetting a credential reports whether one was held", () => {
    setCredential("fake", { envVar: "FAKE_TOKEN", value: "tok" });
    const first = fakeRes();
    handleForgetCredential(fakeReq({ params: { engine: "fake" } as any }), first);
    assert.deepEqual(first.payload, { engine: "fake", cleared: true });

    const second = fakeRes();
    handleForgetCredential(fakeReq({ params: { engine: "fake" } as any }), second);
    assert.deepEqual(second.payload, { engine: "fake", cleared: false });
  });

  test("a credential whose saved copy cannot be removed is not reported as cleared", (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "auth-routes-"));
    process.env[PERSIST_CREDENTIALS_VAR] = "1";
    process.env[CREDENTIALS_FILE_VAR] = path.join(dir, "credentials.json");
    t.after(() => {
      delete process.env[PERSIST_CREDENTIALS_VAR];
      delete process.env[CREDENTIALS_FILE_VAR];
      rmSync(dir, { recursive: true, force: true });
    });
    setCredential("fake", { envVar: "FAKE_TOKEN", value: "tok" });
    const rm = t.mock.method(fs, "rmSync", () => { throw new Error(`EROFS: ${dir}`); });
    const warn = t.mock.method(console, "warn", () => {});
    const res = fakeRes();
    handleForgetCredential(fakeReq({ params: { engine: "fake" } as any }), res);
    rm.mock.restore();
    assert.equal(res.statusCode, 500);
    assert.equal(errorOf(res).code, "credential_not_removed");
    assert.ok(!errorOf(res).message.includes(dir));
    assert.match(String(warn.mock.calls[0].arguments[0]), /EROFS/);
  });
});
