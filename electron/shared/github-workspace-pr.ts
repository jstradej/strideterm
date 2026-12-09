import { z } from "zod";
import { parseGitHubRepositoryRemote } from "./github-repository-remote.js";
import { githubWorkItemRepository, gitHubWorkItemOrigin } from "./github-work-item.js";

const repository = z.string().max(200).regex(githubWorkItemRepository);
const branch = z.string().min(1).max(1024);
export const gitHubPullRequestIdentitySchema = z.strictObject({
  connectionId: z.string().min(1).max(200),
  origin: z
    .string()
    .max(512)
    .refine((value) => gitHubWorkItemOrigin(value) === value),
  repository,
  number: z.number().int().positive(),
});

export type GitHubPullRequestIdentity = z.infer<typeof gitHubPullRequestIdentitySchema>;

export const gitHubDevelopmentPullRequestSchema = gitHubPullRequestIdentitySchema.extend({
  nodeId: z.string().min(1).max(500).optional(),
  restId: z.number().int().positive().optional(),
});
export type GitHubDevelopmentPullRequest = z.infer<typeof gitHubDevelopmentPullRequestSchema>;

export function sameGitHubDevelopmentPullRequest(
  saved: GitHubDevelopmentPullRequest | undefined,
  current: GitHubDevelopmentPullRequest,
): boolean {
  if (saved?.restId !== undefined && saved.restId !== current.restId) return false;
  if (saved?.nodeId) {
    return (
      saved.connectionId === current.connectionId && saved.origin === current.origin && saved.nodeId === current.nodeId
    );
  }
  return sameGitHubWorkspacePullRequest(saved, current);
}

export const gitHubWorkspacePullRequestSchema = gitHubDevelopmentPullRequestSchema.extend({
  repositoryId: z
    .string()
    .regex(/^[1-9]\d*$/)
    .optional(),
  rootPath: z.string().max(4096),
  sourceRepository: repository,
  sourceBranch: branch,
  targetBranch: branch,
  state: z.enum(["open", "closed", "merged"]),
  draft: z.boolean(),
  requiresVerification: z.literal(true).optional(),
  checks: z
    .strictObject({
      passed: z.number().int().nonnegative(),
      failed: z.number().int().nonnegative(),
      pending: z.number().int().nonnegative(),
      incomplete: z.boolean(),
    })
    .optional(),
});

export type GitHubWorkspacePullRequest = z.infer<typeof gitHubWorkspacePullRequestSchema>;

const workspace = { workspaceId: z.string().min(1), rootPath: z.string().max(4096).optional() };
export const gitHubWorkspacePullRequestChangeSchema = z.discriminatedUnion("action", [
  z.strictObject({
    ...workspace,
    action: z.literal("link"),
    target: gitHubDevelopmentPullRequestSchema,
    sourceRepository: repository,
    sourceBranch: branch,
    targetBranch: branch,
  }),
  z.strictObject({ ...workspace, action: z.enum(["unlink", "refresh"]), target: gitHubPullRequestIdentitySchema }),
]);

export type GitHubWorkspacePullRequestChange = z.infer<typeof gitHubWorkspacePullRequestChangeSchema>;

export function gitHubWorkspacePullRequestUrl(link: GitHubPullRequestIdentity): string {
  return new URL(`${link.repository}/pull/${link.number}`, link.origin).href;
}

export function sameGitHubWorkspacePullRequest(
  a: GitHubPullRequestIdentity | undefined,
  b: GitHubPullRequestIdentity,
): boolean {
  return Boolean(
    a &&
    a.connectionId === b.connectionId &&
    a.origin === b.origin &&
    a.repository.toLowerCase() === b.repository.toLowerCase() &&
    a.number === b.number,
  );
}

export function matchesGitHubWorkspacePullRequestCheckout(
  link: GitHubWorkspacePullRequest,
  snapshot: {
    available?: boolean;
    stale?: boolean;
    rootPath?: string;
    upstream?: string;
    remotes?: Record<string, string>;
  } | null,
): boolean {
  const upstream = snapshot?.upstream;
  if (
    link.requiresVerification ||
    !snapshot?.available ||
    snapshot.stale ||
    snapshot.rootPath !== link.rootPath ||
    !upstream ||
    !snapshot.remotes
  )
    return false;
  const remotes = Object.entries(snapshot.remotes).filter(([name]) => !name.includes(":"));
  const tracking = remotes
    .filter(([name]) => upstream.startsWith(`${name}/`))
    .sort(([a], [b]) => b.length - a.length)[0];
  const source = tracking && parseGitHubRepositoryRemote(tracking[1], link.origin);
  if (
    !source ||
    `${source.owner}/${source.repo}`.toLowerCase() !== link.sourceRepository.toLowerCase() ||
    upstream.slice(tracking[0].length + 1) !== link.sourceBranch
  )
    return false;
  return remotes.some(([, url]) => {
    const remote = parseGitHubRepositoryRemote(url, link.origin);
    return remote && `${remote.owner}/${remote.repo}`.toLowerCase() === link.repository.toLowerCase();
  });
}
