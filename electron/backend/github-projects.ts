import { z } from "zod";
import { GitHubHttpError, isGitHubAccessDenied, isGitHubAuthenticationFailure } from "./github-http-error.js";
import type { GitHubIssue, GitHubIssueProjectPage } from "../shared/github-issue.js";
import type {
  GitHubProjectBoard,
  SavedGitHubProject,
  GitHubProjectFieldChange,
  GitHubProjectFieldChangeResult,
} from "../shared/github-project.js";

type GraphQL = (query: string, variables: Record<string, unknown>) => Promise<unknown>;

const id = z.string().min(1).max(500);
const pageInfo = z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() });
const envelope = z.object({
  data: z.record(z.string(), z.unknown()).nullable().optional(),
  errors: z.array(z.unknown()).optional(),
});
const identity = z.object({ id, login: z.string() });
const layout = z.enum(["BOARD_LAYOUT", "TABLE_LAYOUT", "ROADMAP_LAYOUT"]);
const view = z.object({ id, name: z.string(), number: z.number().int().positive(), layout });
const field = z.object({ id, name: z.string(), options: z.array(z.object({ id, name: z.string() })) });
const ownerType = z.enum(["orgs", "users"]);
const projectRef = z.object({
  type: ownerType,
  owner: z.string().regex(/^[a-z\d-]+$/i),
  number: z.coerce.number().int().positive().max(2147483647),
});

function parseProjectUrl(value: string, hostUrl: string) {
  const url = new URL(value);
  const host = new URL(hostUrl);
  const [, type, owner, projects, number, views, viewNumber, ...extra] = url.pathname.replace(/\/$/, "").split("/");
  if (
    url.origin !== host.origin ||
    url.username ||
    url.password ||
    projects !== "projects" ||
    extra.length ||
    (views !== undefined && (views !== "views" || !/^[1-9]\d{0,8}$/.test(viewNumber || "")))
  ) {
    throw new Error("Enter a Projects URL on the selected GitHub host.");
  }
  return { ...projectRef.parse({ type, owner, number }), viewNumber: viewNumber ? Number(viewNumber) : null };
}

function sameProject(left: ReturnType<typeof parseProjectUrl>, right: ReturnType<typeof parseProjectUrl>) {
  return (
    left.type === right.type && left.owner.toLowerCase() === right.owner.toLowerCase() && left.number === right.number
  );
}

export async function resolveGitHubProject(query: GraphQL, hostUrl: string, url: string): Promise<SavedGitHubProject> {
  const ref = parseProjectUrl(url, hostUrl);
  const ownerField = ref.type === "orgs" ? "organization" : "user";
  const selection = ref.viewNumber ? "view(number: $viewNumber) { id number name layout }" : "";
  const read = `query ProjectAttachment($owner: String!, $number: Int!${ref.viewNumber ? ", $viewNumber: Int!" : ""}) {
    viewer { id login }
    owner: ${ownerField}(login: $owner) { projectV2(number: $number) { id title url ${selection} } }
  }`;
  const schema = z.object({
    viewer: identity,
    owner: z
      .object({
        projectV2: z.object({ id, title: z.string(), url: z.string(), view: view.nullish() }).nullable(),
      })
      .nullable(),
  });
  const response = envelope.parse(
    await query(read, {
      owner: ref.owner,
      number: ref.number,
      ...(ref.viewNumber && { viewNumber: ref.viewNumber }),
    }),
  );
  if (response.errors?.length) throw new Error("GitHub could not verify access to this project.");
  const result = schema.parse(response.data);
  const project = result.owner?.projectV2;
  if (!project) throw new Error("The project is unavailable under this GitHub account.");
  const resolved = parseProjectUrl(project.url, hostUrl);
  if (!sameProject(resolved, ref) || resolved.viewNumber) {
    throw new Error("GitHub returned a different project for this link.");
  }
  const selected = ref.viewNumber ? project.view : null;
  if (ref.viewNumber && selected?.number !== ref.viewNumber) {
    throw new Error("The selected view could not be verified in this project.");
  }
  const projectUrl = new URL(project.url);
  if (selected) projectUrl.pathname = `${projectUrl.pathname.replace(/\/$/, "")}/views/${selected.number}`;
  return {
    projectId: project.id,
    title: project.title,
    accountId: result.viewer.id,
    url: projectUrl.href,
    ...(selected && { viewId: selected.id, viewName: selected.name, layout: selected.layout }),
  };
}

