import { describe, expect, it } from "vitest";
import { normalizeModelId } from "../src/shared/modelNormalize";

describe("normalizeModelId", () => {
  it.each([
    ["gemini-pro-orchestrator-neon", "gemini-4-neon"],
    ["gemini-pro-orchestrator-g1-pro", "gemini-4-argon"],
    ["gemini-3-flash-agent", "gemini-3.5-flash"],
    ["gemini-3-flash-agent-a", "gemini-3.5-flash"],
    ["gemini-3-flash-b", "gemini-3.5-flash"],
    ["gemini-3.7-flash-safety-le", "gemini-3.7-flash"],
  ])("maps Antigravity route %s before stripping effort", (input, expected) => {
    expect(normalizeModelId("antigravity", input)).toBe(expected);
  });

  it("is provider-specific for routes, strips at most two case-insensitive suffixes", () => {
    expect(normalizeModelId("opencode", "gemini-pro-orchestrator-neon")).toBe("gemini-pro-orchestrator-neon");
    expect(normalizeModelId("codex", " gpt-5-THINKING-VERY-HIGH ")).toBe("gpt-5");
    expect(normalizeModelId("codex", "gpt-5-low-high-medium")).toBe("gpt-5-low");
    expect(normalizeModelId("claude", "claude-sonnet-4-5-20250929")).toBe("claude-sonnet-4-5-20250929");
  });

  it.each([
    ["gemini-4-hydrogen-tiered-high", "gemini-4-hydrogen"],
    ["gemini-4-hydrogen-xhigh", "gemini-4-hydrogen"],
    ["gemini-4-neon-b", "gemini-4-neon"],
    ["gemini-4-argon-trial", "gemini-4-argon"],
    ["gemini-3.8-flash-n", "gemini-3.8-flash"],
    ["gemini-pro-orchestrator", "gemini-4-carbon"],
    ["gemini-helium-high", "gemini-4-helium"],
    ["gemini-neon-xhigh", "gemini-4-neon"],
  ])("normalizes Antigravity variant %s", (input, expected) => {
    expect(normalizeModelId("antigravity", input)).toBe(expected);
  });

  it("does not apply Antigravity variant aliases to other providers or qualified ids", () => {
    expect(normalizeModelId("opencode", "gemini-4-neon-b")).toBe("gemini-4-neon-b");
    expect(normalizeModelId("opencode", "gemini-helium-high")).toBe("gemini-helium");
    expect(normalizeModelId("codex", "gemini-neon-xhigh")).toBe("gemini-neon");
    expect(normalizeModelId("antigravity", "cpa/gemini-neon-xhigh")).toBe("cpa/gemini-neon");
  });

  it.each([
    [" CPA/ gemini-3.8-flash-high ", "cpa/gemini-3.8-flash"],
    ["cpa/claude-opus-5-thinking-high", "cpa/claude-opus-5"],
    ["OpenRouter/Google/Gemini-low-high-medium", "openrouter/Google/Gemini-low"],
    ["CPA/-high", "cpa/-high"],
    ["CPA/gemini-pro-orchestrator-neon", "cpa/gemini-pro-orchestrator-neon"],
  ])("normalizes qualified model %s without remapping the route", (input, expected) => {
    expect(normalizeModelId("antigravity", input)).toBe(expected);
  });
});
