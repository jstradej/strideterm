// Task-agent CLI provider catalog: the single source of truth for provider ids,
// display names, model ids, default permission mode and Companion isolation
// level. Dependency-free so the renderer (src/lib/agent-providers.ts), the
// backend provider classes and the internal MCP prepare step read the same list.

export interface ProviderModelChoice {
  id: string;
  name: string;
  suggestedRole: "worker" | "judge" | null;
  /** Effort picked together with this model when it is auto-selected for its suggested role. */
  suggestedEffort?: string;
}

export interface ProviderChoice {
  id: string;
  name: string;
  defaultSkipPermissions: boolean;
  models: ProviderModelChoice[];
  /** Reasoning-effort levels the CLI's interactive launch accepts; empty when it has no such flag. */
  effortLevels: string[];
  /** Attached-mode Companion capability level (plan §3.2) — how strongly this
   * provider gates project execution/writes when launched without a
   * permission-bypass flag. Mirrors electron/backend/providers/base-provider.ts.
   * Every provider defaults to "permission-gated": no bypass flag means the
   * CLI's own per-tool approval prompt gates writes/execution, and the
   * runner turns that prompt into a policy pause rather than auto-approving
   * it. None claims "enforced" (a verified hard sandbox) or degrades to
   * "prompt-only" without a concrete reason. */
  inspectionIsolation: "enforced" | "permission-gated" | "prompt-only";
}