const issueProjectsQuery = `query IssueProjects($id: ID!, $cursor: String) {
  node(id: $id) { ... on Issue {
    id url
    projectItems(first: 10, after: $cursor, includeArchived: false) {
      nodes { project { id title url } }
      pageInfo { hasNextPage endCursor }
    }
  } }
}`;
const issueProjectsResponse = z.object({
  node: z.object({
    id,
    url: z.string(),
    projectItems: z.object({ nodes: z.array(z.unknown()), pageInfo }),
  }),
});
const issueProject = z.object({ project: z.object({ id, title: z.string(), url: z.string() }) });

function matchesIssueNode(node: { id: string; url: string }, nodeId: string, issueUrl: string) {
  const actual = URL.parse(node.url);
  const expected = new URL(issueUrl);
  return (
    node.id === nodeId &&
    actual?.origin === expected.origin &&
    actual.pathname.toLowerCase() === expected.pathname.toLowerCase() &&
    !actual.username &&
    !actual.password
  );
}

export async function readGitHubIssueProjects(
  query: GraphQL,
  nodeId: string,
  issueUrl: string,
  request?: GitHubIssueProjectPage,
): Promise<NonNullable<GitHubIssue["projects"]>> {
  const entries = new Map<string, { title: string; url: string }>();
  try {
    let cursor = request?.cursor ?? null;
    let partial = false;
    const finalPage = request?.number ?? 2;
    for (let page = request?.number ?? 1; page <= finalPage; page++) {
      const response = envelope.parse(await query(issueProjectsQuery, { id: nodeId, cursor }));
      const { node } = issueProjectsResponse.parse(response.data);
      if (!matchesIssueNode(node, nodeId, issueUrl)) {
        return { state: "unavailable", entries: [] };
      }

      partial ||= Boolean(response.errors?.length || node.projectItems.nodes.length > 10);
      for (const raw of node.projectItems.nodes.slice(0, 10)) {
        const parsed = issueProject.safeParse(raw);
        if (!parsed.success) {
          partial = true;
          continue;
        }
        const project = parsed.data.project;
        try {
          const ref = parseProjectUrl(project.url, issueUrl);
          if (ref.viewNumber) {
            partial = true;
            continue;
          }
          const url = new URL(project.url);
          entries.set(project.id, { title: project.title, url: new URL(url.pathname, url.origin).href });
        } catch {
          partial = true;
        }
      }
      const { hasNextPage, endCursor } = node.projectItems.pageInfo;
      if (!hasNextPage) return { state: partial ? "partial" : "complete", entries: [...entries.values()] };
      if (!endCursor || endCursor === cursor || endCursor.length > 1000 || response.errors?.length) break;
      if (page === finalPage && page < 10) {
        return { state: "partial", entries: [...entries.values()], nextPage: { cursor: endCursor, number: page + 1 } };
      }
      cursor = endCursor;
    }
  } catch (cause) {
    if (isGitHubAuthenticationFailure(cause) || (cause instanceof Error && cause.name === "AbortError")) throw cause;
    if (isGitHubAccessDenied(cause)) return { state: "unavailable", entries: [] };
    if (request && isTemporaryProjectReadFailure(cause)) {
      return { state: "partial", entries: [], nextPage: request };
    }
    if (!entries.size) return { state: "unavailable", entries: [] };
  }
  return { state: "partial", entries: [...entries.values()] };
}

const issueProjectActivityLimit = 30;
const issueProjectActivityQuery = `query IssueProjectActivity($id: ID!, $count: Int!, $before: String) {
  node(id: $id) { ... on Issue {
    id url
    timelineItems(last: $count, before: $before, itemTypes: [ADDED_TO_PROJECT_V2_EVENT, REMOVED_FROM_PROJECT_V2_EVENT, PROJECT_V2_ITEM_STATUS_CHANGED_EVENT]) {
      nodes {
        __typename
        ... on ProjectV2Event { project { id title url } }
        ... on AddedToProjectV2Event { id createdAt actor { login } }
        ... on RemovedFromProjectV2Event { id createdAt actor { login } }
        ... on ProjectV2ItemStatusChangedEvent { id createdAt actor { login } previousStatus status }
      }
      pageInfo { hasPreviousPage startCursor }
    }
  } }
}`;
const issueProjectActivityResponse = z.object({
  node: z.object({
    id,
    url: z.string(),
    timelineItems: z.object({
      nodes: z.array(z.unknown()),
      pageInfo: z.object({ hasPreviousPage: z.boolean(), startCursor: z.string().nullable() }),
    }),
  }),
});
const issueProjectEvent = z.object({
  __typename: z.enum(["AddedToProjectV2Event", "RemovedFromProjectV2Event", "ProjectV2ItemStatusChangedEvent"]),
  id,
  createdAt: z.iso.datetime({ offset: true }),
  actor: z.object({ login: z.string() }).nullish(),
  ...issueProject.shape,
  previousStatus: z.string().optional(),
  status: z.string().optional(),
});

