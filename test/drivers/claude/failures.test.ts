// What a Claude result says of how its turn ended (`failureFromResult`): a
// failure, its class and its message, or none for a turn that completed.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { failureFromResult } from "../../../src/drivers/claude/mapping.ts";
import type { ClaudeRateLimitInfo, ClaudeResultMessage } from "../../../src/drivers/claude/sdk.ts";

const ANSWER = "**Nothing you see has changed yet.**\n\nThe fix is merged.";
const NOTICE = "You've hit your limit · resets 3am";
const REJECTED: ClaudeRateLimitInfo = { status: "rejected", resetsAt: 1_900_000_000, rateLimitType: "five_hour", utilization: 1 };

function result(fields: Partial<ClaudeResultMessage> = {}): ClaudeResultMessage {
  return {
    type: "result",
    subtype: "success",
    uuid: "00000000-0000-4000-8000-000000000001",
    session_id: "00000000-0000-4000-8000-000000000002",
    is_error: false,
    num_turns: 1,
    total_cost_usd: 0,
    usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    stop_reason: "end_turn",
    ...fields,
  };
}

describe("failureFromResult", () => {
  test("a turn that answered completed, also after a rejected rate limit", () => {
    assert.equal(failureFromResult(result({ result: ANSWER }), { assistantText: ANSWER }), undefined);
    assert.equal(failureFromResult(result({ result: ANSWER }), { assistantText: ANSWER, rejectedLimit: REJECTED }), undefined);
  });

  test("a turn that ended with Claude Code's limit notice failed with usage_limit, whatever the result says of an error", () => {
    const resetAt = new Date(1_900_000_000_000).toISOString();
    const refused = failureFromResult(result({ is_error: true, api_error_status: 429, result: NOTICE, terminal_reason: "api_error" }), { assistantError: "rate_limit", assistantText: NOTICE, rejectedLimit: REJECTED });
    assert.deepEqual(refused, { class: "usage_limit", message: NOTICE, code: "rate_limit", retryable: true, resetAt });
    // A result that reports no error: the notice by the message's error, or by its words.
    assert.deepEqual(failureFromResult(result({ result: NOTICE }), { assistantError: "rate_limit", assistantText: NOTICE, rejectedLimit: REJECTED }), refused);
    assert.deepEqual(failureFromResult(result({ result: NOTICE }), { assistantText: NOTICE, rejectedLimit: REJECTED }), refused);
    // With no rejected rate limit, a result that reports no error is a reply: its words alone prove nothing.
    assert.equal(failureFromResult(result({ result: NOTICE }), { assistantText: NOTICE }), undefined);
  });

  test("a failed result after a rejected rate limit is usage_limit", () => {
    const failure = failureFromResult(result({ is_error: true, result: "API Error: the request was refused", terminal_reason: "api_error" }), { assistantText: "API Error: the request was refused", rejectedLimit: REJECTED });
    assert.equal(failure?.class, "usage_limit");
    assert.equal(failure?.message, "API Error: the request was refused");
  });

  test("the reply is never the failure's message: only an error's message gives its text", () => {
    // A result that failed and names no error, after a reply.
    const unnamed = failureFromResult(result({ subtype: "error_during_execution", is_error: true, errors: [] }), { assistantText: ANSWER });
    assert.deepEqual(unnamed, { class: "provider_error", message: "Claude Code ended the turn with error_during_execution", code: "error_during_execution", retryable: false });
    // The same result after an error's message says that message.
    const named = failureFromResult(result({ subtype: "error_during_execution", is_error: true, errors: [] }), { assistantError: "server_error", assistantText: "API Error: 500 overloaded" });
    assert.deepEqual(named, { class: "provider_error", message: "API Error: 500 overloaded", code: "server_error", retryable: true });
    // The result's own errors come first.
    assert.equal(failureFromResult(result({ subtype: "error_max_turns", is_error: true, errors: ["Reached the turn limit"] }), { assistantText: ANSWER })?.message, "Reached the turn limit");
  });
});
