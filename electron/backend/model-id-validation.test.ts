import { describe, expect, test } from "vitest";
import { PROVIDER_CHOICES, isValidModelId } from "../shared/agent-provider-catalog.js";
import { internalMcpPrepareInputSchema } from "../shared/internal-mcp.js";
import { providerConfigSchema } from "./ipc-schemas.js";

const ACCEPTED = [
  "",
  "sonnet",
  "gpt-6.2-astra",
  "anthropic/claude-opus-5-5",
  "claude-opus-5.5",
  "my-model@v2+exp",
  "x",
];
const REJECTED = ["-x", "--dangerously-skip-permissions", "a b", "sonnet;rm", "opus[1m]", "'quoted'", "a".repeat(101)];

describe("model id validation is the same on every entry point", () => {
  test.each(ACCEPTED)("accepts %j", (model) => {
    expect(isValidModelId(model)).toBe(true);
    expect(providerConfigSchema.safeParse({ providerId: "codex", model }).success).toBe(true);
    expect(internalMcpPrepareInputSchema.safeParse({ worker: { providerId: "codex", model } }).success).toBe(true);
  });

  test.each(REJECTED)("rejects %j", (model) => {
    expect(isValidModelId(model)).toBe(false);
    expect(providerConfigSchema.safeParse({ providerId: "codex", model }).success).toBe(false);
    expect(internalMcpPrepareInputSchema.safeParse({ worker: { providerId: "codex", model } }).success).toBe(false);
  });

  test("surrounding whitespace from a typed id is trimmed, not rejected", () => {
    const parsed = providerConfigSchema.parse({ providerId: "codex", model: "  gpt-6.2-sol " });
    expect(parsed.model).toBe("gpt-6.2-sol");
  });

  test("every catalog suggestion passes the rule", () => {
    for (const choice of PROVIDER_CHOICES)
      for (const model of choice.models) expect(isValidModelId(model.id)).toBe(true);
  });
});
