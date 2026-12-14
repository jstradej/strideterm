import { z } from "zod";

const connection = { connectionId: z.string().trim().min(1).max(200).optional() };
const positiveInt = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const projectId = z.union([
  positiveInt,
  z
    .string()
    .trim()
    .max(512)
    .refine((value) => {
      const segments = value.split("/");
      return (
        segments.length > 1 &&
        segments.every((segment) => /^[\w.-]+$/u.test(segment) && segment !== "." && segment !== "..")
      );
    }, "Use a full GitLab project path."),
]);
const project = { ...connection, project: projectId };
const target = { ...project, iid: positiveInt };
const branch = z.string().trim().min(1).max(256);
const sha = z
  .string()
  .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu, "Use the full commit SHA from gitlab_get_merge_request.");
function projectPipelineScope(value: { iid?: number; projectId?: number }, ctx: z.RefinementCtx): void {
  if (value.iid === undefined && value.projectId !== undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["projectId"],
      message: "projectId override is only available for an MR pipeline.",
    });
  }
}
const pipelineInputs = z
  .record(z.string().trim().min(1).max(100), z.union([z.string().max(4096), z.boolean(), z.number()]))
  .refine((value) => Object.keys(value).length <= 50, "Use up to 50 pipeline inputs.");

export const gitlabMcpTools = {
  gitlab_list_connections: {
    description: "List enabled GitLab connections in this profile, with host, login and project filters.",
    schema: z.object({}).strict(),
  },
  gitlab_list_projects: {
    description: "List accessible GitLab projects or search by name or full path.",
    schema: z.object({ ...connection, search: z.string().trim().min(1).max(512).optional() }).strict(),
  },
  gitlab_search_merge_requests: {
    description: "Search GitLab merge requests by title or description, scoped to a project if supplied.",
    schema: z
      .object({
        ...connection,
        project: projectId.optional(),
        search: z.string().trim().min(1).max(512).optional(),
        state: z.enum(["opened", "closed", "merged", "all"]).optional(),
      })
      .strict(),
  },
  gitlab_get_merge_request: {
    description:
      "Read a merge request with its head SHA, reviewers, merge readiness, checks, discussions and changed files.",
    schema: z.object(target).strict(),
  },
  gitlab_create_merge_request: {
    description: "Create a merge request. The project holds the source branch. Specify targetProject for a fork.",
    schema: z
      .object({
        ...project,
        targetProject: projectId.optional(),
        sourceBranch: branch,
        targetBranch: branch,
        title: z.string().trim().min(1).max(250),
        description: z.string().max(16000).optional(),
        draft: z.boolean().optional(),
        removeSourceBranch: z.boolean().optional(),
      })
      .strict(),
  },
  gitlab_update_merge_request: {
    description:
      "Edit a merge request's title or description without changing its draft state, or set reviewer and assignee IDs. User IDs replace the corresponding list.",
    schema: z
      .object({
        ...target,
        title: z.string().trim().min(1).max(250).optional(),
        description: z.string().max(16000).optional(),
        reviewerIds: z.array(positiveInt).max(50).optional(),
        assigneeIds: z.array(positiveInt).max(50).optional(),
      })
      .strict()
      .refine(
        (value) =>
          [value.title, value.description, value.reviewerIds, value.assigneeIds].some((item) => item !== undefined),
        "Supply at least one field to update.",
      ),
  },
  gitlab_comment_merge_request: {
    description: "Post a general comment or, with discussionId, reply in that merge request discussion.",
    schema: z
      .object({
        ...target,
        body: z.string().trim().min(1).max(4000),
        discussionId: z
          .string()
          .regex(/^[a-f0-9]{40,64}$/iu)
          .optional(),
      })
      .strict(),
  },
  gitlab_merge_request_action: {
    description:
      "Approve, withdraw approval, merge, toggle auto-merge, draft or reopen a merge request. Use the head SHA you reviewed.",
    schema: z
      .object({
        ...target,
        expectedHeadSha: sha,
        action: z.enum([
          "approve",
          "unapprove",
          "merge",
          "enable-auto-merge",
          "disable-auto-merge",
          "mark-draft",
          "mark-ready",
          "close",
          "reopen",
        ]),
        squash: z.boolean().optional(),
      })
      .strict(),
  },
  gitlab_list_merge_request_pipelines: {
    description: "List pipelines for a merge request, including their GitLab project IDs and head SHAs.",
    schema: z.object(target).strict(),
  },
  gitlab_list_project_pipelines: {
    description: "List CI/CD pipelines for a project. Filter by branch or tag, status or last update time.",
    schema: z
      .object({
        ...project,
        ref: branch.optional(),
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
        updatedAfter: z.iso.datetime({ offset: true }).optional(),
        updatedBefore: z.iso.datetime({ offset: true }).optional(),
      })
      .strict(),
  },
  gitlab_run_project_pipeline: {
    description:
      "Start a CI/CD pipeline for the named branch or tag. It runs with the project's permissions and may deploy or publish. Pipeline inputs require GitLab 18.1 or later.",
    schema: z.object({ ...project, ref: branch, inputs: pipelineInputs.optional() }).strict(),
  },
  gitlab_list_issues: {
    description:
      "Search GitLab issues by text or issue reference. Omit project to search across the connection's permitted projects. Filter by state, labels, assignee or confidentiality.",
    schema: z
      .object({
        ...connection,
        project: projectId.optional(),
        search: z.string().trim().min(1).max(256).optional(),
        ref: z.string().trim().min(1).max(256).optional(),
        state: z.enum(["opened", "closed", "all"]).optional(),
        labels: z.array(z.string().trim().min(1).max(256)).max(20).optional(),
        assigneeId: positiveInt.optional(),
        confidential: z.boolean().optional(),
        page: positiveInt.max(1000).optional(),
      })
      .strict()
      .refine((value) => value.project !== undefined || (value.search?.length ?? 0) >= 2 || value.ref, {
        message: "Choose a GitLab project or enter an issue search or full reference.",
      }),
  },
  gitlab_get_issue: {
    description: "Read one GitLab issue and its discussion notes by project and issue IID.",
    schema: z.object({ ...target }).strict(),
  },
  gitlab_create_issue: {
    description: "Create a GitLab issue in one project. Labels, assignee IDs and confidentiality are optional.",
    schema: z
      .object({
        ...project,
        title: z.string().trim().min(1).max(256),
        description: z.string().max(40_000).optional(),
        labels: z.array(z.string().trim().min(1).max(256)).max(20).optional(),
        assigneeIds: z.array(positiveInt).max(20).optional(),
        confidential: z.boolean().optional(),
      })
      .strict(),
  },
  gitlab_update_issue: {
    description:
      "Update an issue's title, description, labels, assignees or confidentiality. Read updatedAt first; stale updates are refused.",
    schema: z
      .object({
        ...target,
        expectedUpdatedAt: z.iso.datetime({ offset: true }),
        title: z.string().trim().min(1).max(256).optional(),
        description: z.string().max(40_000).optional(),
        labels: z.array(z.string().trim().min(1).max(256)).max(20).optional(),
        assigneeIds: z.array(positiveInt).max(20).optional(),
        confidential: z.boolean().optional(),
      })
      .strict()
      .refine(
        (value) =>
          [value.title, value.description, value.labels, value.assigneeIds, value.confidential].some(
            (item) => item !== undefined,
          ),
        "Supply at least one field to update.",
      ),
  },
  gitlab_comment_issue: {
    description: "Add a comment to a GitLab issue; internal=true creates a confidential note when permitted.",
    schema: z
      .object({ ...target, body: z.string().trim().min(1).max(4000), internal: z.boolean().optional() })
      .strict(),
  },
  gitlab_issue_action: {
    description: "Close or reopen a GitLab issue. Read updatedAt first; stale status changes are refused.",
    schema: z
      .object({ ...target, expectedUpdatedAt: z.iso.datetime({ offset: true }), action: z.enum(["close", "reopen"]) })
      .strict(),
  },
  gitlab_get_pipeline: {
    description:
      "Read a project pipeline and its jobs. For an MR pipeline, provide iid; supply projectId returned by gitlab_list_merge_request_pipelines for a fork.",
    schema: z
      .object({ ...project, iid: positiveInt.optional(), pipelineId: positiveInt, projectId: positiveInt.optional() })
      .strict()
      .superRefine(projectPipelineScope),
  },
  gitlab_get_job_log: {
    description:
      "Read the bounded tail of a GitLab job trace. For a project pipeline, provide pipelineId; for an MR pipeline, provide iid. Supply projectId only for an MR fork pipeline.",
    schema: z
      .object({
        ...project,
        iid: positiveInt.optional(),
        pipelineId: positiveInt.optional(),
        jobId: positiveInt,
        projectId: positiveInt.optional(),
      })
      .strict()
      .superRefine((value, ctx) => {
        projectPipelineScope(value, ctx);
        if (value.iid === undefined && value.pipelineId === undefined) {
          ctx.addIssue({ code: "custom", path: ["pipelineId"], message: "Project job logs require pipelineId." });
        }
        if (value.iid !== undefined && value.pipelineId !== undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["pipelineId"],
            message: "MR job logs use iid and jobId; omit pipelineId.",
          });
        }
      }),
  },
  gitlab_retry_pipeline: {
    description:
      "Retry a project pipeline, or retry an MR pipeline or a specific MR job. Project retries require expectedRef and expectedSha; MR retries require expectedHeadSha.",
    schema: z
      .object({
        ...project,
        iid: positiveInt.optional(),
        pipelineId: positiveInt,
        projectId: positiveInt.optional(),
        expectedHeadSha: sha.optional(),
        expectedRef: branch.optional(),
        expectedSha: sha.optional(),
        jobId: positiveInt.optional(),
      })
      .strict()
      .superRefine((value, ctx) => {
        projectPipelineScope(value, ctx);
        if (value.iid === undefined && (!value.expectedRef || !value.expectedSha || value.expectedHeadSha)) {
          ctx.addIssue({
            code: "custom",
            path: ["expectedRef"],
            message: "Project retries require expectedRef and expectedSha, not expectedHeadSha.",
          });
        }
        if (value.iid === undefined && value.jobId !== undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["jobId"],
            message: "Project retry is pipeline-only; jobId is supported for MR pipelines.",
          });
        }
        if (value.iid !== undefined && (!value.expectedHeadSha || value.expectedRef || value.expectedSha)) {
          ctx.addIssue({ code: "custom", path: ["expectedHeadSha"], message: "MR retries require expectedHeadSha." });
        }
      }),
  },
  gitlab_cancel_pipeline: {
    description:
      "Cancel a project pipeline, or cancel an MR pipeline or a specific MR job. Project cancellations require expectedRef and expectedSha; MR cancellations require expectedHeadSha.",
    schema: z
      .object({
        ...project,
        iid: positiveInt.optional(),
        pipelineId: positiveInt,
        projectId: positiveInt.optional(),
        expectedHeadSha: sha.optional(),
        expectedRef: branch.optional(),
        expectedSha: sha.optional(),
        jobId: positiveInt.optional(),
      })
      .strict()
      .superRefine((value, ctx) => {
        projectPipelineScope(value, ctx);
        if (value.iid === undefined && (!value.expectedRef || !value.expectedSha || value.expectedHeadSha)) {
          ctx.addIssue({
            code: "custom",
            path: ["expectedRef"],
            message: "Project cancellations require expectedRef and expectedSha, not expectedHeadSha.",
          });
        }
        if (value.iid === undefined && value.jobId !== undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["jobId"],
            message: "Project cancellation is pipeline-only; jobId is supported for MR pipelines.",
          });
        }
        if (value.iid !== undefined && (!value.expectedHeadSha || value.expectedRef || value.expectedSha)) {
          ctx.addIssue({
            code: "custom",
            path: ["expectedHeadSha"],
            message: "MR cancellations require expectedHeadSha.",
          });
        }
      }),
  },
};

