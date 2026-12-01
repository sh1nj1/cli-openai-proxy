import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, stat, mkdir } from "fs/promises";
import { tmpdir } from "os";
import path from "path";
import { clearCredential, loadCredential, saveCredential } from "./credential-store.js";

describe("credential store", () => {
  let dir: string;
  let file: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "tunnel-cred-"));
    file = path.join(dir, "nested", "cred.json");
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("returns null when nothing is stored", async () => {
    assert.equal(await loadCredential(file, "https://c"), null);
  });

  it("round-trips with owner-only permissions", async () => {
    await saveCredential(file, { collavreUrl: "https://c", credential: "secret", gatewayId: 7 });
    assert.deepEqual(await loadCredential(file, "https://c"), { collavreUrl: "https://c", credential: "secret", gatewayId: 7 });
    if (process.platform !== "win32") assert.equal((await stat(file)).mode & 0o777, 0o600);
  });

  it("ignores a credential issued by another Collavre", async () => {
    await saveCredential(file, { collavreUrl: "https://other", credential: "secret" });
    assert.equal(await loadCredential(file, "https://c"), null);
  });

  it("ignores corrupt or incomplete files", async () => {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "{not json");
    assert.equal(await loadCredential(file, "https://c"), null);
    await writeFile(file, "null");
    assert.equal(await loadCredential(file, "https://c"), null);
    await writeFile(file, JSON.stringify({ collavreUrl: "https://c", credential: "" }));
    assert.equal(await loadCredential(file, "https://c"), null);
  });

  it("surfaces read errors other than a missing file", async () => {
    await assert.rejects(loadCredential(dir, "https://c"), /EISDIR/);
  });

  it("clears idempotently", async () => {
    await saveCredential(file, { collavreUrl: "https://c", credential: "secret" });
    await clearCredential(file);
    await clearCredential(file);
    assert.equal(await loadCredential(file, "https://c"), null);
  });
});
