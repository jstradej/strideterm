import { z } from "zod";
import type { GitHubIssueStatusOption } from "../shared/github-issue.js";

// Issue statuses are a new GitHub feature: every read here degrades to "no statuses" when the field, the type or the
// whole GraphQL schema is missing (GitHub Enterprise Server), and none of them ever fails the caller.

const statusNodeSchema = z.object({
  id: z.string().min(1).max(200),
  name: z.string().min(1).max(100),
  category: z
    .object({
      key: z.string().max(40),
      state: z.string().max(40).nullish().catch(undefined),
      stateReason: z.string().max(40).nullish().catch(undefined),
    })
    .nullish()
    .catch(undefined),
});

const maxStatuses = 50;

/** Statuses from the `nodes` of a `planningStatuses` connection; nodes that do not parse are skipped. */
export function parseGitHubPlanningStatuses(nodes: unknown): GitHubIssueStatusOption[] {
  if (!Array.isArray(nodes)) return [];
  const options: GitHubIssueStatusOption[] = [];
  for (const node of nodes.slice(0, maxStatuses)) {
    const parsed = statusNodeSchema.safeParse(node);
    if (!parsed.success) continue;
    const { id, name, category } = parsed.data;
    const closes = category?.state === "CLOSED";
    options.push({
      id,
      name,
      category: category?.key ?? "",
      closes,
      ...(closes && category?.stateReason && { stateReason: category.stateReason.toLowerCase() }),
    });
  }
  return options;
}

const statusFields = `id name category { key name state stateReason }`;

type Read = (query: string, variables: Record<string, unknown>) => Promise<unknown>;

function graphQLData(result: unknown): Record<string, unknown> | undefined {
  const envelope = z
    .object({ errors: z.array(z.unknown()).optional(), data: z.record(z.string(), z.unknown()) })
    .safeParse(result);
  return envelope.success && !envelope.data.errors?.length ? envelope.data.data : undefined;
}

/** The statuses of one repository; empty when GitHub has none or the field is unknown. */
export async function readGitHubRepositoryStatuses(
  read: Read,
  owner: string,
  name: string,
): Promise<GitHubIssueStatusOption[]> {
  const data = graphQLData(
    await read(
      `query RepositoryPlanningStatuses($owner: String!, $name: String!) {
        repository(owner: $owner, name: $name) { planningStatuses(first: ${maxStatuses}) { nodes { ${statusFields} } } }
      }`,
      { owner, name },
    ),
  );
  const nodes = (data?.repository as { planningStatuses?: { nodes?: unknown } } | null | undefined)?.planningStatuses
    ?.nodes;
  return parseGitHubPlanningStatuses(nodes);
}

/**
 * Whether the viewer may change this issue's status, and the statuses of its repository. A separate query from the
 * permissions one: a host without the field would otherwise take the close and reopen permissions down with it.
 * Undefined when the host has no statuses or the node is not the expected issue.
 */
export async function readGitHubIssueStatusAccess(
  read: Read,
  nodeId: string,
  issueUrl: string,
): Promise<{ viewerCanSetStatus: boolean; statusOptions: GitHubIssueStatusOption[] } | undefined> {
  const data = graphQLData(
    await read(
      `query IssueStatusAccess($id: ID!) {
        node(id: $id) {
          ... on Issue {
            id url viewerCanSetStatus
            repository { planningStatuses(first: ${maxStatuses}) { nodes { ${statusFields} } } }
          }
        }
      }`,
      { id: nodeId },
    ),
  );
  const node = data?.node as
    | {
        id?: unknown;
        url?: unknown;
        viewerCanSetStatus?: unknown;
        repository?: { planningStatuses?: { nodes?: unknown } };
      }
    | null
    | undefined;
  if (
    !node ||
    node.id !== nodeId ||
    typeof node.url !== "string" ||
    node.url.toLowerCase() !== issueUrl.toLowerCase()
  ) {
    return undefined;
  }
  if (typeof node.viewerCanSetStatus !== "boolean") return undefined;
  const statusOptions = parseGitHubPlanningStatuses(node.repository?.planningStatuses?.nodes);
  return statusOptions.length ? { viewerCanSetStatus: node.viewerCanSetStatus, statusOptions } : undefined;
}

/** Runs the mutation; returns an error message when GitHub refused it. */
export async function mutateGitHubIssueStatus(
  read: Read,
  nodeId: string,
  statusId: string,
): Promise<string | undefined> {
  const result = (await read(
    `mutation SetIssueStatus($issueId: ID!, $statusId: ID!) {
      setIssueStatus(input: { issueId: $issueId, statusId: $statusId }) { clientMutationId }
    }`,
    { issueId: nodeId, statusId },
  )) as { errors?: Array<{ message?: unknown }> } | null;
  const first = result?.errors?.[0];
  if (first)
    return typeof first.message === "string" && first.message
      ? first.message.slice(0, 300)
      : "GitHub refused the status change.";
  return undefined;
}

/** Statuses merged over repositories by name (case-insensitive), in the order first seen. */
export function mergeGitHubIssueStatuses(lists: GitHubIssueStatusOption[][]): GitHubIssueStatusOption[] {
  const merged = new Map<string, GitHubIssueStatusOption>();
  for (const option of lists.flat()) {
    const key = option.name.toLowerCase();
    if (!merged.has(key)) merged.set(key, option);
  }
  return [...merged.values()];
}