export type GitLabMcpOperation = keyof typeof gitlabMcpTools;

function envelope<Operation extends GitLabMcpOperation>(operation: Operation) {
  const input = gitlabMcpTools[operation].schema as (typeof gitlabMcpTools)[Operation]["schema"];
  return z.object({ operation: z.literal(operation), input }).strict();
}

export const gitlabMcpRequestSchemas = [
  envelope("gitlab_list_connections"),
  envelope("gitlab_list_projects"),
  envelope("gitlab_search_merge_requests"),
  envelope("gitlab_get_merge_request"),
  envelope("gitlab_create_merge_request"),
  envelope("gitlab_update_merge_request"),
  envelope("gitlab_comment_merge_request"),
  envelope("gitlab_merge_request_action"),
  envelope("gitlab_list_merge_request_pipelines"),
  envelope("gitlab_list_project_pipelines"),
  envelope("gitlab_run_project_pipeline"),
  envelope("gitlab_list_issues"),
  envelope("gitlab_get_issue"),
  envelope("gitlab_create_issue"),
  envelope("gitlab_update_issue"),
  envelope("gitlab_comment_issue"),
  envelope("gitlab_issue_action"),
  envelope("gitlab_get_pipeline"),
  envelope("gitlab_get_job_log"),
  envelope("gitlab_retry_pipeline"),
  envelope("gitlab_cancel_pipeline"),
] as const;

export type GitLabMcpRequest = z.infer<(typeof gitlabMcpRequestSchemas)[number]>;

export function isGitLabMcpRequest(request: { operation: string }): request is GitLabMcpRequest {
  return Object.hasOwn(gitlabMcpTools, request.operation);
}
