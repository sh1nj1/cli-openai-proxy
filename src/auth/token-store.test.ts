import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert";
import fs from "fs";
import os from "os";
import path from "path";
import { CREDENTIALS_FILE_VAR, PERSIST_CREDENTIALS_VAR, TRUST_COMPLETION_CALLERS_VAR } from "../config.js";
import {
  clearAllCredentials,
  clearCredential,
  getProvisionedAuthEnv,
  getProvisionedCredential,
  getProvisionedGateway,
  hasCredential,
  hasInjectableCredential,
  setCredential,
  simulateRestart,
} from "./token-store.js";

describe("token-store", () => {
  // Injection is refused unless the operator has declared completion callers
  // trusted, so every case about *what* is injected has to declare it first.
  beforeEach(() => {
    clearAllCredentials();
    process.env[TRUST_COMPLETION_CALLERS_VAR] = "1";
  });
  afterEach(() => {
    delete process.env[TRUST_COMPLETION_CALLERS_VAR];
  });

  test("no provisioned credential contributes no env, so host auth is untouched", () => {
    assert.deepStrictEqual(getProvisionedAuthEnv("claude"), {});
  });

  test("a stored credential is exposed as the env var its engine reads", () => {
    setCredential("claude", { envVar: "CLAUDE_CODE_OAUTH_TOKEN", value: "sk-ant-oat01-xyz" });
    assert.strictEqual(hasCredential("claude"), true);
    assert.strictEqual(hasInjectableCredential("claude"), true);
    assert.deepStrictEqual(getProvisionedAuthEnv("claude"), {
      CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-xyz",
    });
  });

  // A credential belongs to one vendor's CLI. Handing Claude's OAuth token to the
  // codex child would expose it to an unrelated process for no reason.
  test("a credential is not exposed to any engine but its own", () => {
    setCredential("claude", { envVar: "CLAUDE_CODE_OAUTH_TOKEN", value: "sk-ant-oat01-xyz" });
    assert.deepStrictEqual(getProvisionedAuthEnv("codex"), {});
  });

  // Every runner declares its engine; one that does not gets nothing, because the
  // alternative is guessing which secret it may see.
  test("an unnamed engine gets no credential rather than all of them", () => {
    setCredential("claude", { envVar: "CLAUDE_CODE_OAUTH_TOKEN", value: "sk-ant-oat01-xyz" });
    assert.deepStrictEqual(getProvisionedAuthEnv(undefined), {});
  });

  test("re-provisioning replaces the previous credential rather than accumulating", () => {
    setCredential("claude", { envVar: "CLAUDE_CODE_OAUTH_TOKEN", value: "old" });
    setCredential("claude", { envVar: "CLAUDE_CODE_OAUTH_TOKEN", value: "new" });
    assert.deepStrictEqual(getProvisionedAuthEnv("claude"), { CLAUDE_CODE_OAUTH_TOKEN: "new" });
  });

  // The child's exec-time environment is readable by whoever wrote the prompt, so
  // a stored credential stays out of it until the operator says those callers are
  // trusted. Enforced here and not only at provisioning time.
  test("a stored credential is NOT injected unless completion callers are declared trusted", () => {
    setCredential("claude", { envVar: "CLAUDE_CODE_OAUTH_TOKEN", value: "sk-ant-oat01-xyz" });
    delete process.env[TRUST_COMPLETION_CALLERS_VAR];
    assert.deepStrictEqual(getProvisionedAuthEnv("claude"), {});
    // Still stored — the credential is withheld from children, not discarded.
    assert.strictEqual(hasCredential("claude"), true);
    assert.strictEqual(hasInjectableCredential("claude"), false);
  });

  test("only an affirmative declaration opens injection", () => {
    setCredential("claude", { envVar: "CLAUDE_CODE_OAUTH_TOKEN", value: "v" });
    for (const raw of ["0", "false", "no", "", "  "]) {
      process.env[TRUST_COMPLETION_CALLERS_VAR] = raw;
      assert.deepStrictEqual(getProvisionedAuthEnv("claude"), {}, `raw=${JSON.stringify(raw)}`);
    }
    for (const raw of ["1", "true", "YES", " True "]) {
      process.env[TRUST_COMPLETION_CALLERS_VAR] = raw;
      assert.deepStrictEqual(
        getProvisionedAuthEnv("claude"),
        { CLAUDE_CODE_OAUTH_TOKEN: "v" },
        `raw=${JSON.stringify(raw)}`,
      );
    }
  });

  test("clearing removes the env var so runs fall back to host credentials", () => {
    setCredential("claude", { envVar: "CLAUDE_CODE_OAUTH_TOKEN", value: "sk-ant-oat01-xyz" });
    assert.strictEqual(clearCredential("claude"), true);
    assert.strictEqual(clearCredential("claude"), false);
    assert.strictEqual(hasCredential("claude"), false);
    assert.deepStrictEqual(getProvisionedAuthEnv("claude"), {});
  });

  test("a credential's gateway travels with it, and only with it", () => {
    assert.strictEqual(getProvisionedGateway("codex_custom"), null);

    setCredential("codex_custom", {
      envVar: "CODEX_CUSTOM_API_KEY",
      value: "sk-or-1",
      gateway: { baseUrl: "https://openrouter.ai/api/v1" },
    });
    assert.deepStrictEqual(getProvisionedGateway("codex_custom"), {
      baseUrl: "https://openrouter.ai/api/v1",
    });
    // Routing is as engine-scoped as the key: no other adapter may be pointed at it.
    assert.strictEqual(getProvisionedGateway("codex"), null);

    // Forgetting the key forgets where it was spent — never a half-provisioned
    // engine that still reports somewhere to send requests.
    clearCredential("codex_custom");
    assert.strictEqual(getProvisionedGateway("codex_custom"), null);
  });

  test("a credential snapshot keeps its key and gateway together after reprovisioning", () => {
    setCredential("codex_custom", {
      envVar: "CODEX_CUSTOM_API_KEY",
      value: "sk-or-one",
      gateway: { baseUrl: "https://one.example/v1" },
    });
    const snapshot = getProvisionedCredential("codex_custom");

    setCredential("codex_custom", {
      envVar: "CODEX_CUSTOM_API_KEY",
      value: "sk-or-two",
      gateway: { baseUrl: "https://two.example/v1" },
    });

    assert.deepStrictEqual(snapshot, {
      envVar: "CODEX_CUSTOM_API_KEY",
      value: "sk-or-one",
      gateway: { baseUrl: "https://one.example/v1" },
    });
    assert.deepStrictEqual(getProvisionedCredential("codex_custom"), {
      envVar: "CODEX_CUSTOM_API_KEY",
      value: "sk-or-two",
      gateway: { baseUrl: "https://two.example/v1" },
    });
  });

  test("an undeclared trust boundary withholds the gateway as well as the key", () => {
    // Otherwise a run could be routed at a gateway it has no key for.
    setCredential("codex_custom", {
      envVar: "CODEX_CUSTOM_API_KEY",
      value: "sk-or-1",
      gateway: { baseUrl: "https://openrouter.ai/api/v1" },
    });
    delete process.env[TRUST_COMPLETION_CALLERS_VAR];

    assert.strictEqual(getProvisionedGateway("codex_custom"), null);
    assert.deepStrictEqual(getProvisionedAuthEnv("codex_custom"), {});
  });
});

