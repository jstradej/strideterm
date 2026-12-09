import { z } from "zod";

const viewedState = z.enum(["VIEWED", "UNVIEWED", "DISMISSED"]);
type ViewedState = z.infer<typeof viewedState>;
const pageSchema = z.object({
  errors: z.array(z.unknown()).optional(),
  data: z
    .object({
      node: z
        .object({
          id: z.string(),
          headRefOid: z.string(),
          baseRefOid: z.string(),
          files: z.object({
            nodes: z.array(z.object({ path: z.string(), viewerViewedState: viewedState }).nullable()),
            pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
          }),
        })
        .nullable(),
    })
    .optional(),
});

const query = `query PullRequestViewedFiles($id: ID!, $cursor: String) {
  node(id: $id) { ... on PullRequest {
    id headRefOid baseRefOid
    files(first: 100, after: $cursor) {
      nodes { path viewerViewedState }
      pageInfo { hasNextPage endCursor }
    }
  } }
}`;

export async function readGitHubViewedFiles(
  request: (query: string, variables: Record<string, unknown>) => Promise<unknown>,
  id: string,
  revision: { headSha: string; baseSha: string },
  verifyForWrite = false,
): Promise<Map<string, ViewedState>> {
  const states = new Map<string, ViewedState>();
  const seen = new Set<string>();
  let cursor: string | null = null;
  for (let page = 0; page < 3; page++) {
    const result = pageSchema.safeParse(await request(query, { id, cursor }));
    if (!result.success) return verifyForWrite ? new Map() : states;
    if (result.data.errors?.length) return new Map();
    if (!result.data.data?.node) return verifyForWrite ? new Map() : states;
    const node = result.data.data.node;
    if (node.id !== id || node.headRefOid !== revision.headSha || node.baseRefOid !== revision.baseSha) {
      return new Map();
    }
    for (const file of node.files.nodes) {
      if (!file) continue;
      const previous = states.get(file.path);
      if (previous !== undefined && previous !== file.viewerViewedState) return new Map();
      states.set(file.path, file.viewerViewedState);
    }
    const next = node.files.pageInfo;
    if (!next.hasNextPage) break;
    if (!next.endCursor || seen.has(next.endCursor)) return verifyForWrite ? new Map() : states;
    seen.add(next.endCursor);
    cursor = next.endCursor;
  }
  return states;
}
