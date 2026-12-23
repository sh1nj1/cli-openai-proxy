import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { codexApprovalGuidanceArgs, codexConfigPaths } from "./codex-approval-guidance.js";

async function withDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "codex-guidance-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("tells the model to leave approval arguments out, as one TOML string", async () => {
  await withDir(async (dir) => {
    const config = path.join(dir, "config.toml");
    await writeFile(config, 'model = "some-model"\n');

    const args = await codexApprovalGuidanceArgs([config, path.join(dir, "missing.toml")]);

    assert.equal(args.length, 2);
    assert.equal(args[0], "-c");
    const [key, ...value] = args[1].split("=");
    assert.equal(key, "developer_instructions");
    const text = JSON.parse(value.join("=")) as string;
    for (const argument of ["justification", "sandbox_permissions", "prefix_rule"]) {
      assert.ok(text.includes(argument), `${argument} is named`);
    }
  });
});

test("never replaces developer instructions the operator configured", async () => {
  await withDir(async (dir) => {
    const config = path.join(dir, "config.toml");
    await writeFile(config, 'developer_instructions = "Answer in Korean."\n');

    assert.deepEqual(await codexApprovalGuidanceArgs([path.join(dir, "missing.toml"), config]), []);
  });
});

test("a config that cannot be inspected is assumed to hold instructions", async () => {
  await withDir(async (dir) => {
    // Reading a directory fails with something other than "not found".
    assert.deepEqual(await codexApprovalGuidanceArgs([dir]), []);
  });
});

test("a path below a plain file counts as missing", async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, ".codex");
    await writeFile(file, "");
    assert.equal((await codexApprovalGuidanceArgs([path.join(file, "config.toml")])).length, 2);
  });
});

test("looks at the system, home and project config layers", async () => {
  await withDir(async (dir) => {
    const cwd = path.join(dir, "project", "nested");
    await mkdir(cwd, { recursive: true });

    const paths = codexConfigPaths([path.join(dir, "home"), undefined], cwd);

    for (const expected of [
      path.join("/etc", "codex", "config.toml"),
      path.join(dir, "home", "config.toml"),
      path.join(cwd, ".codex", "config.toml"),
      path.join(dir, "project", ".codex", "config.toml"),
    ]) {
      assert.ok(paths.includes(expected), expected);
    }
  });
});