// Regression: an unattended OS upgrade restarted the proxy, the provisioned
// Claude token went with the process, and the next run failed "Not logged in".
describe("token-store across a restart", () => {
  const CLAUDE = { envVar: "CLAUDE_CODE_OAUTH_TOKEN", value: "token-a" };
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "token-store-"));
    file = path.join(dir, "credentials.json");
    process.env[CREDENTIALS_FILE_VAR] = file;
    process.env[TRUST_COMPLETION_CALLERS_VAR] = "1";
    simulateRestart();
  });
  afterEach(() => {
    delete process.env[PERSIST_CREDENTIALS_VAR];
    delete process.env[CREDENTIALS_FILE_VAR];
    delete process.env[TRUST_COMPLETION_CALLERS_VAR];
    simulateRestart();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("by default nothing is written and a restart drops the credential", () => {
    setCredential("claude", CLAUDE);
    assert.strictEqual(fs.existsSync(file), false);
    simulateRestart();
    assert.strictEqual(hasCredential("claude"), false);
    assert.deepStrictEqual(getProvisionedAuthEnv("claude"), {});
  });

  test("with persistence on, a provisioned credential still reaches runs after a restart", () => {
    process.env[PERSIST_CREDENTIALS_VAR] = "1";
    setCredential("claude", CLAUDE);
    simulateRestart();
    assert.strictEqual(hasInjectableCredential("claude"), true);
    assert.deepStrictEqual(getProvisionedAuthEnv("claude"), { CLAUDE_CODE_OAUTH_TOKEN: "token-a" });
  });

  test("a restored credential is still withheld until callers are declared trusted", () => {
    process.env[PERSIST_CREDENTIALS_VAR] = "1";
    setCredential("claude", CLAUDE);
    simulateRestart();
    delete process.env[TRUST_COMPLETION_CALLERS_VAR];
    assert.strictEqual(hasCredential("claude"), true);
    assert.deepStrictEqual(getProvisionedAuthEnv("claude"), {});
  });

  test("a cleared credential does not come back after a restart", () => {
    process.env[PERSIST_CREDENTIALS_VAR] = "1";
    setCredential("claude", CLAUDE);
    setCredential("codex_custom", { envVar: "CODEX_CUSTOM_API_KEY", value: "k", gateway: { baseUrl: "https://g.example/v1" } });
    assert.strictEqual(clearCredential("claude"), true);
    simulateRestart();
    assert.strictEqual(hasCredential("claude"), false);
    assert.deepStrictEqual(getProvisionedGateway("codex_custom"), { baseUrl: "https://g.example/v1" });

    clearAllCredentials();
    assert.strictEqual(fs.existsSync(file), false);
  });

  test("a failed removal is reported, the credential stops being used, and a retry removes it", (t) => {
    process.env[PERSIST_CREDENTIALS_VAR] = "1";
    setCredential("claude", CLAUDE);
    setCredential("codex_custom", { envVar: "CODEX_CUSTOM_API_KEY", value: "k", gateway: { baseUrl: "https://g.example/v1" } });
    const rename = t.mock.method(fs, "renameSync", () => { throw new Error("EROFS: read-only file system"); });
    assert.throws(() => clearCredential("claude"), /EROFS/);
    assert.deepStrictEqual(getProvisionedAuthEnv("claude"), {});

    // Still failing: the engine is gone from memory, yet the retry still tries the disk.
    assert.throws(() => clearCredential("claude"), /EROFS/);

    rename.mock.restore();
    assert.strictEqual(clearCredential("claude"), false);
    // Nothing left to reconcile, so a further call does not touch the disk.
    const write = t.mock.method(fs, "renameSync");
    assert.strictEqual(clearCredential("claude"), false);
    assert.strictEqual(write.mock.callCount(), 0);
    simulateRestart();
    assert.strictEqual(hasCredential("claude"), false);
    assert.strictEqual(hasCredential("codex_custom"), true);
  });

  test("a failed login save is reconciled by a later removal", (t) => {
    process.env[PERSIST_CREDENTIALS_VAR] = "1";
    setCredential("claude", CLAUDE);
    const rename = t.mock.method(fs, "renameSync", () => { throw new Error("EROFS: read-only file system"); });
    t.mock.method(console, "warn", () => {});
    setCredential("codex_custom", { envVar: "CODEX_CUSTOM_API_KEY", value: "k", gateway: { baseUrl: "https://g.example/v1" } });
    rename.mock.restore();
    // Deleting an engine that was never held still rewrites the stale copy.
    assert.strictEqual(clearCredential("codex"), false);
    simulateRestart();
    assert.strictEqual(hasCredential("codex_custom"), true);
  });

  test("a login survives a failed save for the life of the process", (t) => {
    process.env[PERSIST_CREDENTIALS_VAR] = "1";
    // A directory where the file should be makes the final rename fail.
    fs.mkdirSync(file);
    const warn = t.mock.method(console, "warn", () => {});
    setCredential("claude", CLAUDE);
    assert.deepStrictEqual(getProvisionedAuthEnv("claude"), { CLAUDE_CODE_OAUTH_TOKEN: "token-a" });
    const logged = warn.mock.calls.map(call => String(call.arguments[0]));
    assert.ok(logged.some(line => line.includes("Could not save credentials")));
    assert.ok(logged.every(line => !line.includes("token-a")));
  });
});
