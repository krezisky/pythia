/** Context window used when a model is not in the catalog and no override is set. */
export const DEFAULT_CONTEXT_WINDOW = 128_000;

export type ContextWindowSource = "override" | "catalog" | "default";

export interface ModelInfo {
  contextWindow: number;
  source: ContextWindowSource;
}

/**
 * Best-effort context windows for common chat models, keyed by the model name
 * after its provider prefix (e.g. `openai/gpt-4o-mini` -> `gpt-4o-mini`).
 * Entries are matched as prefixes, so specific families come before general ones.
 * Always overridable with --context-window / AGENT_CONTEXT_WINDOW.
 */
const EXACT_CONTEXT_WINDOWS: Record<string, number> = {
  "gpt-4": 8_192,
  "gpt-3.5-turbo": 16_385,
};

const PREFIX_CONTEXT_WINDOWS: ReadonlyArray<readonly [string, number]> = [
  ["gpt-4.1", 1_047_576],
  ["gpt-4o", 128_000],
  ["gpt-4-turbo", 128_000],
  ["o1", 200_000],
  ["o3", 200_000],
  ["o4", 200_000],
  ["claude", 200_000],
  ["gemini", 1_048_576],
  ["deepseek-v4", 1_048_576],
  ["deepseek", 128_000],
  ["qwen", 131_072],
  ["llama-3", 128_000],
  ["mistral", 128_000],
];

function modelName(modelId: string): string {
  const lower = modelId.trim().toLowerCase();
  const slash = lower.lastIndexOf("/");
  return slash === -1 ? lower : lower.slice(slash + 1);
}

/** Resolves the model's context window: explicit override, then catalog, then default. */
export function resolveModelInfo(
  modelId: string,
  options: { contextWindow?: number } = {},
): ModelInfo {
  if (options.contextWindow !== undefined) {
    const override = options.contextWindow;
    if (!Number.isInteger(override) || override <= 0) {
      throw new Error("contextWindow override must be a positive integer");
    }
    return { contextWindow: override, source: "override" };
  }

  const name = modelName(modelId);
  const exact = EXACT_CONTEXT_WINDOWS[name];
  if (exact !== undefined) return { contextWindow: exact, source: "catalog" };

  for (const [prefix, contextWindow] of PREFIX_CONTEXT_WINDOWS) {
    if (name.startsWith(prefix)) return { contextWindow, source: "catalog" };
  }
  return { contextWindow: DEFAULT_CONTEXT_WINDOW, source: "default" };
}
