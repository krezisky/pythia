import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_CONTEXT_WINDOW, resolveModelInfo } from "../src/model-info";

describe("resolveModelInfo", () => {
  it("prefers an explicit contextWindow override", () => {
    assert.deepEqual(
      resolveModelInfo("openai/gpt-4o-mini", { contextWindow: 32_000 }),
      { contextWindow: 32_000, source: "override" },
    );
  });

  it("rejects an invalid override", () => {
    assert.throws(
      () => resolveModelInfo("openai/gpt-4o-mini", { contextWindow: 0 }),
      /positive integer/,
    );
  });

  it("resolves known models from the built-in catalog, with or without a provider prefix", () => {
    assert.deepEqual(resolveModelInfo("openai/gpt-4o-mini"), {
      contextWindow: 128_000,
      source: "catalog",
    });
    assert.deepEqual(resolveModelInfo("gpt-4.1-mini"), {
      contextWindow: 1_047_576,
      source: "catalog",
    });
    assert.deepEqual(resolveModelInfo("anthropic/claude-sonnet-4"), {
      contextWindow: 200_000,
      source: "catalog",
    });
    assert.deepEqual(resolveModelInfo("deepseek/deepseek-v4.1-flash-1214"), {
      contextWindow: 1_048_576,
      source: "catalog",
    });
  });

  it("matches exact names before general prefixes", () => {
    assert.deepEqual(resolveModelInfo("gpt-4"), { contextWindow: 8_192, source: "catalog" });
    assert.deepEqual(resolveModelInfo("gpt-4o"), { contextWindow: 128_000, source: "catalog" });
  });

  it("falls back to the default for unknown models", () => {
    assert.deepEqual(resolveModelInfo("some-provider/mystery-model"), {
      contextWindow: DEFAULT_CONTEXT_WINDOW,
      source: "default",
    });
  });
});
