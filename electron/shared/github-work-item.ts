export interface GitHubIssueLinkRef {
  connectionId: string;
  issueId: string;
  repository: string;
  number: number;
}

export interface GitHubWorkItem {
  ref: GitHubIssueLinkRef & { origin: string };
  summary: string;
  status: "open" | "closed";
}

export const githubWorkItemLimit = 20;
export const githubWorkItemRepository = /^[a-z\d-]+\/(?!\.{1,2}$)[a-z\d_.-]+$/i;

export function gitHubWorkItemOrigin(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const url = URL.parse(value);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    return undefined;
  }
  return url.origin;
}

export function sameGitHubIssueRef(left: GitHubIssueLinkRef, right: GitHubIssueLinkRef): boolean {
  return (
    left.connectionId === right.connectionId &&
    left.issueId === right.issueId &&
    left.repository.toLowerCase() === right.repository.toLowerCase() &&
    left.number === right.number
  );
}

export function gitHubWorkItemUrl(item: GitHubWorkItem, hostUrl: string): string | undefined {
  const origin = gitHubWorkItemOrigin(hostUrl);
  const { ref } = item;
  if (
    !origin ||
    origin !== ref.origin ||
    !githubWorkItemRepository.test(ref.repository) ||
    !Number.isSafeInteger(ref.number) ||
    ref.number < 1
  )
    return undefined;
  return new URL(`/${ref.repository}/issues/${ref.number}`, origin).href;
}

export function canLinkGitHubWorkItem(workspace: {
  kind: string;
  gitRoots?: string[];
  review?: unknown;
  quickfix?: unknown;
}) {
  return (
    !["group", "docker", "github", "azure", "jira", "jira-board", "automation"].includes(workspace.kind) &&
    Boolean(workspace.gitRoots?.length || workspace.review || workspace.quickfix)
  );
}
