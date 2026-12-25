import { z } from "zod";
import { jiraDevelopmentFields, validateDevelopmentAgent } from "./jira-development.js";
import { developmentSourceSchema } from "./issue-development.js";

const [github, gitlab, gitea] = developmentSourceSchema.options;
const jiraIssueRef = jiraDevelopmentFields.shape.jiraIssueRef.extend({
  issueId: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_-]{1,128}$/u),
  issueKey: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_-]{1,128}$/u),
});
const source = z.discriminatedUnion("provider", [
  jiraIssueRef.extend({ provider: z.literal("jira") }),
  github.omit({ issueId: true, origin: true }),
  gitlab,
  gitea,
]);

const branch = z
  .string()
  .trim()
  .min(1)
  .max(250)
  .regex(/^[A-Za-z0-9_][A-Za-z0-9._/-]*$/u)
  .refine(
    (name) =>
      !name.includes("..") &&
      !name.endsWith(".") &&
      name.split("/").every((part) => part && !part.startsWith(".") && !part.endsWith(".lock")),
    "Use a branch name that Git accepts.",
  );
const [, githubTarget, giteaTarget, gitlabTarget] = jiraDevelopmentFields.shape.target.options;
const targetFields = { baseBranch: branch, newBranchName: branch };
const repositorySegment = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .regex(/^[\w.-]+$/u)
  .refine((segment) => segment !== "." && segment !== "..", "Use a repository owner and name.");
const target = z.discriminatedUnion("provider", [
  githubTarget.omit({ remoteUrl: true }).extend({ ...targetFields, owner: repositorySegment, repo: repositorySegment }),
  giteaTarget.omit({ remoteUrl: true }).extend({ ...targetFields, repository: gitea.shape.repository }),
  gitlabTarget.omit({ remoteUrl: true }).extend(targetFields),
]);
const developmentFields = jiraDevelopmentFields.omit({ jiraIssueRef: true, idempotencyKey: true }).extend({ target });

export const internalMcpDevelopmentPrepareSchema = developmentFields
  .extend({ source })
  .superRefine(validateDevelopmentAgent);
export const internalMcpDevelopmentStartSchema = z.strictObject({
  preparationId: z.uuid(),
  confirm: z.literal(true),
  confirmDifferentRepository: z.literal(true).optional(),
  idempotencyKey: jiraDevelopmentFields.shape.idempotencyKey,
});
export const internalMcpJiraStartDevelopmentSchema = developmentFields
  .extend({ jiraIssueRef, confirm: z.literal(true), idempotencyKey: jiraDevelopmentFields.shape.idempotencyKey })
  .superRefine(validateDevelopmentAgent);

export const internalMcpDevelopmentGetSchema = z.strictObject({
  operationId: z.templateLiteral(["op-", z.uuid()]),
});
export const internalMcpDevelopmentListSchema = z.strictObject({
  limit: z.number().int().min(1).max(50).optional(),
});
export const internalMcpDevelopmentContinueSchema = internalMcpDevelopmentGetSchema.extend({
  instructions: z.string().trim().min(1).max(16_000),
});

export const internalMcpDevelopmentInputSchemas = {
  development_prepare: internalMcpDevelopmentPrepareSchema,
  development_start: internalMcpDevelopmentStartSchema,
  development_get: internalMcpDevelopmentGetSchema,
  development_list: internalMcpDevelopmentListSchema,
  development_continue: internalMcpDevelopmentContinueSchema,
  jira_start_development: internalMcpJiraStartDevelopmentSchema,
} as const;

export const internalMcpDevelopmentRequestSchemas = [
  z.strictObject({ operation: z.literal("development_prepare"), input: internalMcpDevelopmentPrepareSchema }),
  z.strictObject({ operation: z.literal("development_start"), input: internalMcpDevelopmentStartSchema }),
  z.strictObject({ operation: z.literal("development_get"), input: internalMcpDevelopmentGetSchema }),
  z.strictObject({ operation: z.literal("development_list"), input: internalMcpDevelopmentListSchema }),
  z.strictObject({ operation: z.literal("development_continue"), input: internalMcpDevelopmentContinueSchema }),
  z.strictObject({ operation: z.literal("jira_start_development"), input: internalMcpJiraStartDevelopmentSchema }),
] as const;

export type InternalMcpDevelopmentRequest = z.infer<(typeof internalMcpDevelopmentRequestSchemas)[number]>;
export type InternalMcpDevelopmentPrepareInput = z.infer<typeof internalMcpDevelopmentPrepareSchema>;
export type InternalMcpDevelopmentProvider = InternalMcpDevelopmentPrepareInput["source"]["provider"];

export function isInternalMcpDevelopmentRequest(request: {
  operation: string;
}): request is InternalMcpDevelopmentRequest {
  return Object.hasOwn(internalMcpDevelopmentInputSchemas, request.operation);
}
