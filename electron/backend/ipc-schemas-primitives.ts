import { z } from "zod";
import { EFFORT_LEVELS, MODEL_ID_MAX_LENGTH, MODEL_ID_RULE, isValidModelId } from "../shared/agent-provider-catalog.js";

/**
 * Zod schemas for IPC payload validation.
 * Only covers handlers that accept complex objects from the renderer.
 */

export const nonEmptyString = z.string().min(1);

// Git refs cannot start with '-' — prevents option injection in execFile args arrays.
export const safeGitRef = z.string().refine((v) => !v.startsWith("-"), {
  message: "Git ref cannot start with '-'",
});

export const worktreeBranch = safeGitRef.refine((value) => value.length > 0 && value.length <= 1024);

// Hex-only commit hashes (short or full) — rules out option injection in the
// execFile args array the same way safeGitRef does, but stricter.
export const commitHashString = z.string().regex(/^[0-9a-fA-F]{4,40}$/);

// --- Stash detail / lifecycle schemas ---
// A strict `stash@{N}` regex on `ref` defends the IPC layer against
// command-injection through the git CLI.
export const stashRefString = z.string().regex(/^stash@\{\d+\}$/);

// ISO 8601 date or git-friendly relative ("2 weeks ago"). Rejects flags to
// prevent injection — same defence as safeGitRef.
export const safeDateExpr = z
  .string()
  .max(64)
  .refine((v) => !v.startsWith("-"), { message: "Date cannot start with '-'" });

// Repository-relative path. Reject "-" prefix and any "../" escape; keep
// max length sane.
export const safeRepoPath = z
  .string()
  .min(1)
  .max(512)
  .refine((v) => !v.startsWith("-") && !v.includes(".."), {
    message: "Invalid repo-relative path",
  });

// Author filter for git log --author=<pattern>. Rejects leading '-' to keep
// the value from being interpreted as a flag once it lands in execFile argv.
export const safeAuthorPattern = z
  .string()
  .max(128)
  .refine((v) => !v.startsWith("-"), { message: "Author cannot start with '-'" });

export const terminalResizeSchema = z.object({
  cell: z.object({ width: z.number().int().min(1).max(256), height: z.number().int().min(1).max(256) }).optional(),
  cols: z.number().int().positive(),
  rows: z.number().int().positive(),
});
export type TerminalResize = z.infer<typeof terminalResizeSchema>;

export const providerConfigSchema = z.object({
  providerId: z.enum(["claude", "codex", "gemini", "copilot", "opencode"]),
  model: z.string().trim().max(MODEL_ID_MAX_LENGTH).refine(isValidModelId, MODEL_ID_RULE),
  effort: z.union([z.enum(EFFORT_LEVELS), z.literal("")]).optional(),
  skipPermissions: z.boolean().optional(),
  extra: z.record(z.string(), z.unknown()).optional(),
});
export type ProviderConfigPayload = z.infer<typeof providerConfigSchema>;

// Kept aligned with src/app/task-brief.ts:TASK_BRIEF_MAX_CHARS so the UI
// maxlength and the IPC validator agree on the same ceiling.
export const TASK_BRIEF_MAX_CHARS = 20000;

export const workspaceIdSchema = z.string().min(1);
export type WorkspaceId = z.infer<typeof workspaceIdSchema>;
