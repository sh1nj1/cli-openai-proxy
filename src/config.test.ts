import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  getBgWaitCeilingMs,
  getTerminalResultGraceMs,
  DEFAULT_BG_WAIT_CEILING_MS,
  getTimeoutMs,
  DEFAULT_TIMEOUT_MS,
  PROXY_ONLY_SECRET_VARS,
  addProxySecretKeys,
  setProxySecret,
  takeProxySecret,
  blankedProxySecrets,
  resetCapturedProxySecrets,
  getProvisionerEndpoint,
  getWorkerConnectTimeoutMs,
  userWorkerModeEnabled,
  persistsCredentials,
  getCredentialsFile,
  PERSIST_CREDENTIALS_VAR,
  CREDENTIALS_FILE_VAR,
} from "./config.js";
import { homedir } from "os";
import path from "path";

const ENV_KEY = "CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS";

describe("getBgWaitCeilingMs", () => {
  let original: string | undefined;

  beforeEach(() => {
    original = process.env[ENV_KEY];
  });

  afterEach(() => {
    if (original === undefined) delete process.env[ENV_KEY];
    else process.env[ENV_KEY] = original;
  });

  it("defaults to no ceiling (0 = wait until subagents finish)", () => {
    delete process.env[ENV_KEY];
    assert.equal(getBgWaitCeilingMs(), DEFAULT_BG_WAIT_CEILING_MS);
    assert.equal(getBgWaitCeilingMs(), 0);
  });

  it("honors a user-set positive value", () => {
    process.env[ENV_KEY] = "1800000";
    assert.equal(getBgWaitCeilingMs(), 1800000);
  });

  it("treats 0 as valid (unlimited), not as a fallback trigger", () => {
    process.env[ENV_KEY] = "0";
    assert.equal(getBgWaitCeilingMs(), 0);
  });

  it("falls back to the default on empty or non-numeric values", () => {
    process.env[ENV_KEY] = "";
    assert.equal(getBgWaitCeilingMs(), DEFAULT_BG_WAIT_CEILING_MS);
    process.env[ENV_KEY] = "not-a-number";
    assert.equal(getBgWaitCeilingMs(), DEFAULT_BG_WAIT_CEILING_MS);
    process.env[ENV_KEY] = "-5";
    assert.equal(getBgWaitCeilingMs(), DEFAULT_BG_WAIT_CEILING_MS);
  });
});

describe("getTimeoutMs", () => {
  let original: string | undefined;

  beforeEach(() => {
    original = process.env.TIMEOUT;
  });

  afterEach(() => {
    if (original === undefined) delete process.env.TIMEOUT;
    else process.env.TIMEOUT = original;
  });

  it("defaults to no timeout (0 = run until the subprocess exits)", () => {
    delete process.env.TIMEOUT;
    assert.equal(getTimeoutMs(), DEFAULT_TIMEOUT_MS);
    assert.equal(getTimeoutMs(), 0);
  });

  it("honors a user-set positive bound", () => {
    process.env.TIMEOUT = "6000000";
    assert.equal(getTimeoutMs(), 6000000);
  });

  it("falls back to no timeout on empty, zero, or invalid values", () => {
    process.env.TIMEOUT = "";
    assert.equal(getTimeoutMs(), DEFAULT_TIMEOUT_MS);
    process.env.TIMEOUT = "0";
    assert.equal(getTimeoutMs(), DEFAULT_TIMEOUT_MS);
    process.env.TIMEOUT = "not-a-number";
    assert.equal(getTimeoutMs(), DEFAULT_TIMEOUT_MS);
  });
});

/**
 * The keys that authenticate callers TO the proxy must not be inherited by the
 * CLI children a completion spawns: those run with permissions skipped, so a
 * caller can simply ask the model to print its environment.
 */
describe("proxy-only secrets", () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of PROXY_ONLY_SECRET_VARS) saved[key] = process.env[key];
    // The capture is module state and now outlives a take; without this a case
    // would read the value a previous one captured.
    resetCapturedProxySecrets();
  });

  afterEach(() => {
    for (const key of PROXY_ONLY_SECRET_VARS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    resetCapturedProxySecrets();
  });

  it("takeProxySecret returns the value and removes it from the environment", () => {
    process.env.AUTH_ADMIN_KEYS = "admin-1,admin-2";
    assert.equal(takeProxySecret("AUTH_ADMIN_KEYS"), "admin-1,admin-2");
    assert.equal(
      "AUTH_ADMIN_KEYS" in process.env,
      false,
      "the variable must be gone, not merely emptied — a child inherits either way",
    );
  });

  it("takeProxySecret is a no-op for an unset variable", () => {
    delete process.env.API_KEYS;
    assert.equal(takeProxySecret("API_KEYS"), undefined);
  });

  it("takeProxySecret answers from the capture once the variable is gone", () => {
    process.env.API_KEYS = "sk-one";
    takeProxySecret("API_KEYS");

    assert.equal(
      takeProxySecret("API_KEYS"),
      "sk-one",
      "a re-init must not see nothing merely because the first init removed the variable",
    );
    assert.equal("API_KEYS" in process.env, false, "and it must stay out of the environment");
  });

  it("takeProxySecret prefers a value re-set after the capture", () => {
    process.env.API_KEYS = "sk-one";
    takeProxySecret("API_KEYS");

    process.env.API_KEYS = "sk-two";
    assert.equal(takeProxySecret("API_KEYS"), "sk-two", "an operator re-setting the variable means to change the keys");
    assert.equal(takeProxySecret("API_KEYS"), "sk-two", "and the capture now holds the newer value");
  });

  it("addProxySecretKeys merges into the configured list and removes it from the environment", () => {
    process.env.AUTH_ADMIN_KEYS = " ops , ";
    addProxySecretKeys("AUTH_ADMIN_KEYS", ["handed-out", "ops"]);
    assert.equal(takeProxySecret("AUTH_ADMIN_KEYS"), "ops,handed-out");
    assert.equal("AUTH_ADMIN_KEYS" in process.env, false);
    delete process.env.API_KEYS;
    addProxySecretKeys("API_KEYS", ["only"]);
    assert.equal(takeProxySecret("API_KEYS"), "only");
  });

  it("setProxySecret replaces the configured value and removes it from the environment", () => {
    process.env.USER_IDENTITY_HMAC_SECRET = "old";
    setProxySecret("USER_IDENTITY_HMAC_SECRET", "new");
    assert.equal(takeProxySecret("USER_IDENTITY_HMAC_SECRET"), "new");
    assert.equal("USER_IDENTITY_HMAC_SECRET" in process.env, false);
  });

  it("blankedProxySecrets shadows every proxy-only key with an empty value", () => {
    const blanked = blankedProxySecrets();
    for (const key of PROXY_ONLY_SECRET_VARS) assert.equal(blanked[key], "");
  });
});

