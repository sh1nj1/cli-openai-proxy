import { test, describe } from "node:test";
import assert from "node:assert/strict";
import type { AdapterExecutionResult } from "@paperclipai/adapter-utils";
import { adapterRunError, openaiErrorFromError } from "./adapter-error.js";

const failed = (over: Partial<AdapterExecutionResult>): AdapterExecutionResult =>
  ({ exitCode: 1, signal: null, timedOut: false, ...over }) as AdapterExecutionResult;

describe("adapter-error: engine auth classification", () => {
  // The caller must be able to tell "the CLI needs logging in" (drive /v1/auth)
  // apart from "your key is wrong" (fix the Authorization header). Both are 401,
  // so only the code distinguishes them.
  test("an unauthenticated CLI is engine_unauthenticated, not invalid_api_key", () => {
    const err = adapterRunError("Please run /login", failed({ errorCode: "claude_auth_required" }), "claude");
    const shape = openaiErrorFromError(err);

    assert.equal(shape.status, 401);
    assert.equal(shape.code, "engine_unauthenticated");
    assert.notEqual(shape.code, "invalid_api_key");
  });

  test("the failing engine is named so the caller knows which login flow to open", () => {
    assert.equal(openaiErrorFromError(
      adapterRunError("x", failed({ errorCode: "claude_auth_required" }), "codex"),
    ).engine, "codex");
  });

  test("only the Codex re-login prompt triggers token refresh authentication", () => {
    const message = "Your access token could not be refreshed. Please log out and sign in again.";
    assert.equal(adapterRunError(message, failed({}), "codex_custom").openai.status, 500);
    const transient = "Your access token could not be refreshed. Please try again later.";
    assert.equal(adapterRunError(transient, failed({ errorFamily: "transient_upstream" }), "codex").openai.status, 429);
  });

  for (const message of [
    "Your access token could not be refreshed because your refresh token has expired. Please log out and sign in again.",
    "Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.",
    "Your access token could not be refreshed because your refresh token was revoked. Please log out and sign in again.",
    "Your access token could not be refreshed because you have since logged out or signed in to another account. Please sign in again.",
    "Error loading config.toml: Your authentication session could not be refreshed automatically. Please log out and sign in again.",
    "unexpected status 401 Unauthorized: Could not parse your authentication token. Please try signing in again., url: https://example.test/models",
  ]) {
    test(`Codex sign-in request is engine_unauthenticated: ${message.slice(0, 100)}`, () => {
      const shape = openaiErrorFromError(adapterRunError(message, failed({}), "codex"));
      assert.equal(shape.status, 401);
      assert.equal(shape.code, "engine_unauthenticated");
      assert.equal(shape.engine, "codex");
      assert.equal(shape.message, message);
      assert.equal(adapterRunError(message, failed({}), "codex_custom").openai.status, 500);
    });
  }

  test("a Codex auth failure that does not ask for a sign-in stays a server error", () => {
    for (const message of [
      "unexpected status 401 Unauthorized: Missing scope for this request.",
      "Your access token could not be refreshed because the server is unavailable. Please try again later.",
      "Error loading config.toml: Your authentication session could not be refreshed automatically. Please try again later.",
    ]) {
      assert.equal(adapterRunError(message, failed({}), "codex").openai.status, 500);
    }
  });

  test("engine is omitted for failures that are not an auth problem", () => {
    const quota = adapterRunError("limit", failed({ errorCode: "provider_quota" }), "claude");
    assert.equal(openaiErrorFromError(quota).engine, undefined);
    assert.equal(openaiErrorFromError(quota).status, 429);
  });

  test("a plain Error stays an internal 500 with no engine", () => {
    const shape = openaiErrorFromError(new Error("spawn failed"));
    assert.equal(shape.status, 500);
    assert.equal(shape.engine, undefined);
  });
});

describe("adapter-error: model capacity is not a usage limit", () => {
  const capacity = "Selected model is at capacity. Please try a different model.";

  test("a codex model at capacity is a transient rate_limit_exceeded, not insufficient_quota", () => {
    const shape = openaiErrorFromError(
      adapterRunError(capacity, failed({ errorCode: "provider_quota", errorFamily: "provider_quota" }), "codex"),
    );
    assert.equal(shape.status, 429);
    assert.equal(shape.code, "rate_limit_exceeded");
    assert.equal(shape.type, "rate_limit_exceeded");
  });

  test("stream retries that end at capacity are classified the same way", () => {
    const message = `Reconnecting... 5/5 (${capacity})`;
    const shape = openaiErrorFromError(adapterRunError(message, failed({ errorFamily: "provider_quota" }), "codex"));
    assert.equal(shape.code, "rate_limit_exceeded");
  });

  test("a real usage limit stays insufficient_quota", () => {
    const limit = "You've hit your usage limit for GPT-5. Switch to another model now, or try again at 4:10 PM.";
    const shape = openaiErrorFromError(adapterRunError(limit, failed({ errorCode: "provider_quota" }), "codex"));
    assert.equal(shape.code, "insufficient_quota");
  });

  test("a dated reset keeps the quota classification even beside capacity wording", () => {
    const retryNotBefore = new Date(Date.now() + 60_000).toISOString();
    const shape = openaiErrorFromError(
      adapterRunError(capacity, failed({ errorCode: "provider_quota", retryNotBefore }), "codex"),
    );
    assert.equal(shape.code, "insufficient_quota");
    assert.ok((shape.retryAfterSeconds ?? 0) > 0);
  });

  test("an internal failure stays a 500 server_error", () => {
    const shape = openaiErrorFromError(adapterRunError("Codex exited with code 1", failed({}), "codex"));
    assert.equal(shape.status, 500);
    assert.equal(shape.type, "server_error");
  });
});