export async function readGitHubIssueProjectActivity(
  query: GraphQL,
  nodeId: string,
  issueUrl: string,
  request?: GitHubIssueProjectPage,
): Promise<NonNullable<GitHubIssue["projectActivity"]>> {
  try {
    const response = envelope.parse(
      await query(issueProjectActivityQuery, {
        id: nodeId,
        count: issueProjectActivityLimit,
        before: request?.cursor ?? null,
      }),
    );
    const { node } = issueProjectActivityResponse.parse(response.data);
    if (!matchesIssueNode(node, nodeId, issueUrl)) {
      return { state: "unavailable", events: [] };
    }
    const { nodes, pageInfo } = node.timelineItems;
    const events = new Map<string, NonNullable<GitHubIssue["projectActivity"]>["events"][number]>();
    let incomplete = Boolean(response.errors?.length || nodes.length > issueProjectActivityLimit);
    for (const raw of nodes.slice(-issueProjectActivityLimit)) {
      const parsed = issueProjectEvent.safeParse(raw);
      if (!parsed.success) {
        incomplete = true;
        continue;
      }
      const event = parsed.data;
      try {
        if (parseProjectUrl(event.project.url, issueUrl).viewNumber || events.has(event.id)) {
          incomplete = true;
          continue;
        }
        const url = new URL(event.project.url);
        let transition: string | undefined;
        if (event.__typename === "ProjectV2ItemStatusChangedEvent") {
          if (event.previousStatus === undefined || event.status === undefined) incomplete = true;
          else
            transition = `${event.previousStatus.slice(0, 100) || "No status"} → ${event.status.slice(0, 100) || "No status"}`;
        }
        events.set(event.id, {
          id: event.id,
          kind: event.__typename,
          actor: event.actor?.login || "",
          createdAt: event.createdAt,
          project: { title: event.project.title.slice(0, 256), url: new URL(url.pathname, url.origin).href },
          ...(transition && { transition }),
        });
      } catch {
        incomplete = true;
      }
    }
    const nextNumber = (request?.number ?? 1) + 1;
    const cursor = pageInfo.startCursor;
    const nextPage =
      pageInfo.hasPreviousPage &&
      nextNumber <= 10 &&
      cursor &&
      cursor.length <= 1000 &&
      cursor !== request?.cursor &&
      !response.errors?.length
        ? { number: nextNumber, cursor }
        : undefined;
    return {
      state: incomplete || pageInfo.hasPreviousPage ? "partial" : "complete",
      events: [...events.values()],
      ...(nextPage && { nextPage }),
      ...(incomplete && { incomplete: true }),
    };
  } catch (cause) {
    if (isGitHubAuthenticationFailure(cause) || (cause instanceof Error && cause.name === "AbortError")) throw cause;
    if (request && isTemporaryProjectReadFailure(cause)) return { state: "partial", events: [], nextPage: request };
    return { state: "unavailable", events: [] };
  }
}

const draftBodyLimit = 8_000;
const content = z.object({
  id: id.optional(),
  title: z.string(),
  repository: z.object({ nameWithOwner: z.string() }).optional(),
  number: z.number().int().positive().optional(),
  url: z.string().optional(),
  isDraft: z.boolean().optional(),
  body: z.string().nullish().catch(undefined),
  creator: z.object({ login: z.string() }).nullish().catch(undefined),
  assignees: z.object({ nodes: z.array(z.object({ login: z.string() }).nullable()) }).optional(),
});
const projectItemIdentity = z.object({ id });
const projectItem = z.object({
  id,
  type: z.enum(["ISSUE", "PULL_REQUEST", "DRAFT_ISSUE"]),
  content,
  updatedAt: z.string().optional(),
  fieldValues: z
    .object({ nodes: z.array(z.unknown()), pageInfo })
    .optional()
    .catch(undefined),
});
const singleSelectValue = z.object({ optionId: id, field: z.object({ id }) }).partial();
const unsupportedField = z.union([
  z.strictObject({}),
  z.object({ __typename: z.enum(["ProjectV2Field", "ProjectV2IterationField"]) }),
]);
const projectMetadata = z.object({
  id,
  url: z.string(),
  fields: z
    .object({ nodes: z.array(z.unknown()), pageInfo })
    .optional()
    .catch(undefined),
});
const metadataPage = z.object({ viewer: identity, node: projectMetadata.nullable() });
const board = metadataPage.extend({
  node: projectMetadata
    .extend({
      title: z.string(),
      viewerCanUpdate: z.boolean().optional().catch(undefined),
      items: z.object({ nodes: z.array(z.unknown()), pageInfo }),
    })
    .nullable(),
});
const projectFieldSelection =
  "{ nodes { __typename ... on ProjectV2SingleSelectField { id name options { id name } } } pageInfo { hasNextPage endCursor } }";
