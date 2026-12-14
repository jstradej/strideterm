import { z } from "zod";

const positiveInt = z.number().int().positive();
const nonEmptyString = z.string().trim().min(1).max(512);

export const gitLabProjectPipelinesListSchema = z
  .object({
    connectionId: nonEmptyString,
    projectId: positiveInt,
    ref: z.string().max(512).optional(),
    status: z
      .enum([
        "created",
        "waiting_for_resource",
        "preparing",
        "pending",
        "running",
        "success",
        "failed",
        "canceled",
        "skipped",
        "manual",
        "scheduled",
      ])
      .optional(),
    updatedAfter: z.string().datetime().optional(),
    updatedBefore: z.string().datetime().optional(),
  })
  .strict();

export const gitLabProjectPipelineProjectsSchema = z
  .object({ connectionId: nonEmptyString, search: z.string().max(256).optional() })
  .strict();

export const gitLabProjectPipelineSchema = z
  .object({ connectionId: nonEmptyString, projectId: positiveInt, pipelineId: positiveInt })
  .strict();

export const gitLabProjectPipelineRefsSchema = z
  .object({ connectionId: nonEmptyString, projectId: positiveInt })
  .strict();

export const gitLabProjectJobLogSchema = z
  .object({
    connectionId: nonEmptyString,
    projectId: positiveInt,
    pipelineId: positiveInt,
    jobId: positiveInt,
    maxBytes: positiveInt.max(4 * 1024 * 1024).optional(),
  })
  .strict();

export const gitLabRunProjectPipelineSchema = z
  .object({
    connectionId: nonEmptyString,
    projectId: positiveInt,
    ref: nonEmptyString.max(512),
    refKind: z.enum(["branch", "tag"]),
    expectedSha: z.string().regex(/^[0-9a-f]{40,64}$/iu),
  })
  .strict();

export const gitLabProjectPipelineActionSchema = z
  .object({
    connectionId: nonEmptyString,
    projectId: positiveInt,
    pipelineId: positiveInt,
    expectedRef: nonEmptyString.max(512),
    expectedSha: z.string().regex(/^[0-9a-f]{40,64}$/iu),
  })
  .strict();

export type GitLabProjectPipelinesList = z.infer<typeof gitLabProjectPipelinesListSchema>;
export type GitLabProjectPipelineProjects = z.infer<typeof gitLabProjectPipelineProjectsSchema>;
export type GitLabProjectPipelineRef = z.infer<typeof gitLabProjectPipelineSchema>;
export type GitLabProjectPipelineRefs = z.infer<typeof gitLabProjectPipelineRefsSchema>;
export type GitLabProjectJobLog = z.infer<typeof gitLabProjectJobLogSchema>;
export type GitLabRunProjectPipeline = z.infer<typeof gitLabRunProjectPipelineSchema>;
export type GitLabProjectPipelineAction = z.infer<typeof gitLabProjectPipelineActionSchema>;