export const PROVIDER_CHOICES: ProviderChoice[] = [
  {
    id: "claude",
    name: "Claude Code",
    defaultSkipPermissions: true,
    inspectionIsolation: "permission-gated",
    effortLevels: ["low", "medium", "high", "xhigh", "max"],
    models: [
      // Aliases follow Claude Code's own latest per tier (code.claude.com/docs/en/model-config,
      // checked 2026-11-29: fable = Fable 5.2, opus = Opus 5.5, sonnet = Sonnet 5.5, haiku = Haiku 5.5;
      // the alias table says best "uses the same model as opus").
      { id: "", name: "Default", suggestedRole: null },
      { id: "sonnet", name: "Sonnet", suggestedRole: "worker" },
      { id: "opus", name: "Opus", suggestedRole: "judge" },
      { id: "fable", name: "Fable", suggestedRole: null },
      { id: "best", name: "Best (same as Opus)", suggestedRole: null },
      { id: "haiku", name: "Haiku", suggestedRole: null },
    ],
  },
  {
    id: "codex",
    name: "Codex CLI",
    defaultSkipPermissions: true,
    inspectionIsolation: "permission-gated",
    // The levels current models list in Codex 0.172's model catalog; `ultra` runs the turn with subagents
    // (not on GPT-6 Luna). The CLI still parses `minimal`, but no current model offers it.
    effortLevels: ["low", "medium", "high", "xhigh", "max", "ultra"],
    // Catalog per `codex debug models` of Codex 0.172 (visibility "list") and learn.chatgpt.com/docs/models,
    // which recommends GPT-6.2 Astra for demanding work (checked 2026-11-29). Dropped: the GPT-5.6 family
    // (Codex itself upgrades 5.6 Sol / Terra to 6.2 Sol / 6.1 Terra). The worker keeps "Default": Codex then
    // runs its own recommended model.
    models: [
      { id: "", name: "Default", suggestedRole: null },
      { id: "gpt-6.2-astra", name: "GPT-6.2 Astra", suggestedRole: "judge", suggestedEffort: "xhigh" },
      { id: "gpt-6.2-sol", name: "GPT-6.2 Sol", suggestedRole: null },
      { id: "gpt-6.1-sol", name: "GPT-6.1 Sol", suggestedRole: null },
      { id: "gpt-6.1-terra", name: "GPT-6.1 Terra", suggestedRole: null },
      { id: "gpt-6-astra", name: "GPT-6 Astra", suggestedRole: null },
      { id: "gpt-6-sol", name: "GPT-6 Sol", suggestedRole: null },
      { id: "gpt-6-luna", name: "GPT-6 Luna", suggestedRole: null },
    ],
  },
  {
    id: "gemini",
    name: "Gemini CLI",
    defaultSkipPermissions: false,
    inspectionIsolation: "permission-gated",
    effortLevels: [],
    // Per ai.google.dev/gemini-api/docs/models (checked 2026-11-29). Gemini 4 is
    // left out: Gemini CLI says it is not optimized for Gemini 4 and points to
    // Antigravity CLI; no gemini-4 id in its model list up to 0.73.0 (checked 2026-12-03).
    // Dropped: 2.5 Pro (deprecated; routed to 3.8 Flash from 2026-12-01).
    models: [
      { id: "", name: "Default", suggestedRole: null },
      { id: "gemini-3.1-pro-preview", name: "3.1 Pro (preview)", suggestedRole: "judge" },
      { id: "gemini-3.8-flash", name: "3.8 Flash", suggestedRole: "worker" },
      { id: "gemini-3.6-flash", name: "3.6 Flash", suggestedRole: null },
      { id: "gemini-3.5-flash-lite", name: "3.5 Flash-Lite", suggestedRole: null },
    ],
  },
  {
    id: "copilot",
    name: "GitHub Copilot",
    defaultSkipPermissions: true,
    inspectionIsolation: "permission-gated",
    effortLevels: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
    // Per GitHub's supported-models reference and `copilot help config` (checked 2026-11-05). Fable needs an
    // enterprise administrator to enable it. Fable 5.2 (checked 2026-11-11): GitHub names no CLI id; this one
    // is models.dev's github-copilot entry, in the same form as the others. GPT-6.2 Astra / Sol: GitHub's
    // reference lists them, ids per models.dev's github-copilot entry (checked 2026-11-29). Gemini 4 Argon:
    // GitHub's changelog of 2026-10-13 lists it for Copilot CLI, id per models.dev (checked 2026-12-03).
    models: [
      { id: "", name: "Default", suggestedRole: null },
      { id: "claude-opus-5.5", name: "Claude Opus 5.5", suggestedRole: "judge" },
      { id: "claude-sonnet-5.5", name: "Claude Sonnet 5.5", suggestedRole: "worker" },
      { id: "claude-fable-5.2", name: "Claude Fable 5.2", suggestedRole: null },
      { id: "claude-fable-5.1", name: "Claude Fable 5.1", suggestedRole: null },
      { id: "gpt-6.2-astra", name: "GPT-6.2 Astra", suggestedRole: null },
      { id: "gpt-6.2-sol", name: "GPT-6.2 Sol", suggestedRole: null },
      { id: "gpt-6.1-sol", name: "GPT-6.1 Sol", suggestedRole: null },
      { id: "gpt-6-astra", name: "GPT-6 Astra", suggestedRole: null },
      { id: "gpt-6-luna", name: "GPT-6 Luna", suggestedRole: null },
      { id: "gemini-4-argon", name: "Gemini 4 Argon", suggestedRole: null },
      { id: "gemini-3.8-flash", name: "Gemini 3.8 Flash", suggestedRole: null },
    ],
  },
  {
    id: "opencode",
    name: "OpenCode",
    defaultSkipPermissions: true,
    inspectionIsolation: "permission-gated",
    // `--variant` exists on `opencode run` only, not on the TUI a task launches.
    effortLevels: [],
    models: [
      { id: "default", name: "Default", suggestedRole: null },
      // Ids per models.dev, the catalog OpenCode reads (checked 2026-11-29; Gemini 4 Argon 2026-12-03).
      { id: "anthropic/claude-opus-5-5", name: "Claude Opus 5.5", suggestedRole: "judge" },
      { id: "anthropic/claude-sonnet-5-5", name: "Claude Sonnet 5.5", suggestedRole: "worker" },
      { id: "anthropic/claude-fable-5-2", name: "Claude Fable 5.2", suggestedRole: null },
      { id: "anthropic/claude-fable-5-1", name: "Claude Fable 5.1", suggestedRole: null },
      { id: "openai/gpt-6.2-astra", name: "GPT-6.2 Astra", suggestedRole: null },
      { id: "openai/gpt-6.2-sol", name: "GPT-6.2 Sol", suggestedRole: null },
      { id: "openai/gpt-6.1-sol", name: "GPT-6.1 Sol", suggestedRole: null },
      { id: "openai/gpt-6.1-terra", name: "GPT-6.1 Terra", suggestedRole: null },
      { id: "openai/gpt-6-astra", name: "GPT-6 Astra", suggestedRole: null },
      { id: "google/gemini-4-argon", name: "Gemini 4 Argon", suggestedRole: null },
      { id: "google/gemini-3.8-flash", name: "Gemini 3.8 Flash", suggestedRole: null },
    ],
  },
];

export const EFFORT_LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const;

export const MODEL_ID_MAX_LENGTH = 100;
export const MODEL_ID_RULE =
  "Model ids start with a letter or digit and contain only letters, digits and . _ : / @ + -.";
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$/u;

/**
 * Any id the user's CLI accepts, not only the catalog's: the list above is a suggestion. Empty means the CLI's
 * own default. The id is joined unquoted into the launch command after `--model`, so it may not start with a
 * flag-like character and may not carry whitespace, quotes or glob characters (which rules out `opus[1m]`).
 */
export function isValidModelId(id: string): boolean {
  return id === "" || (id.length <= MODEL_ID_MAX_LENGTH && MODEL_ID_PATTERN.test(id));
}

/**
 * Launch arguments that set the reasoning effort. An effort the provider does
 * not list is dropped rather than passed through, so the command line only
 * ever carries a value from the catalog.
 */
export function effortArgs(providerId: string, effort: string | undefined): string[] {
  const levels = PROVIDER_CHOICES.find((choice) => choice.id === providerId)?.effortLevels ?? [];
  if (!effort || !levels.includes(effort)) return [];
  if (providerId === "claude") return ["--effort", effort];
  if (providerId === "codex") return ["-c", `model_reasoning_effort=${effort}`];
  if (providerId === "copilot") return ["--reasoning-effort", effort];
  return [];
}
