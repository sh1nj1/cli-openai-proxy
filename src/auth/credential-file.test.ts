import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { readCredentialFile, writeCredentialFile } from "./credential-file.js";
import type { StoredCredential } from "./types.js";

const CLAUDE: StoredCredential = { envVar: "CLAUDE_CODE_OAUTH_TOKEN", value: "token-a" };
const CUSTOM: StoredCredential = {
  envVar: "CODEX_CUSTOM_API_KEY",
  value: "key-b",
  gateway: { baseUrl: "https://gateway.example/v1" },
};

describe("credential-file", () => {
  let dir: string;
  let file: string;
  let warnings: string[];
  const realWarn = console.warn;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "credential-file-"));
    // Nested, so the write also has to create the directory.
    file = path.join(dir, "state", "credentials.json");
    warnings = [];
    console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")); };
  });
  afterEach(() => {
    console.warn = realWarn;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const writeRaw = (content: string, mode = 0o600) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, { mode });
    fs.chmodSync(file, mode);
  };
  const saved = (credentials: unknown) => JSON.stringify({ version: 1, credentials });

  test("a written set reads back intact, gateway included", () => {
    writeCredentialFile(file, new Map([["claude", CLAUDE], ["codex_custom", CUSTOM]]));
    assert.deepEqual([...readCredentialFile(file)], [["claude", CLAUDE], ["codex_custom", CUSTOM]]);
    assert.deepEqual(warnings, []);
  });

  test("the file and its directory are owner-only, and no temp file is left behind", () => {
    writeCredentialFile(file, new Map([["claude", CLAUDE]]));
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ["credentials.json"]);
  });

  test("an empty set removes the file so a cleared credential leaves nothing at rest", () => {
    writeCredentialFile(file, new Map([["claude", CLAUDE]]));
    writeCredentialFile(file, new Map());
    assert.equal(fs.existsSync(file), false);
    // Removing what was never written is not an error.
    writeCredentialFile(file, new Map());
  });

  test("a missing file is an empty store, silently", () => {
    assert.equal(readCredentialFile(file).size, 0);
    assert.deepEqual(warnings, []);
  });

  test("a file other users can access is refused", () => {
    writeRaw(saved({ claude: CLAUDE }), 0o644);
    assert.equal(readCredentialFile(file).size, 0);
    assert.match(warnings[0], /accessible to other users/);
  });

  test("a symlink is refused rather than followed", () => {
    const target = path.join(dir, "elsewhere.json");
    fs.writeFileSync(target, saved({ claude: CLAUDE }), { mode: 0o600 });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.symlinkSync(target, file);
    assert.equal(readCredentialFile(file).size, 0);
    assert.match(warnings[0], /symbolic link/);
  });

  test("a file owned by another user is refused", (t) => {
    writeRaw(saved({ claude: CLAUDE }));
    const owner = fs.statSync(file).uid;
    t.mock.method(process as { getuid: () => number }, "getuid", () => owner + 1);
    assert.equal(readCredentialFile(file).size, 0);
    assert.match(warnings[0], /owned by another user/);
  });

  test("ownership is not checked where the platform has no uid", () => {
    writeRaw(saved({ claude: CLAUDE }));
    const getuid = process.getuid;
    process.getuid = undefined;
    try {
      assert.equal(readCredentialFile(file).size, 1);
    } finally {
      process.getuid = getuid;
    }
  });

  test("unparseable or unrecognized content is ignored without echoing it", () => {
    for (const content of ["{not json", "null", saved(null), JSON.stringify({ version: 2, credentials: { claude: CLAUDE } })]) {
      writeRaw(content);
      assert.equal(readCredentialFile(file).size, 0, content);
    }
    assert.equal(warnings.length, 4);
    assert.ok(warnings.every(w => !w.includes("token-a")));
  });

  // JSON.parse quotes the text around a syntax error; here that text is a secret.
  test("a syntax error does not echo the parser's excerpt of the file", () => {
    writeRaw('{"version":1,"credentials":{"claude":{"envVar":"X","value":token-a"}}}');
    assert.equal(readCredentialFile(file).size, 0);
    assert.deepEqual(warnings, ["[Auth] Ignoring saved credentials: it is not valid JSON"]);
  });

  test("a read failure is reported by its code alone", (t) => {
    writeRaw(saved({ claude: CLAUDE }));
    t.mock.method(fs, "readFileSync", () => { throw Object.assign(new Error("EIO: token-a"), { code: "EIO" }); });
    assert.equal(readCredentialFile(file).size, 0);
    assert.deepEqual(warnings, ["[Auth] Ignoring saved credentials: it could not be read (EIO)"]);
  });

  test("a non-Error failure is still reported", (t) => {
    writeRaw(saved({ claude: CLAUDE }));
    t.mock.method(fs, "readFileSync", () => { throw "boom"; });
    assert.equal(readCredentialFile(file).size, 0);
    assert.match(warnings[0], /could not be read \(unknown error\)/);
  });

  test("malformed entries are dropped while well-formed ones survive", () => {
    writeRaw(saved({
      claude: CLAUDE,
      notAnObject: "x",
      noValue: { envVar: "A", value: "" },
      noEnvVar: { envVar: 1, value: "v" },
      // A key without its gateway would be spent at the wrong endpoint.
      brokenGateway: { envVar: "A", value: "v", gateway: {} },
      nullGateway: { envVar: "A", value: "v", gateway: null },
    }));
    assert.deepEqual([...readCredentialFile(file).keys()], ["claude"]);
  });

  test("a directory in place of the file is refused", () => {
    fs.mkdirSync(file, { recursive: true });
    assert.equal(readCredentialFile(file).size, 0);
    assert.match(warnings[0], /not a regular file/);
  });

  test("a stale temp file, even a symlink, is replaced rather than written through", () => {
    const target = path.join(dir, "elsewhere");
    fs.writeFileSync(target, "untouched");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.symlinkSync(target, `${file}.${process.pid}.tmp`);
    writeCredentialFile(file, new Map([["claude", CLAUDE]]));
    assert.equal(fs.readFileSync(target, "utf-8"), "untouched");
    assert.equal(readCredentialFile(file).get("claude")?.value, "token-a");
  });

  test("a temp path planted after clean-up is not written through", (t) => {
    const target = path.join(dir, "elsewhere");
    fs.writeFileSync(target, "untouched");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.symlinkSync(target, `${file}.${process.pid}.tmp`);
    // Simulate the race: the clean-up runs but the planted link survives it.
    t.mock.method(fs, "rmSync", () => {});
    assert.throws(() => writeCredentialFile(file, new Map([["claude", CLAUDE]])), /EEXIST/);
    assert.equal(fs.readFileSync(target, "utf-8"), "untouched");
  });

  test("a failed write cleans up its temp file and reports the failure", (t) => {
    t.mock.method(fs, "renameSync", () => { throw new Error("rename refused"); });
    assert.throws(() => writeCredentialFile(file, new Map([["claude", CLAUDE]])), /rename refused/);
    assert.deepEqual(fs.readdirSync(path.dirname(file)), []);
  });
});