const projectFieldsQuery = `query AttachedProjectFields($id: ID!, $cursor: String!) {
  viewer { id login }
  node(id: $id) { ... on ProjectV2 {
    id url
    fields(first: 100, after: $cursor) ${projectFieldSelection}
  } }
}`;
const boardQuery = `query AttachedProject($id: ID!, $cursor: String) {
  viewer { id login }
  node(id: $id) { ... on ProjectV2 {
    id title url viewerCanUpdate
    fields(first: 100) ${projectFieldSelection}
    items(first: 25, after: $cursor) {
      nodes {
        id type updatedAt
        content {
          ... on Node { id }
          ... on DraftIssue { title body creator { login } assignees(first: 10) { nodes { login } } }
          ... on Issue { title number url repository { nameWithOwner } assignees(first: 10) { nodes { login } } }
          ... on PullRequest { title number url isDraft repository { nameWithOwner } assignees(first: 10) { nodes { login } } }
        }
        fieldValues(first: 30) {
          nodes { ... on ProjectV2ItemFieldSingleSelectValue { optionId field { ... on ProjectV2SingleSelectField { id } } } }
          pageInfo { hasNextPage endCursor }
        }
      }
      pageInfo { hasNextPage endCursor }
    }
  } }
}`;

function verifiedCardUrl(item: z.infer<typeof projectItem>, host: string): string | undefined {
  const { url, repository, number } = item.content;
  if (!url || !repository || number === undefined || item.type === "DRAFT_ISSUE") return undefined;
  const target = URL.parse(url);
  const match = target?.pathname.match(/^\/([a-z\d-]+\/[a-z\d_.-]+)\/(issues|pull)\/([1-9]\d*)\/?$/i);
  if (
    !target ||
    target.origin !== host ||
    target.username ||
    target.password ||
    !match ||
    match[1].toLowerCase() !== repository.nameWithOwner.toLowerCase() ||
    match[2] !== (item.type === "ISSUE" ? "issues" : "pull") ||
    match[3] !== String(number)
  ) {
    return undefined;
  }
  return new URL(target.pathname, host).href;
}

function verifyProjectMetadata(project: { id: string; url: string }, accountId: string, saved: SavedGitHubProject) {
  if (project.id !== saved.projectId || accountId !== saved.accountId) {
    throw new Error("GitHub could not verify the attached project under the current account.");
  }
  if (!sameProject(parseProjectUrl(project.url, saved.url), parseProjectUrl(saved.url, saved.url))) {
    throw new Error("GitHub returned a different project for this link.");
  }
}

export function isTemporaryProjectReadFailure(cause: unknown): boolean {
  if (cause instanceof GitHubHttpError) return cause.status >= 500 || cause.status === 408 || Boolean(cause.cooldown);
  return cause instanceof Error && cause.name === "TimeoutError";
}

async function readProjectFields(
  query: GraphQL,
  saved: SavedGitHubProject,
  firstPage: z.infer<typeof projectMetadata>["fields"],
) {
  let page = firstPage;
  let partial = false;
  const seenCursors = new Set<string>();
  const fields = new Map<string, z.infer<typeof field>>();
  for (let pageNumber = 1; page && pageNumber <= 3; pageNumber++) {
    for (const value of page.nodes) {
      const parsed = field.safeParse(value);
      if (parsed.success) fields.set(parsed.data.id, parsed.data);
      else if (!unsupportedField.safeParse(value).success) partial = true;
    }
    const { hasNextPage, endCursor } = page.pageInfo;
    if (!hasNextPage) return { fields: [...fields.values()], partial };
    if (!endCursor || seenCursors.has(endCursor) || pageNumber === 3) break;
    seenCursors.add(endCursor);
    const raw = await query(projectFieldsQuery, { id: saved.projectId, cursor: endCursor });
    if (raw === undefined) break;
    const response = envelope.parse(raw);
    const result = metadataPage.safeParse(response.data);
    if (!result.success || !result.data.node) {
      throw new Error("GitHub could not verify the attached project under the current account.");
    }
    verifyProjectMetadata(result.data.node, result.data.viewer.id, saved);
    if (response.errors?.length) break;
    page = result.data.node.fields;
  }
  return { fields: [...fields.values()], partial: true };
}

