import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  MAX_SUMMARY_TOOL_OUTPUT_CHARS,
  measureContext,
  planCompaction,
  SUMMARY_PREFIX,
  summarizerInput,
} from "../src/context";
import type { ChatMessage, ToolDefinition } from "../src/llm";

describe("token estimate fallback", () => {
  const estimatedTokens = (messages: readonly ChatMessage[], tools?: readonly ToolDefinition[]) =>
    measureContext(messages, tools).tokens;

  it("returns zero for an empty transcript", () => {
    assert.deepEqual(measureContext([]), { tokens: 0, source: "estimate" });
  });

  it("scales with content, per-message overhead, and tool call arguments", () => {
    const short = estimatedTokens([{ role: "user", content: "hi" }]);
    const long = estimatedTokens([{ role: "user", content: "x".repeat(400) }]);
    assert.ok(long > short);
    assert.equal(long - short, 99, "400 chars is 100 tokens vs 1 token for 'hi'");

    const plain = estimatedTokens([{ role: "assistant", content: "ok" }]);
    const withCall = estimatedTokens([
      {
        role: "assistant",
        content: "ok",
        tool_calls: [
          { id: "call_1", type: "function", function: { name: "read", arguments: '{"path":"a.txt"}' } },
        ],
      },
    ]);
    assert.ok(withCall > plain, "tool call id/name/arguments count toward the estimate");
  });

  it("adds a fixed overhead per message", () => {
    const one = estimatedTokens([{ role: "user", content: "x".repeat(4) }]);
    const two = estimatedTokens([
      { role: "user", content: "x".repeat(4) },
      { role: "assistant", content: "x".repeat(4) },
    ]);
    assert.equal(one, 5);
    assert.equal(two, 10);
  });

  it("counts tool definitions when supplied", () => {
    const tools: ToolDefinition[] = [
      {
        type: "function",
        function: {
          name: "read",
          description: "read a file",
          parameters: { type: "object", properties: { path: { type: "string" } } },
        },
      },
    ];
    const messages: ChatMessage[] = [{ role: "user", content: "hi" }];
    assert.ok(estimatedTokens(messages, tools) > estimatedTokens(messages));
  });
});

describe("measureContext", () => {
  it("uses the last assistant usage plus an estimate for trailing messages", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: "answer",
        usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
      },
      { role: "user", content: "x".repeat(400) },
    ];
    const measurement = measureContext(messages);
    assert.equal(measurement.source, "usage");
    assert.equal(measurement.tokens, 120 + 104, "usage total plus 400 chars / 4 + overhead");
  });

  it("falls back to prompt + completion when totalTokens is zero", () => {
    const messages: ChatMessage[] = [
      {
        role: "assistant",
        content: "answer",
        usage: { promptTokens: 100, completionTokens: 20, totalTokens: 0 },
      },
    ];
    assert.deepEqual(measureContext(messages), { tokens: 120, source: "usage" });
  });

  it("ignores zero usage and estimates all messages including tool definitions", () => {
    const tools: ToolDefinition[] = [
      {
        type: "function",
        function: { name: "read", description: "read a file", parameters: {} },
      },
    ];
    const messages: ChatMessage[] = [
      { role: "system", content: "prompt" },
      {
        role: "assistant",
        content: "answer",
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      },
    ];
    const measurement = measureContext(messages, tools);
    assert.equal(measurement.source, "estimate");
    const chars =
      "prompt".length + "answer".length + JSON.stringify(tools).length;
    assert.equal(measurement.tokens, Math.ceil(chars / 4) + messages.length * 4);
  });
});

describe("planCompaction", () => {
  const summaryTurn: ChatMessage = {
    role: "assistant",
    content: `${SUMMARY_PREFIX}earlier work`,
  };

  it("returns null for an empty transcript or a lone summary", () => {
    assert.equal(planCompaction([], 1000), null);
    assert.equal(planCompaction([summaryTurn], 1000), null);
  });

  it("summarizes everything when keepRecentTokens is zero", () => {
    const turns: ChatMessage[] = [
      { role: "user", content: "q1" },
      { role: "assistant", content: "a1" },
    ];
    assert.deepEqual(planCompaction(turns, 0), { toSummarize: turns, kept: [] });
  });

  it("keeps recent complete turns and cuts at a user boundary", () => {
    const turns: ChatMessage[] = [
      { role: "user", content: `q1 ${"a".repeat(2000)}` },
      { role: "assistant", content: "a1" },
      { role: "user", content: `q2 ${"b".repeat(2000)}` },
      { role: "assistant", content: null, tool_calls: [
        { id: "call_1", type: "function", function: { name: "read", arguments: "{}" } },
      ] },
      { role: "tool", tool_call_id: "call_1", content: "output" },
      { role: "assistant", content: "a2" },
      { role: "user", content: `q3 ${"c".repeat(2000)}` },
      { role: "assistant", content: "a3" },
    ];
    const plan = planCompaction(turns, 800);
    assert.ok(plan);
    assert.deepEqual(plan.toSummarize, turns.slice(0, 2));
    assert.deepEqual(plan.kept, turns.slice(2));
    assert.equal(plan.kept[0]?.role, "user");
    assert.ok(
      plan.kept.some((m) => m.role === "tool"),
      "tool calls and results stay together in the kept turns",
    );
  });

  it("summarizes everything when the transcript fits in the recent budget", () => {
    const turns: ChatMessage[] = [
      { role: "user", content: "q1" },
      { role: "assistant", content: "a1" },
    ];
    assert.deepEqual(planCompaction(turns, 100_000), { toSummarize: turns, kept: [] });
  });

  it("merges a lone previous summary with the kept turns", () => {
    const turns: ChatMessage[] = [
      summaryTurn,
      { role: "user", content: "q1" },
      { role: "assistant", content: "a1" },
    ];
    assert.deepEqual(planCompaction(turns, 100_000), { toSummarize: turns, kept: [] });
  });
});

describe("summarizerInput", () => {
  it("summarizerInput truncates every tool output", () => {
    const huge = "b".repeat(MAX_SUMMARY_TOOL_OUTPUT_CHARS + 100);
    const turns: ChatMessage[] = [
      { role: "user", content: "go" },
      { role: "assistant", content: null, tool_calls: [
        { id: "call_1", type: "function", function: { name: "read", arguments: "{}" } },
      ] },
      { role: "tool", tool_call_id: "call_1", content: huge },
    ];

    const input = summarizerInput(turns);
    const tool = input[2];
    assert.match(tool?.content ?? "", /old tool output truncated: 100 chars omitted/);
    assert.equal(turns[2]?.content, huge);
  });
});
