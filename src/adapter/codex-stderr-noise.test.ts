import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { codexFailureMessage, CodexStderrFilter, codexStderrNoise } from "./codex-stderr-noise.js";

const NOISE =
  "2026-01-02T03:04:05.123456Z ERROR codex_core::session: failed to record rollout items: thread 00000000-0000-7000-8000-000000000000 not found";
const REAL = "2026-01-02T03:04:05.123456Z ERROR codex_core::tools::router: error=exec_command failed";
// Shaped like the line Codex logs when its code-mode host resets the HTTP/2
// stream of an in-flight tool call.
const CODE_MODE_RESET =
  "2026-01-02T03:04:05.123456Z ERROR codex_core::tools::router: error=gRPC code-mode execution failed: " +
  "code: 'The service is currently unavailable', message: \"code-mode host transport failed\", " +
  "source: tonic::transport::Error(Transport, hyper::Error(Http2, Error { kind: Reset(StreamId(7), CANCEL, Remote) }))";

// Logged when the model explains a command without asking for escalation.
const APPROVAL_ARGUMENTS =
  "2026-01-02T03:04:05.123456Z ERROR codex_core::tools::router: error=`justification` requires an explicit `sandbox_permissions`; " +
  'use `sandbox_permissions: "require_escalated"` for unsandboxed execution, or omit `justification`.';

describe("codexStderrNoise", () => {
  it("matches only the session teardown notice", () => {
    assert.equal(codexStderrNoise(NOISE), "teardown");
    assert.equal(codexStderrNoise(`  ${NOISE}\r`), "teardown");
    assert.equal(codexStderrNoise(REAL), null);
    assert.equal(codexStderrNoise(`${NOISE} while saving`), null);
    assert.equal(codexStderrNoise(""), null);
  });

  it("matches a code-mode tool call cut off by its host's transport", () => {
    assert.equal(codexStderrNoise(CODE_MODE_RESET), "code_mode_transport");
    assert.equal(codexStderrNoise(`  ${CODE_MODE_RESET}\r`), "code_mode_transport");
  });

  it("matches a tool call refused for its approval arguments", () => {
    assert.equal(codexStderrNoise(APPROVAL_ARGUMENTS), "approval_arguments");
    assert.equal(codexStderrNoise(`  ${APPROVAL_ARGUMENTS}\r`), "approval_arguments");
  });

  it("keeps a refused escalation as an error", () => {
    const denied =
      "2026-01-02T03:04:05.123456Z ERROR codex_core::tools::router: error=approval policy is Never; " +
      "reject command — you cannot ask for escalated permissions if the approval policy is Never";
    assert.equal(codexStderrNoise(denied), null);
    assert.equal(codexStderrNoise(APPROVAL_ARGUMENTS.replace("tools::router", "session")), null);
  });

  it("leaves other code-mode failures as errors", () => {
    const other = (code: string, message: string) =>
      `2026-01-02T03:04:05.123456Z ERROR codex_core::tools::router: error=gRPC code-mode execution failed: code: '${code}', message: "${message}"`;
    assert.equal(codexStderrNoise(other("Internal error", "code-mode host transport failed")), null);
    assert.equal(codexStderrNoise(other("The service is currently unavailable", "script raised")), null);
    assert.equal(codexStderrNoise(CODE_MODE_RESET.replace("ERROR codex_core::tools::router", "ERROR codex_core::session")), null);
  });
});

describe("CodexStderrFilter", () => {
  it("drops the notice from a chunk and keeps every other line", () => {
    const filter = new CodexStderrFilter();
    assert.deepEqual(filter.push(`${NOISE}\n${REAL}\r\n\n${NOISE}\n`), { text: REAL, dropped: ["teardown", "teardown"] });
    assert.deepEqual(filter.push(`${NOISE}\n`), { text: "", dropped: ["teardown"] });
    assert.deepEqual(filter.push("first\nsecond\n"), { text: "first\nsecond", dropped: [] });
    assert.deepEqual(filter.push(" \n"), { text: "", dropped: [] });
    assert.deepEqual(filter.flush(), { text: "", dropped: [] });
  });

  it("names the kind of each dropped line", () => {
    const filter = new CodexStderrFilter();
    assert.deepEqual(filter.push(`${CODE_MODE_RESET}\n${REAL}\n${NOISE}\n`), {
      text: REAL,
      dropped: ["code_mode_transport", "teardown"],
    });
  });

  it("recognises a notice cut across chunks", () => {
    const filter = new CodexStderrFilter();
    const cut = NOISE.indexOf("rollout") + "rollout".length;
    assert.deepEqual(filter.push(`${REAL}\n${NOISE.slice(0, cut)}`), { text: REAL, dropped: [] });
    assert.deepEqual(filter.push(`${NOISE.slice(cut)}\nnext`), { text: "", dropped: ["teardown"] });
    assert.deepEqual(filter.push(" line\n"), { text: "next line", dropped: [] });
  });

  it("flushes the line no newline finished", () => {
    const filter = new CodexStderrFilter();
    assert.deepEqual(filter.push("unfinished"), { text: "", dropped: [] });
    assert.deepEqual(filter.flush(), { text: "unfinished", dropped: [] });
    assert.deepEqual(filter.flush(), { text: "", dropped: [] });

    assert.deepEqual(filter.push(NOISE), { text: "", dropped: [] });
    assert.deepEqual(filter.flush(), { text: "", dropped: ["teardown"] });
  });

  it("does not hold a line that never ends", () => {
    const filter = new CodexStderrFilter();
    const endless = "x".repeat(64 * 1024 + 1);
    assert.deepEqual(filter.push(endless), { text: endless, dropped: [] });
    assert.deepEqual(filter.flush(), { text: "", dropped: [] });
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

  it("looks past a code-mode transport failure the model already received", () => {
    const stderr = `${CODE_MODE_RESET}\n${NOISE}\n${REAL}\n`;
    assert.equal(codexFailureMessage(CODE_MODE_RESET, stderr), REAL);
  });

  it("looks past a refused tool call the model already received", () => {
    assert.equal(codexFailureMessage(APPROVAL_ARGUMENTS, `${APPROVAL_ARGUMENTS}\n${REAL}\n`), REAL);
  });

  it("yields nothing when stderr explains nothing either", () => {
    assert.equal(codexFailureMessage(NOISE, `${NOISE}\nYOLO mode is enabled\n`), undefined);
    assert.equal(codexFailureMessage(NOISE, undefined), undefined);
  });
});