const boardItemFieldsQuery = `query AttachedProjectItemFields($id: ID!, $cursor: String!) {
  viewer { id login }
  node(id: $id) { ... on ProjectV2Item {
    id type updatedAt isArchived
    project { id url }
    content { __typename }
    fieldValues(first: 100, after: $cursor) {
      nodes { ... on ProjectV2ItemFieldSingleSelectValue { optionId field { ... on ProjectV2SingleSelectField { id } } } }
      pageInfo { hasNextPage endCursor }
    }
  } }
}`;
const boardItemFieldsPage = z.object({
  viewer: identity,
  node: z
    .object({
      id,
      type: z.string(),
      updatedAt: z.string(),
      isArchived: z.boolean(),
      project: z.object({ id, url: z.string() }),
      content: z.object({ __typename: z.string() }).nullable(),
      fieldValues: projectItem.shape.fieldValues,
    })
    .nullable(),
});

async function readMoreBoardItemFields(
  query: GraphQL,
  saved: SavedGitHubProject,
  item: z.infer<typeof projectItem>,
  cursor: string,
) {
  const raw = await query(boardItemFieldsQuery, { id: item.id, cursor });
  if (raw === undefined) return { hidden: false };
  const response = envelope.parse(raw);
  const result = boardItemFieldsPage.safeParse(response.data);
  if (!result.success || result.data.viewer.id !== saved.accountId) {
    throw new Error("GitHub could not verify the attached project under the current account.");
  }
  const next = result.data.node;
  if (!next) return { hidden: true };
  verifyProjectMetadata(next.project, result.data.viewer.id, saved);
  if (next.id !== item.id) throw new Error("GitHub returned a different project card.");
  if (!next.content || next.isArchived || next.type !== item.type) return { hidden: true };
  if (response.errors?.length || next.updatedAt !== item.updatedAt) return { hidden: false };
  return { hidden: false, fieldValues: next.fieldValues };
}

export async function readGitHubProject(
  query: GraphQL,
  saved: SavedGitHubProject,
  cursor?: string,
): Promise<GitHubProjectBoard> {
  const response = envelope.parse(await query(boardQuery, { id: saved.projectId, cursor: cursor || null }));
  const result = board.safeParse(response.data);
  if (!result.success || !result.data.node) {
    throw new Error("GitHub could not verify the attached project under the current account.");
  }
  const project = result.data.node;
  verifyProjectMetadata(project, result.data.viewer.id, saved);
  const host = new URL(saved.url).origin;
  let optionalReadsAvailable = true;
  const queryAdditionalPage: GraphQL = async (document, variables) => {
    if (!optionalReadsAvailable) return undefined;
    try {
      return await query(document, variables);
    } catch (cause) {
      if (!isTemporaryProjectReadFailure(cause)) throw cause;
      optionalReadsAvailable = false;
      return undefined;
    }
  };
  const fieldMetadata = await readProjectFields(queryAdditionalPage, saved, project.fields);
  let partial = Boolean(response.errors?.length || fieldMetadata.partial);
  const hiddenItemIds = new Set<string>();
  const seenItemIds = new Set<string>();
  const items: GitHubProjectBoard["items"] = [];
  let additionalFieldRequests = 0;
  for (const raw of project.items.nodes) {
    const parsed = projectItem.safeParse(raw);
    if (!parsed.success) {
      partial = true;
      const identity = projectItemIdentity.safeParse(raw);
      if (identity.success) hiddenItemIds.add(identity.data.id);
      continue;
    }
    const item = parsed.data;
    if (seenItemIds.has(item.id) || hiddenItemIds.has(item.id)) {
      partial = true;
      hiddenItemIds.add(item.id);
      continue;
    }
    seenItemIds.add(item.id);
    const url = verifiedCardUrl(item, host);
    if (item.type !== "DRAFT_ISSUE" && !url) partial = true;
    const firstFields = item.fieldValues;
    let lastFields = firstFields;
    let additionalNodes: unknown[] = [];
    if (
      optionalReadsAvailable &&
      additionalFieldRequests < 3 &&
      !response.errors?.length &&
      item.updatedAt &&
      firstFields?.pageInfo.hasNextPage &&
      firstFields.pageInfo.endCursor
    ) {
      additionalFieldRequests++;
      const next = await readMoreBoardItemFields(queryAdditionalPage, saved, item, firstFields.pageInfo.endCursor);
      if (next.hidden) {
        partial = true;
        hiddenItemIds.add(item.id);
        continue;
      }
      if (next.fieldValues) {
        lastFields = next.fieldValues;
        additionalNodes = next.fieldValues.nodes;
      }
    }
    let fieldsPartial = !lastFields || lastFields.pageInfo.hasNextPage || Boolean(response.errors?.length);
    const values = new Map<string, string>();
    const conflictingFields = new Set<string>();
    for (const rawValue of [...(firstFields?.nodes || []), ...additionalNodes]) {
      const parsedValue = singleSelectValue.safeParse(rawValue);
      if (!parsedValue.success) {
        fieldsPartial = true;
        continue;
      }
      const { field: selectedField, optionId } = parsedValue.data;
      if (selectedField && optionId) {
        const previous = values.get(selectedField.id);
        if (previous && previous !== optionId) conflictingFields.add(selectedField.id);
        values.set(selectedField.id, optionId);
      } else if (selectedField || optionId) {
        fieldsPartial = true;
      }
    }
    for (const fieldId of conflictingFields) values.delete(fieldId);
    fieldsPartial ||= conflictingFields.size > 0;
    partial ||= fieldsPartial;
    items.push({
      id: item.id,
      type: item.type,
      ...(item.content.id && { contentId: item.content.id }),
      title: item.content.title,
      url,
      number: item.content.number,
      repository: item.content.repository?.nameWithOwner,
      draft: item.content.isDraft,
      ...(item.type === "DRAFT_ISSUE" &&
        typeof item.content.body === "string" && {
          draftDetail: {
            body: item.content.body.slice(0, draftBodyLimit),
            truncated: item.content.body.length > draftBodyLimit,
            author: item.content.creator?.login,
          },
        }),
      assignees: item.content.assignees?.nodes.flatMap((login) => (login ? [login.login] : [])) || [],
      fields: Object.fromEntries(values),
      fieldsPartial,
    });
  }
  const { hasNextPage, endCursor } = project.items.pageInfo;
  const nextCursor = hasNextPage && endCursor && endCursor !== cursor ? endCursor : null;
  return {
    title: project.title,
    url: saved.url,
    layout: saved.layout,
    fields: fieldMetadata.fields,
    items: items.filter((item) => !hiddenItemIds.has(item.id)),
    ...(hiddenItemIds.size > 0 && { hiddenItemIds: [...hiddenItemIds] }),
    partial: partial || (hasNextPage && !nextCursor),
    nextCursor,
    viewer: result.data.viewer.login,
    viewerCanUpdate: project.viewerCanUpdate,
  };
}

