import { z } from "zod";
import { assertNever } from "./review-providers.js";
import {
  jiraDevelopmentFields,
  startJiraDevelopmentSchema,
  validateDevelopmentAgent,
  type StartJiraDevelopmentResult,
} from "./jira-development.js";

export const START_ISSUE_DEVELOPMENT_CHANNEL = "issue:development:start";
export const START_ISSUE_DEVELOPMENT_ROUTE = "/api/issue/development/start";
export const OPERATION_KIND_ISSUE_DEVELOPMENT = "issue.start-development";
const connectionId = z.string().trim().min(1).max(500);
const repository = z
  .string()
  .trim()
  .max(512)
  .regex(/^(?!\.{1,2}\/)[\w.-]+\/(?!\.{1,2}$)[\w.-]+$/);
const number = z.number().int().positive();
export const developmentSourceSchema = z.discriminatedUnion("provider", [
  z.strictObject({
    provider: z.literal("github"),
    connectionId,
    repository,
    number,
    issueId: z.string().regex(/^[1-9]\d{0,15}$/),
    origin: z.string().trim().min(1).max(512),
  }),
  z.strictObject({
    provider: z.literal("gitlab"),
    connectionId,
    projectId: number,
    iid: number,
    expectedUpdatedAt: z.string().trim().min(1).max(128).optional(),
  }),
  z.strictObject({ provider: z.literal("gitea"), connectionId, repository, number }),
]);

export const startIssueDevelopmentSchema = jiraDevelopmentFields
  .omit({ jiraIssueRef: true })
  .extend({
    source: developmentSourceSchema,
    confirmDifferentRepository: z.boolean().optional(),
  })
  .superRefine(validateDevelopmentAgent)
  .superRefine(({ target, source, confirmDifferentRepository }, ctx) => {
    if (target.provider !== source.provider || target.connectionId !== source.connectionId) {
      ctx.addIssue({ code: "custom", path: ["target"], message: "Use the same provider and connection as the issue." });
      return;
    }
    if (
      source.provider === "github" &&
      target.provider === "github" &&
      source.repository.toLowerCase() !== (target.owner + "/" + target.repo).toLowerCase() &&
      !confirmDifferentRepository
    )
      ctx.addIssue({ code: "custom", path: ["target"], message: "Confirm the different repository before starting." });
    if (
      (source.provider === "gitlab" && target.provider === "gitlab" && String(source.projectId) !== target.projectId) ||
      (source.provider === "gitea" &&
        target.provider === "gitea" &&
        source.repository.toLowerCase() !== target.repository.toLowerCase())
    )
      ctx.addIssue({ code: "custom", path: ["target"], message: "Use the issue's own repository." });
  });
export type StartIssueDevelopmentInput = z.infer<typeof startIssueDevelopmentSchema>;
export type StartIssueDevelopmentResult = StartJiraDevelopmentResult;

export const OPERATION_KIND_DEVELOPMENT_BATCH = "issue.development-batch";
export const DEVELOPMENT_BATCH_CHANNEL = "issue:development:batch";
export const MAX_BATCH_SIZE = 20;
export const MAX_CONCURRENCY = 4;
export type DevelopmentRequest = StartIssueDevelopmentInput | import("./jira-development.js").StartJiraDevelopmentInput;
export function developmentKey(item: DevelopmentRequest) {
  if ("jiraIssueRef" in item)
    return JSON.stringify(["jira", item.jiraIssueRef.connectionId, item.jiraIssueRef.issueId]);
  const source = item.source;
  switch (source.provider) {
    case "gitlab":
      return JSON.stringify([source.provider, source.connectionId, source.projectId, source.iid]);
    case "github":
    case "gitea":
      return JSON.stringify([source.provider, source.connectionId, source.repository.toLowerCase(), source.number]);
    default:
      return assertNever(source);
  }
}
export function developmentLabel(item: DevelopmentRequest) {
  if ("jiraIssueRef" in item) return item.jiraIssueRef.issueKey;
  const { source, target } = item;
  switch (source.provider) {
    case "gitlab":
      if (target.provider !== "gitlab") throw new Error("Missing GitLab project.");
      return target.projectPath + "#" + source.iid;
    case "github":
    case "gitea":
      return source.repository + "#" + source.number;
    default:
      return assertNever(source);
  }
}

function branchKey({ target }: DevelopmentRequest) {
  const branch = [target.provider, target.connectionId, target.newBranchName];
  switch (target.provider) {
    case "azure":
      return JSON.stringify([...branch, target.repositoryId]);
    case "github":
      return JSON.stringify([...branch, target.owner.toLowerCase(), target.repo.toLowerCase()]);
    case "gitlab":
      return JSON.stringify([...branch, target.projectId]);
    case "gitea":
      return JSON.stringify([...branch, target.repository.toLowerCase()]);
    default:
      return assertNever(target);
  }
}
export const developmentBatchSchema = z.union([
  z
    .strictObject({
      action: z.literal("start"),
      idempotencyKey: z.string().trim().min(8).max(128),
      concurrency: z.number().int().min(1).max(MAX_CONCURRENCY),
      items: z
        .array(z.union([startIssueDevelopmentSchema, startJiraDevelopmentSchema]))
        .min(1)
        .max(MAX_BATCH_SIZE),
    })
    .superRefine(({ items }, ctx) => {
      if (new Set(items.map(developmentKey)).size !== items.length)
        ctx.addIssue({ code: "custom", message: "Select each issue only once." });
      if (new Set(items.map(branchKey)).size !== items.length || items.some((item) => item.target.initialCommit))
        ctx.addIssue({ code: "custom", message: "Choose separate branches and an existing base for the batch." });
      if (items.some((item) => !item.agent))
        ctx.addIssue({ code: "custom", message: "Select an agent for each issue." });
    }),
  z.strictObject({ action: z.literal("cancel"), operationId: z.string().min(1).max(128) }),
]);
export type DevelopmentBatchInput = z.infer<typeof developmentBatchSchema>;
export interface DevelopmentBatchReceipt {
  operationId: string;
  replayed: boolean;
}
