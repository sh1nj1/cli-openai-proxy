import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { codexFailureMessage, isCodexTeardownNoise, splitCodexTeardownNoise } from "./codex-stderr-noise.js";

const NOISE =
  "2026-01-02T03:04:05.123456Z ERROR codex_core::session: failed to record rollout items: thread 00000000-0000-7000-8000-000000000000 not found";
const REAL = "2026-01-02T03:04:05.123456Z ERROR codex_core::tools::router: error=exec_command failed";

describe("isCodexTeardownNoise", () => {
  it("matches only the session teardown notice", () => {
    assert.equal(isCodexTeardownNoise(NOISE), true);
    assert.equal(isCodexTeardownNoise(`  ${NOISE}\r`), true);
    assert.equal(isCodexTeardownNoise(REAL), false);
    assert.equal(isCodexTeardownNoise(`${NOISE} while saving`), false);
    assert.equal(isCodexTeardownNoise(""), false);
  });
});

describe("splitCodexTeardownNoise", () => {
  it("drops the notice from a chunk and keeps every other line", () => {
    assert.deepEqual(splitCodexTeardownNoise(`${NOISE}\n${REAL}\r\n\n${NOISE}\n`), { text: REAL, dropped: 2 });
    assert.deepEqual(splitCodexTeardownNoise(`${NOISE}\n`), { text: "", dropped: 1 });
    assert.deepEqual(splitCodexTeardownNoise("first\nsecond\n"), { text: "first\nsecond", dropped: 0 });
    assert.deepEqual(splitCodexTeardownNoise(" \n"), { text: "", dropped: 0 });
  });
});

describe("codexFailureMessage", () => {
  it("keeps a message that explains the failure", () => {
    assert.equal(codexFailureMessage(" codex: missing credentials ", NOISE), "codex: missing credentials");
  });

  it("has nothing to say without a message", () => {
    assert.equal(codexFailureMessage(undefined, REAL), undefined);
    assert.equal(codexFailureMessage(null, REAL), undefined);
    assert.equal(codexFailureMessage("  ", REAL), undefined);
  });

  it("replaces the notice with the stderr line that explains the failure", () => {
    const stderr = `YOLO mode is enabled\n[paperclip] note\n${NOISE}\n${REAL}\n`;
    assert.equal(codexFailureMessage(NOISE, stderr), REAL);
  });

  it("yields nothing when stderr explains nothing either", () => {
    assert.equal(codexFailureMessage(NOISE, `${NOISE}\nYOLO mode is enabled\n`), undefined);
    assert.equal(codexFailureMessage(NOISE, undefined), undefined);
  });
});