describe("per-user worker configuration", () => {
  const keys = [
    "USER_WORKER_MODE",
    "USER_WORKER_PROVISIONER_ENDPOINT",
    "USER_WORKER_CONNECT_TIMEOUT_MS",
  ] as const;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of keys) saved[key] = process.env[key];
  });

  afterEach(() => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  it("enables worker mode only for explicit affirmative values", () => {
    delete process.env.USER_WORKER_MODE;
    assert.equal(userWorkerModeEnabled(), false);
    process.env.USER_WORKER_MODE = " Enabled ";
    assert.equal(userWorkerModeEnabled(), true);
    process.env.USER_WORKER_MODE = "off";
    assert.equal(userWorkerModeEnabled(), false);
  });

  it("selects platform IPC defaults and honors an override", () => {
    delete process.env.USER_WORKER_PROVISIONER_ENDPOINT;
    assert.equal(getProvisionerEndpoint("linux"), "/run/cli-openai-proxy/provisioner.sock");
    assert.equal(getProvisionerEndpoint("win32"), "\\\\.\\pipe\\cli-openai-proxy-provisioner");
    process.env.USER_WORKER_PROVISIONER_ENDPOINT = " /tmp/custom.sock ";
    assert.equal(getProvisionerEndpoint("linux"), "/tmp/custom.sock");
  });

  it("validates the worker connection timeout", () => {
    delete process.env.USER_WORKER_CONNECT_TIMEOUT_MS;
    assert.equal(getWorkerConnectTimeoutMs(), 15_000);
    process.env.USER_WORKER_CONNECT_TIMEOUT_MS = "2500";
    assert.equal(getWorkerConnectTimeoutMs(), 2500);
    for (const invalid of ["0", "-1", "not-a-number"]) {
      process.env.USER_WORKER_CONNECT_TIMEOUT_MS = invalid;
      assert.equal(getWorkerConnectTimeoutMs(), 15_000);
    }
  });
});

describe("getTerminalResultGraceMs", () => {
  const saved = process.env.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS;
  afterEach(() => {
    if (saved === undefined) delete process.env.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS;
    else process.env.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS = saved;
  });

  it("never kills a run the unbounded bg-wait is still keeping alive", () => {
    delete process.env.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS;
    assert.equal(getTerminalResultGraceMs(), 2 ** 31 - 1);
  });

  it("outlasts a bounded bg-wait ceiling", () => {
    process.env.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS = "600000";
    assert.equal(getTerminalResultGraceMs(), 660000);
  });

  it("stays within setTimeout's range", () => {
    process.env.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS = String(2 ** 31);
    assert.equal(getTerminalResultGraceMs(), 2 ** 31 - 1);
  });
});

describe("credential persistence settings", () => {
  afterEach(() => {
    delete process.env[PERSIST_CREDENTIALS_VAR];
    delete process.env[CREDENTIALS_FILE_VAR];
  });

  // Writing a secret to disk is a custody change, so it is never the default.
  it("is off unless affirmatively enabled", () => {
    assert.equal(persistsCredentials(), false);
    for (const raw of ["0", "false", "", "off"]) {
      process.env[PERSIST_CREDENTIALS_VAR] = raw;
      assert.equal(persistsCredentials(), false, raw);
    }
    for (const raw of ["1", "true", " YES "]) {
      process.env[PERSIST_CREDENTIALS_VAR] = raw;
      assert.equal(persistsCredentials(), true, raw);
    }
  });

  it("saves beside the proxy's other per-user state unless a path is given", () => {
    assert.equal(getCredentialsFile(), path.join(homedir(), ".cli-openai-proxy", "credentials.json"));
    process.env[CREDENTIALS_FILE_VAR] = "  ";
    assert.equal(getCredentialsFile(), path.join(homedir(), ".cli-openai-proxy", "credentials.json"));
    process.env[CREDENTIALS_FILE_VAR] = " /srv/creds.json ";
    assert.equal(getCredentialsFile(), "/srv/creds.json");
  });
});