const projectCardFieldQuery = `query ProjectCardField($itemId: ID!, $fieldId: ID!, $cursor: String) {
  viewer { id login }
  item: node(id: $itemId) { ... on ProjectV2Item {
    id type isArchived updatedAt
    content { __typename ... on Node { id } }
    project { id url viewerCanUpdate }
    fieldValues(first: 100, after: $cursor) {
      nodes { ... on ProjectV2ItemFieldSingleSelectValue { optionId field { ... on ProjectV2SingleSelectField { id } } } }
      pageInfo { hasNextPage endCursor }
    }
  } }
  field: node(id: $fieldId) { ... on ProjectV2SingleSelectField {
    id name options { id name }
    project { id }
  } }
}`;
const draftCardQuery = `query VerifyProjectDraftCard($itemId: ID!, $includeDetail: Boolean!) {
  viewer { id login }
  item: node(id: $itemId) { ... on ProjectV2Item {
    id type isArchived project { id url }
    content {
      __typename
      ... on DraftIssue @include(if: $includeDetail) {
        title body creator { login } assignees(first: 10) { nodes { login } }
      }
    }
  } }
}`;
const draftCard = z.object({
  viewer: identity,
  item: z.object({
    id,
    type: z.literal("DRAFT_ISSUE"),
    isArchived: z.literal(false),
    project: z.object({ id, url: z.string() }),
    content: content.extend({ __typename: z.literal("DraftIssue"), title: z.string().optional() }),
  }),
});

async function lookupGitHubProjectDraftCard(
  query: GraphQL,
  saved: SavedGitHubProject,
  itemId: string,
  includeDetail: boolean,
) {
  const response = envelope.parse(await query(draftCardQuery, { itemId, includeDetail }));
  const parsed = draftCard.safeParse(response.data);
  if (response.errors?.length || !parsed.success || parsed.data.item.id !== itemId) return undefined;
  verifyProjectMetadata(parsed.data.item.project, parsed.data.viewer.id, saved);
  return parsed.data.item;
}

export async function verifyGitHubProjectDraftCard(
  query: GraphQL,
  saved: SavedGitHubProject,
  itemId: string,
): Promise<void> {
  if (!(await lookupGitHubProjectDraftCard(query, saved, itemId, false))) {
    throw new Error("This GitHub project card is no longer an available draft.");
  }
}

