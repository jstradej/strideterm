import { z } from "zod";
import { githubWorkItemRepository } from "./github-work-item.js";
import type { GitHubAttemptJobs, GitHubCheckDetail } from "./github-check-detail.js";

const scope = {
  connectionId: z.string().min(1).max(256),
  repository: z.string().trim().max(200).regex(githubWorkItemRepository),
};
/**
 * Agent tools only: they do not return `repositoryWriteAccess`, so they ask the catalog not to read the repository
 * for it. The UI never sends this.
 */
const catalogScope = { ...scope, skipWriteAccess: z.boolean().optional() };
const page = z.number().int().min(1).max(50).default(1);
const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const sha = z.string().regex(/^[a-f0-9]{40}$/i);
const runStatuses = [
  "queued",
  "in_progress",
  "completed",
  "success",
  "failure",
  "cancelled",
  "action_required",
  "neutral",
  "skipped",
  "stale",
  "timed_out",
  "requested",
  "waiting",
  "pending",
] as const;

export const gitHubActionsCatalogSchema = z.discriminatedUnion("kind", [
  z.object({ ...catalogScope, kind: z.literal("workflows"), page }).strict(),
  z
    .object({
      ...catalogScope,
      kind: z.literal("runs"),
      page,
      workflowId: id.optional(),
      branch: z.string().trim().min(1).max(256).optional(),
      event: z
        .string()
        .trim()
        .min(1)
        .max(80)
        .regex(/^[a-z0-9_]+$/)
        .optional(),
      status: z.enum(runStatuses).optional(),
      from: z.iso.date().optional(),
      to: z.iso.date().optional(),
    })
    .strict()
    .refine((value) => !value.from || !value.to || value.from <= value.to, "The start date must precede the end date."),
  z.object({ ...catalogScope, kind: z.literal("attempt"), runId: id, attempt: id, headSha: sha }).strict(),
]);

export const gitHubActionsJobLogSchema = z
  .object({
    ...scope,
    runId: id,
    attempt: id,
    headSha: sha,
    jobId: id,
    requestId: z.uuid().optional(),
  })
  .strict();

export type GitHubActionsJobLogRequest = z.input<typeof gitHubActionsJobLogSchema>;

const actionsCommand = z.enum(["rerun-failed-jobs", "rerun-all-jobs", "rerun-job", "cancel-run"]);
export type GitHubActionsCommand = z.infer<typeof actionsCommand>;
export const gitHubActionsRunCommandSchema = z
  .object({
    ...scope,
    runId: id,
    attempt: id,
    headSha: sha,
    action: actionsCommand.default("rerun-failed-jobs"),
    jobId: id.optional(),
    confirmation: z.uuid().optional(),
  })
  .strict()
  .refine(
    (value) => (value.action === "rerun-job") === (value.jobId !== undefined),
    "A job ID is required only for a job rerun.",
  );
const dispatchInputs = z
  .record(
    z
      .string()
      .regex(/^[A-Za-z_][A-Za-z0-9_-]{0,99}$/)
      .refine((key) => !["constructor", "prototype", "__proto__"].includes(key)),
    z.union([z.string().max(65535), z.boolean(), z.number()]),
  )
  .refine(
    (value) => Object.keys(value).length <= 25 && JSON.stringify(value).length <= 65535,
    "Workflow inputs exceed GitHub limits.",
  );
export const gitHubActionsDispatchSchema = z
  .object({
    ...scope,
    action: z.literal("dispatch"),
    workflowId: id,
    ref: z
      .string()
      .trim()
      .min(1)
      .max(256)
      .refine(
        (ref) =>
          ref.split("/").every((part) => part && !part.startsWith(".") && !part.endsWith(".lock")) &&
          !ref.includes("..") &&
          !ref.includes("@{") &&
          !ref.endsWith(".") &&
          ref !== "@" &&
          !ref.startsWith("refs/") &&
          [...ref].every((char) => char.charCodeAt(0) > 32 && char.charCodeAt(0) !== 127 && !"~^:?*[\\".includes(char)),
        "Enter a valid branch or tag name.",
      ),
    inputs: dispatchInputs,
    confirmation: z.uuid().optional(),
  })
  .strict();
export const gitHubActionsCommandSchema = z.union([gitHubActionsRunCommandSchema, gitHubActionsDispatchSchema]);
export type GitHubActionsCommandRequest = z.input<typeof gitHubActionsCommandSchema>;
export type GitHubActionsRunCommandRequest = z.input<typeof gitHubActionsRunCommandSchema>;
export type GitHubActionsDispatchRequest = z.input<typeof gitHubActionsDispatchSchema>;
export interface GitHubActionsRunCommandPreview {
  action: GitHubActionsCommand;
  job?: { id: number; name: string };
  account: string;
  host: string;
  repository: string;
  headRepository: string;
  workflow: string;
  workflowId: number;
  branch: string;
  headSha: string;
  event: string;
  actor: string;
  runId: number;
  attempt: number;
}
export interface GitHubActionsDispatchPreview {
  action: "dispatch";
  account: string;
  host: string;
  repository: string;
  workflow: string;
  workflowId: number;
  ref: string;
  headSha: string;
  inputNames: string[];
  actionsUrl: string;
}
export type GitHubActionsCommandPreview = GitHubActionsRunCommandPreview | GitHubActionsDispatchPreview;
export type GitHubActionsCommandOutcome =
  | { kind: "accepted"; runId?: number }
  | { kind: "observed" | "uncertain" | "rejected" | "already-requested" | "stale" }
  /** `operationId` is set for a phone, which is answered before GitHub is: the outcome arrives in the state. */
  | { kind: "pending"; operationId?: string };
export type GitHubActionsCommandResult =
  { kind: "preview"; target: GitHubActionsCommandPreview; confirmation: string } | GitHubActionsCommandOutcome;
export function canCancelGitHubActionsRun(status: string): boolean {
  return ["queued", "in_progress", "requested", "waiting", "pending"].includes(status);
}

export interface GitHubActionsJobLog {
  runId: number;
  attempt: number;
  headSha: string;
  jobId: number;
  text: string;
  truncated: boolean;
  capped: boolean;
}

export type GitHubActionsCatalogRequest = z.input<typeof gitHubActionsCatalogSchema>;

export interface GitHubCatalogWorkflow {
  id: number;
  name: string;
  path: string;
  state: string;
}

export interface GitHubCatalogRun {
  id: number;
  workflowId: number;
  name: string;
  branch: string | null;
  headSha: string;
  event: string;
  state: string;
  createdAt: string;
  attempt: number;
  url: string;
  commitUrl?: string;
  pullRequestUrls: Array<{ number: number; url: string }>;
  actor?: string;
}

interface CatalogPage<T> {
  items: T[];
  nextPage?: number;
  partial: boolean;
}

export type GitHubActionsCatalogResult = {
  repositoryWriteAccess?: "confirmed" | "denied" | "unknown";
} & (
  | ({ kind: "workflows" } & CatalogPage<GitHubCatalogWorkflow>)
  | ({ kind: "runs" } & CatalogPage<GitHubCatalogRun>)
  | {
      kind: "attempt";
      run: GitHubCatalogRun;
      attempt: number;
      state: string;
      jobs: Array<GitHubAttemptJobs["jobs"][number] & { steps: NonNullable<GitHubCheckDetail["job"]>["steps"] }>;
      partial: boolean;
    }
);
