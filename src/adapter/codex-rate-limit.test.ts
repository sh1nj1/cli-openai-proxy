import { test } from "node:test";
import assert from "node:assert/strict";
import type { AdapterExecutionResult } from "@paperclipai/adapter-utils";
import { isCodexProviderQuotaError, isCodexTransientUpstreamError } from "@paperclipai/adapter-codex-local/server";
import { classifyCodexRateLimit } from "./codex-rate-limit.js";

const RATE_LIMITED = "exceeded retry limit, last status: 429 Too Many Requests, request id: test-request";

const failed = (over: Partial<AdapterExecutionResult> = {}): AdapterExecutionResult =>
  ({ exitCode: 1, signal: null, timedOut: false, errorCode: null, errorFamily: null, ...over }) as AdapterExecutionResult;

test("the bundled adapter leaves Codex's plain 429 unclassified", () => {
  // Why this module exists. If an adapter upgrade breaks this, drop the module.
  const input = { stdout: "", stderr: "", errorMessage: RATE_LIMITED };
  assert.equal(isCodexTransientUpstreamError(input), false);
  assert.equal(isCodexProviderQuotaError(input), false);
});

test("a plain 429 becomes a transient upstream failure", () => {
  const result = failed({ errorMessage: RATE_LIMITED });
  const classified = classifyCodexRateLimit(RATE_LIMITED, result);
  assert.equal(classified.errorFamily, "transient_upstream");
  assert.equal(classified.errorMessage, RATE_LIMITED);
  assert.equal(result.errorFamily, null, "the adapter's result is not mutated");
});

test("a 429 wrapped in a reconnect notice is recognized too", () => {
  const classified = classifyCodexRateLimit(`Reconnecting... 5/5 (${RATE_LIMITED})`, failed());
  assert.equal(classified.errorFamily, "transient_upstream");
});

test("a classification the adapter already made wins", () => {
  for (const result of [
    failed({ errorCode: "provider_quota", errorFamily: "provider_quota" }),
    failed({ errorFamily: "provider_quota" }),
    failed({ errorCode: "duplex_channel_lost" }),
  ]) {
    assert.equal(classifyCodexRateLimit(RATE_LIMITED, result), result);
  }
});

test("other failures stay unclassified", () => {
  for (const message of [
    "exceeded retry limit, last status: 500 Internal Server Error",
    "exceeded retry limit, last status: 401 Unauthorized",
    "Quota exceeded. Check your plan and billing details.",
    "Codex exited with code 1",
    "tool output mentioned 429 Too Many Requests",
  ]) {
    const result = failed({ errorMessage: message });
    assert.equal(classifyCodexRateLimit(message, result), result, message);
  }
});