export async function readGitHubProjectDraftCard(
  query: GraphQL,
  saved: SavedGitHubProject,
  itemId: string,
): Promise<GitHubProjectBoard["sourceDraft"]> {
  const item = await lookupGitHubProjectDraftCard(query, saved, itemId, true);
  if (!item || typeof item.content.title !== "string") return undefined;
  const { title, body, creator, assignees } = item.content;
  return {
    id: item.id,
    type: "DRAFT_ISSUE",
    title,
    ...(typeof body === "string" && {
      draftDetail: {
        body: body.slice(0, draftBodyLimit),
        truncated: body.length > draftBodyLimit,
        author: creator?.login,
      },
    }),
    assignees: assignees?.nodes.flatMap((actor) => (actor ? [actor.login] : [])) || [],
    fields: {},
    fieldsPartial: true,
  };
}

const projectCardField = z.object({
  viewer: identity,
  item: z.object({
    id,
    type: z.enum(["DRAFT_ISSUE", "ISSUE", "PULL_REQUEST"]),
    isArchived: z.literal(false),
    updatedAt: z.string(),
    content: z.object({ id: id.optional(), __typename: z.enum(["DraftIssue", "Issue", "PullRequest"]) }),
    project: z.object({ id, url: z.string(), viewerCanUpdate: z.boolean() }),
    fieldValues: z.object({ nodes: z.array(singleSelectValue), pageInfo }),
  }),
  field: field.extend({ project: z.object({ id }) }),
});
const changeProjectCardField = `mutation ChangeProjectCardField($input: UpdateProjectV2ItemFieldValueInput!) {
  updateProjectV2ItemFieldValue(input: $input) { projectV2Item { id } }
}`;

const clearProjectCardField = `mutation ClearProjectCardField($input: ClearProjectV2ItemFieldValueInput!) {
  clearProjectV2ItemFieldValue(input: $input) { projectV2Item { id } }
}`;
const projectCardMutationReceipt = z.object({ projectV2Item: z.object({ id }) });

async function readProjectCardField(query: GraphQL, saved: SavedGitHubProject, change: GitHubProjectFieldChange) {
  let cursor: string | null = null;
  let updatedAt: string | undefined;
  let fieldSignature: string | undefined;
  let itemType: GitHubProjectFieldChange["expectedItemType"] = change.expectedItemType;
  let contentId = change.expectedContentId;
  let canWrite = true;
  const seenCursors = new Set<string>();
  const knownValues = new Set<string>();
  for (let page = 1; page <= 3; page++) {
    const response = envelope.parse(
      await query(projectCardFieldQuery, { itemId: change.itemId, fieldId: change.fieldId, cursor }),
    );
    const parsed = projectCardField.safeParse(response.data);
    if (response.errors?.length || !parsed.success) {
      throw new Error("GitHub could not verify the project card and field.");
    }
    const { viewer, item, field } = parsed.data;
    verifyProjectMetadata(item.project, viewer.id, saved);
    if (item.id !== change.itemId || field.id !== change.fieldId || field.project.id !== saved.projectId) {
      throw new Error("GitHub returned a different project card or field.");
    }
    if (new Set(field.options.map((option) => option.id)).size !== field.options.length) {
      throw new Error("GitHub returned duplicate options for the project field.");
    }
    const signature = JSON.stringify([
      field.name,
      field.options.map(({ id, name }) => JSON.stringify([id, name])).sort(),
    ]);
    if (fieldSignature !== undefined && fieldSignature !== signature) {
      throw new Error("The project field changed while loading the card. Refresh the project before confirming again.");
    }
    fieldSignature = signature;
    const expectedContent = { DRAFT_ISSUE: "DraftIssue", ISSUE: "Issue", PULL_REQUEST: "PullRequest" };
    if ((itemType && item.type !== itemType) || item.content.__typename !== expectedContent[item.type]) {
      throw new Error("The project card type changed. Refresh the project before confirming again.");
    }
    if (item.type !== "DRAFT_ISSUE" && !item.content.id) {
      throw new Error("GitHub did not verify the project card content ID.");
    }
    if (contentId && item.content.id !== contentId) {
      throw new Error("The project card content changed. Refresh the project before confirming again.");
    }
    contentId = item.content.id;
    itemType = item.type;
    if (updatedAt !== undefined && updatedAt !== item.updatedAt) {
      throw new Error(
        "The project card changed while loading its fields. Refresh the project before confirming again.",
      );
    }
    updatedAt = item.updatedAt;
    canWrite &&= item.project.viewerCanUpdate;
    for (const value of item.fieldValues.nodes) {
      if (Boolean(value.field) !== Boolean(value.optionId)) {
        throw new Error("GitHub did not return a complete value for the project field.");
      }
      if (value.field?.id === change.fieldId && value.optionId) knownValues.add(value.optionId);
    }
    if (knownValues.size > 1) {
      throw new Error("GitHub returned conflicting values for the project field.");
    }
    const { endCursor, hasNextPage } = item.fieldValues.pageInfo;
    if (!hasNextPage) {
      return {
        itemType,
        contentId,
        optionId: knownValues.values().next().value ?? null,
        fieldName: field.name,
        options: field.options,
        canWrite,
      };
    }
    if (!endCursor || seenCursors.has(endCursor)) break;
    seenCursors.add(endCursor);
    cursor = endCursor;
  }
  throw new Error("GitHub did not return a complete value for the project field.");
}

export async function updateGitHubProjectCardField(
  query: GraphQL,
  saved: SavedGitHubProject,
  change: GitHubProjectFieldChange,
  assertCurrent?: () => void,
  verifyQuery: GraphQL = query,
): Promise<GitHubProjectFieldChangeResult> {
  const current = await readProjectCardField(query, saved, change);
  assertCurrent?.();
  if (!current.canWrite) {
    return { state: "rejected", optionId: current.optionId, viewerCanUpdate: false };
  }
  const target = current.options.find((option) => option.id === change.targetOptionId);
  if (change.targetOptionId !== null && !target) {
    throw new Error("The requested project field option is unavailable.");
  }
  if (current.optionId !== change.expectedOptionId) return { state: "conflict", optionId: current.optionId };
  const currentName = current.options.find((option) => option.id === current.optionId)?.name ?? null;
  if (
    current.fieldName !== change.fieldName ||
    currentName !== change.expectedOptionName ||
    (target?.name ?? null) !== change.targetOptionName
  ) {
    throw new Error("The project field or one of its options changed. Refresh the project before confirming again.");
  }
  if (current.optionId === change.targetOptionId) return { state: "confirmed", optionId: current.optionId };

  let rejected = false;
  let refusal: GitHubHttpError | undefined;
  try {
    const input = { projectId: saved.projectId, itemId: change.itemId, fieldId: change.fieldId };
    const response = envelope.parse(
      await (change.targetOptionId === null
        ? query(clearProjectCardField, { input })
        : query(changeProjectCardField, {
            input: { ...input, value: { singleSelectOptionId: change.targetOptionId } },
          })),
    );
    const operation = change.targetOptionId === null ? "clearProjectV2ItemFieldValue" : "updateProjectV2ItemFieldValue";
    const receipt = projectCardMutationReceipt.safeParse(response.data?.[operation]);
    if (receipt.success && receipt.data.projectV2Item.id !== change.itemId) {
      return { state: "uncertain" };
    }
    rejected = Boolean(response.errors?.length);
  } catch (cause) {
    if (isGitHubAuthenticationFailure(cause)) throw cause;
    if (cause instanceof GitHubHttpError && cause.status >= 400 && cause.status < 500 && cause.status !== 408) {
      rejected = true;
      refusal = cause;
    }
    // Read back after a rejected or lost response, without retrying the write.
  }
  try {
    assertCurrent?.();
    const after = await readProjectCardField(verifyQuery, saved, {
      ...change,
      expectedItemType: current.itemType,
      expectedContentId: current.contentId,
    });
    assertCurrent?.();
    const afterTarget = after.options.find((option) => option.id === change.targetOptionId);
    const afterOriginal = after.options.find((option) => option.id === current.optionId);
    const fieldChanged =
      after.fieldName !== change.fieldName ||
      (current.optionId !== null && (!afterOriginal || afterOriginal.name !== change.expectedOptionName)) ||
      (change.targetOptionId !== null && (!afterTarget || afterTarget.name !== change.targetOptionName));
    const state =
      fieldChanged || (after.optionId !== current.optionId && (refusal || after.optionId !== change.targetOptionId))
        ? "conflict"
        : after.optionId === change.targetOptionId
          ? "confirmed"
          : rejected
            ? "rejected"
            : "uncertain";
    return {
      state,
      optionId: after.optionId,
      ...(fieldChanged && { fieldChanged: true as const }),
      ...(state === "rejected" && refusal && { rejectionMessage: refusal.message }),
      ...(!after.canWrite && { viewerCanUpdate: false as const }),
    };
  } catch (cause) {
    if (isGitHubAuthenticationFailure(cause)) throw cause;
    if (refusal) {
      assertCurrent?.();
      return { state: "rejected", optionId: current.optionId, rejectionMessage: refusal.message };
    }
    return { state: "uncertain" };
  }
}
