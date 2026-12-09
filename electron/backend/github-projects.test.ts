import { expect, test, vi } from "vitest";
import { GitHubHttpError } from "./github-api.js";
import {
  readGitHubIssueProjects,
  readGitHubIssueProjectActivity,
  readGitHubProject,
  readGitHubProjectDraftCard,
  resolveGitHubProject,
  updateGitHubProjectCardField,
  verifyGitHubProjectDraftCard,
} from "./github-projects.js";

const host = "https://github.com";
const projectUrl = `${host}/orgs/acme/projects/2`;
const viewer = { id: "resolved-account", login: "alice" };
const withoutNextPage = { hasNextPage: false, endCursor: null };

test("verifies the draft card under the attached project and authenticated account", async () => {
  const saved = { projectId: "project-2", title: "Work", url: projectUrl, accountId: viewer.id };
  const draft = {
    id: "card-1",
    type: "DRAFT_ISSUE",
    isArchived: false,
    content: { __typename: "DraftIssue" },
    project: { id: saved.projectId, url: projectUrl },
  };
  const query = vi
    .fn()
    .mockResolvedValueOnce({ data: { viewer, item: draft } })
    .mockResolvedValueOnce({ data: { viewer, item: { ...draft, type: "ISSUE" } } })
    .mockResolvedValueOnce({ data: { viewer: { ...viewer, id: "other" }, item: draft } });
  await expect(verifyGitHubProjectDraftCard(query, saved, draft.id)).resolves.toBeUndefined();
  expect(query).toHaveBeenNthCalledWith(1, expect.stringContaining("VerifyProjectDraftCard"), {
    itemId: draft.id,
    includeDetail: false,
  });
  await expect(verifyGitHubProjectDraftCard(query, saved, draft.id)).rejects.toThrow("no longer an available draft");
  await expect(verifyGitHubProjectDraftCard(query, saved, draft.id)).rejects.toThrow("under the current account");
});

test("returns the exact draft detail without presenting unverified field values", async () => {
  const saved = { projectId: "project-2", title: "Work", url: projectUrl, accountId: viewer.id };
  const query = vi.fn().mockResolvedValue({
    data: {
      viewer,
      item: {
        id: "card-1",
        type: "DRAFT_ISSUE",
        isArchived: false,
        project: { id: saved.projectId, url: projectUrl },
        content: { __typename: "DraftIssue", title: "Investigate", body: "Description", creator: { login: "alice" } },
      },
    },
  });
  await expect(readGitHubProjectDraftCard(query, saved, "card-1")).resolves.toMatchObject({
    id: "card-1",
    title: "Investigate",
    fields: {},
    fieldsPartial: true,
    draftDetail: { body: "Description", author: "alice", truncated: false },
  });
  expect(query).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("VerifyProjectDraftCard"), {
    itemId: "card-1",
    includeDetail: true,
  });
});

test("resolves the exact view number on the selected account in one request", async () => {
  const view = { id: "view-2", number: 2, layout: "BOARD_LAYOUT", name: "Team board" };
  const page = (resolvedView: typeof view | null) => ({
    data: {
      viewer,
      owner: { projectV2: { id: "project-2", title: "Work", url: projectUrl, view: resolvedView } },
    },
  });
  const graph = vi
    .fn()
    .mockResolvedValueOnce(page(view))
    .mockResolvedValueOnce(page({ ...view, number: 3 }));
  await expect(resolveGitHubProject(graph, host, `${projectUrl}/views/2`)).resolves.toMatchObject({
    projectId: "project-2",
    viewId: "view-2",
    accountId: viewer.id,
    url: `${projectUrl}/views/2`,
    layout: "BOARD_LAYOUT",
  });
  expect(graph).toHaveBeenCalledOnce();
  expect(graph.mock.calls[0][0]).toContain("view(number: $viewNumber)");
  expect(graph.mock.calls[0][1]).toEqual({ owner: "acme", number: 2, viewNumber: 2 });
  await expect(resolveGitHubProject(graph, host, `${projectUrl}/views/2`)).rejects.toThrow(
    "view could not be verified",
  );
});

test("supports a personal project and refuses a different origin before querying GraphQL", async () => {
  const url = `${host}/users/alice/projects/2`;
  const graph = vi
    .fn()
    .mockResolvedValue({ data: { viewer, owner: { projectV2: { id: "project-2", title: "Work", url } } } });
  await expect(resolveGitHubProject(graph, host, "https://other.example/users/alice/projects/2")).rejects.toThrow(
    "selected GitHub host",
  );
  expect(graph).not.toHaveBeenCalled();
  await expect(resolveGitHubProject(graph, host, url)).resolves.toMatchObject({
    accountId: viewer.id,
    projectId: "project-2",
  });
  expect(graph.mock.calls[0][0]).toContain("owner: user");
});

test("returns only visible cards and indicates partial results or the next page", async () => {
  const saved = { projectId: "project-2", accountId: viewer.id, title: "Work", url: projectUrl };
  const misplacedIssueUrls = [
    `${host}/acme/other/issues/7`,
    `${host}/acme/repo/issues/8`,
    `${host}/acme/repo/pull/7`,
    "https://another.example/acme/repo/issues/7",
    "https://user@github.com/acme/repo/issues/7",
  ];
  const graph = vi.fn().mockResolvedValue({
    errors: [{ message: "Restricted project item" }],
    data: {
      viewer,
      node: {
        id: saved.projectId,
        title: saved.title,
        viewerCanUpdate: false,
        url: saved.url,
        fields: {
          nodes: [{ id: "status", name: "Status", options: [{ id: "open", name: "Open" }] }],
          pageInfo: withoutNextPage,
        },
        items: {
          nodes: [
            { id: "hidden", type: "REDACTED", content: null },
            ...["First version", "Conflicting version"].map((title) => ({
              id: "conflicting-card",
              type: "DRAFT_ISSUE",
              content: { title },
              fieldValues: { nodes: [], pageInfo: withoutNextPage },
            })),
            ...misplacedIssueUrls.map((url, index) => ({
              id: `invalid-${index}`,
              type: "ISSUE",
              content: { title: "Mismatched link", number: 7, url, repository: { nameWithOwner: "acme/repo" } },
              fieldValues: { nodes: [], pageInfo: withoutNextPage },
            })),
            {
              id: "draft-1",
              type: "DRAFT_ISSUE",
              content: { title: "Design idea", body: "x".repeat(8_001), creator: { login: "alice" } },
              fieldValues: { nodes: [], pageInfo: withoutNextPage },
            },
            {
              id: "card-1",
              type: "PULL_REQUEST",
              content: {
                title: "Fix login",
                number: 7,
                isDraft: true,
                body: "Unexpected body on a pull request",
                url: `${host}/acme/repo/pull/7`,
                repository: { nameWithOwner: "acme/repo" },
                assignees: { nodes: [{ login: "alice" }] },
              },
              fieldValues: { nodes: [{ field: { id: "status" }, optionId: "open" }], pageInfo: withoutNextPage },
            },
          ],
          pageInfo: { hasNextPage: true, endCursor: "next-page" },
        },
      },
    },
  });
  const result = await readGitHubProject(graph, saved);
  expect(result).toMatchObject({
    partial: true,
    viewerCanUpdate: false,
    nextCursor: "next-page",
    hiddenItemIds: ["hidden", "conflicting-card"],
    items: [
      ...misplacedIssueUrls.map((_url, index) => ({ id: `invalid-${index}`, url: undefined })),
      {
        id: "draft-1",
        type: "DRAFT_ISSUE",
        draftDetail: { author: "alice", body: "x".repeat(8_000), truncated: true },
      },
      {
        repository: "acme/repo",
        number: 7,
        url: `${host}/acme/repo/pull/7`,
        draft: true,
        assignees: ["alice"],
        fields: { status: "open" },
      },
    ],
  });
  expect(result.items.at(-1)?.draftDetail).toBeUndefined();
  expect(graph.mock.calls[0][0]).toContain("... on DraftIssue { title body creator");
  expect(graph.mock.calls[0][0]).toContain("viewerCanUpdate");
  await expect(readGitHubProject(graph, { ...saved, url: `${projectUrl}/views/1` })).resolves.toMatchObject({
    url: `${projectUrl}/views/1`,
  });
  await expect(readGitHubProject(graph, { ...saved, url: `${host}/orgs/other/projects/2` })).rejects.toThrow(
    "different project",
  );
  await expect(readGitHubProject(graph, { ...saved, accountId: "unrelated" })).rejects.toThrow("current account");
});

test.each([null, "", "page-2"])("marks a stalled card cursor %j as incomplete", async (endCursor) => {
  const saved = { projectId: "project-2", accountId: viewer.id, title: "Work", url: projectUrl };
  const graph = vi.fn().mockResolvedValue({
    data: {
      viewer,
      node: {
        id: saved.projectId,
        title: saved.title,
        url: saved.url,
        fields: { nodes: [], pageInfo: withoutNextPage },
        items: { nodes: [], pageInfo: { hasNextPage: true, endCursor } },
      },
    },
  });
  await expect(readGitHubProject(graph, saved, "page-2")).resolves.toMatchObject({
    nextCursor: null,
    partial: true,
  });
});

test("keeps visible cards when their field values are unavailable or contradictory", async () => {
  const saved = { projectId: "project-2", accountId: viewer.id, title: "Work", url: projectUrl };
  const draft = { id: "draft-1", type: "DRAFT_ISSUE", content: { title: "Design idea" } };
  const graph = vi.fn().mockResolvedValue({
    data: {
      viewer,
      node: {
        id: saved.projectId,
        title: saved.title,
        url: saved.url,
        fields: { nodes: [], pageInfo: withoutNextPage },
        items: {
          nodes: [
            { ...draft, fieldValues: null },
            {
              ...draft,
              id: "draft-2",
              fieldValues: {
                nodes: [
                  {},
                  { field: { id: "status" }, optionId: "open" },
                  { field: { id: "priority" }, optionId: "high" },
                  { field: { id: "status" }, optionId: "closed" },
                  null,
                ],
                pageInfo: withoutNextPage,
              },
            },
            { ...draft, id: "draft-3", fieldValues: { nodes: [{}], pageInfo: withoutNextPage } },
          ],
          pageInfo: withoutNextPage,
        },
      },
    },
  });
  const result = await readGitHubProject(graph, saved);
  expect(result.hiddenItemIds).toBeUndefined();
  expect(result.partial).toBe(true);
  expect(result.items.map(({ id, fields, fieldsPartial }) => ({ id, fields, fieldsPartial }))).toEqual([
    { id: "draft-1", fields: {}, fieldsPartial: true },
    { id: "draft-2", fields: { priority: "high" }, fieldsPartial: true },
    { id: "draft-3", fields: {}, fieldsPartial: false },
  ]);
});

test.each(["complete", "cycle", "different account", "missing fields", "partial fields"] as const)(
  "reads the field metadata pages under the same project and account (%s)",
  async (scenario) => {
    const saved = { projectId: "project-2", accountId: viewer.id, title: "Work", url: projectUrl };
    const status = { id: "status", name: "Status", options: [{ id: "open", name: "Open" }] };
    const priority = { id: "priority", name: "Priority", options: [{ id: "high", name: "High" }] };
    const project = { id: saved.projectId, url: saved.url };
    const firstPageInfo = { hasNextPage: true, endCursor: "more-fields" };
    const graph = vi
      .fn()
      .mockResolvedValueOnce({
        data: {
          viewer,
          node: {
            ...project,
            title: saved.title,
            fields: { nodes: [status, { __typename: "ProjectV2IterationField" }], pageInfo: firstPageInfo },
            items: { nodes: [], pageInfo: withoutNextPage },
          },
        },
      })
      .mockResolvedValueOnce({
        data: {
          viewer: scenario === "different account" ? { ...viewer, id: "unexpected" } : viewer,
          node: {
            ...project,
            fields:
              scenario === "missing fields"
                ? null
                : {
                    nodes:
                      scenario === "partial fields"
                        ? [status, priority, { __typename: "ProjectV2SingleSelectField", options: null }]
                        : [status, priority],
                    pageInfo: scenario === "cycle" ? firstPageInfo : withoutNextPage,
                  },
          },
        },
      });
    const read = readGitHubProject(graph, saved);
    if (scenario === "different account") {
      await expect(read).rejects.toThrow("current account");
    } else {
      await expect(read).resolves.toMatchObject({
        fields: scenario === "missing fields" ? [status] : [status, priority],
        partial: scenario !== "complete",
        nextCursor: null,
      });
    }
    expect(graph).toHaveBeenCalledTimes(2);
    expect(graph.mock.calls[1][0]).toContain("fields(first: 100, after: $cursor)");
    expect(graph.mock.calls[1][0]).not.toContain("items(");
    expect(graph.mock.calls[1][1]).toEqual({ id: saved.projectId, cursor: "more-fields" });
  },
);

const statusProject = { projectId: "project-2", title: "Work", accountId: viewer.id, url: projectUrl };
const statusChange = {
  itemId: "card-1",
  fieldId: "status",
  fieldName: "Status",
  expectedOptionId: "open",
  expectedOptionName: "Open",
  targetOptionId: "done",
  targetOptionName: "Done",
};

function statusSnapshot(optionId: string | null, projectId = statusProject.projectId, viewerCanUpdate = true) {
  return {
    data: {
      viewer,
      item: {
        id: statusChange.itemId,
        type: "ISSUE",
        isArchived: false,
        updatedAt: "2026-03-02T09:00:00Z",
        content: { id: "issue-node", __typename: "Issue" },
        project: { id: projectId, url: statusProject.url, viewerCanUpdate },
        fieldValues: {
          nodes: optionId === null ? [] : [{ field: { id: statusChange.fieldId }, optionId }],
          pageInfo: withoutNextPage as { hasNextPage: boolean; endCursor: string | null },
        },
      },
      field: {
        id: statusChange.fieldId,
        name: "Status",
        project: { id: statusProject.projectId },
        options: [
          { id: "open", name: "Open" },
          { id: "done", name: "Done" },
        ],
      },
    },
  };
}

test("refuses a stale status change or a card belonging to a different project before mutation", async () => {
  const graph = vi
    .fn()
    .mockResolvedValueOnce(statusSnapshot("done"))
    .mockResolvedValueOnce(statusSnapshot("open", "other"));
  await expect(updateGitHubProjectCardField(graph, statusProject, statusChange)).resolves.toEqual({
    state: "conflict",
    optionId: "done",
  });
  await expect(updateGitHubProjectCardField(graph, statusProject, statusChange)).rejects.toThrow("current account");
  expect(graph.mock.calls.every(([query]) => query.startsWith("query ProjectCardField"))).toBe(true);
});

test("refuses to mutate a draft that became an issue after it was selected", async () => {
  const graph = vi.fn().mockResolvedValue(statusSnapshot("open"));
  await expect(
    updateGitHubProjectCardField(graph, statusProject, { ...statusChange, expectedItemType: "DRAFT_ISSUE" }),
  ).rejects.toThrow("The project card type changed");
  expect(graph.mock.calls.every(([query]) => query.startsWith("query ProjectCardField"))).toBe(true);
});

test("refuses a card write when the content ID no longer matches the selected card", async () => {
  const snapshot = statusSnapshot("open");
  const graph = vi.fn().mockResolvedValue({
    data: { ...snapshot.data, item: { ...snapshot.data.item, content: { id: "replacement", __typename: "Issue" } } },
  });
  await expect(
    updateGitHubProjectCardField(graph, statusProject, { ...statusChange, expectedContentId: "original" }),
  ).rejects.toThrow("The project card content changed");
  expect(graph.mock.calls.every(([query]) => query.startsWith("query ProjectCardField"))).toBe(true);
});

test("refuses a project card write when the linked issue ID is missing", async () => {
  const snapshot = statusSnapshot("open");
  const graph = vi.fn().mockResolvedValue({
    data: { ...snapshot.data, item: { ...snapshot.data.item, content: { __typename: "Issue" } } },
  });
  await expect(updateGitHubProjectCardField(graph, statusProject, statusChange)).rejects.toThrow(
    "GitHub did not verify the project card content ID.",
  );
  expect(graph).toHaveBeenCalledOnce();
});

test("does not confirm a lost project mutation response against replacement card content", async () => {
  const snapshot = statusSnapshot("done");
  const readback = {
    data: { ...snapshot.data, item: { ...snapshot.data.item, content: { id: "replacement", __typename: "Issue" } } },
  };
  const graph = vi
    .fn()
    .mockResolvedValueOnce(statusSnapshot("open"))
    .mockRejectedValueOnce(new Error("Response lost"))
    .mockResolvedValueOnce(readback);
  await expect(updateGitHubProjectCardField(graph, statusProject, statusChange)).resolves.toEqual({
    state: "uncertain",
  });
  expect(graph.mock.calls.filter(([query]) => query.startsWith("mutation"))).toHaveLength(1);
});

test("refuses a read-only project before mutation", async () => {
  const graph = vi.fn().mockResolvedValue(statusSnapshot("open", statusProject.projectId, false));
  await expect(updateGitHubProjectCardField(graph, statusProject, statusChange)).resolves.toEqual({
    state: "rejected",
    optionId: "open",
    viewerCanUpdate: false,
  });
  expect(graph).toHaveBeenCalledOnce();
});

test.each([true, false])("reads back the status after losing the mutation response (readable=%s)", async (readable) => {
  const graph = vi
    .fn()
    .mockResolvedValueOnce(statusSnapshot("open"))
    .mockRejectedValueOnce(new Error("Connection reset"));
  if (readable) graph.mockResolvedValueOnce(statusSnapshot("done"));
  else graph.mockRejectedValueOnce(new Error("Could not read the card"));
  await expect(updateGitHubProjectCardField(graph, statusProject, statusChange)).resolves.toEqual(
    readable ? { state: "confirmed", optionId: "done" } : { state: "uncertain" },
  );
  expect(graph).toHaveBeenCalledTimes(3);
  expect(graph.mock.calls.map(([query]) => query.startsWith("mutation"))).toEqual([false, true, false]);
  expect(graph.mock.calls[1][1]).toEqual({
    input: {
      projectId: "project-2",
      itemId: "card-1",
      fieldId: "status",
      value: { singleSelectOptionId: "done" },
    },
  });
});

test.each([0, 1])("reports a conflict when option %i is renamed during the write", async (optionIndex) => {
  const after = statusSnapshot("done");
  after.data.field.options[optionIndex].name = "Archived";
  const graph = vi
    .fn()
    .mockResolvedValueOnce(statusSnapshot("open"))
    .mockResolvedValueOnce({ data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: statusChange.itemId } } } })
    .mockResolvedValueOnce(after);
  await expect(updateGitHubProjectCardField(graph, statusProject, statusChange)).resolves.toEqual({
    state: "conflict",
    optionId: "done",
    fieldChanged: true,
  });
  expect(graph.mock.calls.filter(([query]) => query.startsWith("mutation"))).toHaveLength(1);
});

test.each(["set", "clear"])("does not confirm a %s response for another project card", async (action) => {
  const clear = action === "clear";
  const change = clear ? { ...statusChange, targetOptionId: null, targetOptionName: null } : statusChange;
  const operation = clear ? "clearProjectV2ItemFieldValue" : "updateProjectV2ItemFieldValue";
  const graph = vi
    .fn()
    .mockResolvedValueOnce(statusSnapshot("open"))
    .mockResolvedValueOnce({ data: { [operation]: { projectV2Item: { id: "another-card" } } } });
  await expect(updateGitHubProjectCardField(graph, statusProject, change)).resolves.toEqual({ state: "uncertain" });
  expect(graph).toHaveBeenCalledTimes(2);
});

test("reports a provider rejection separately when the confirmed value has not changed", async () => {
  const graph = vi
    .fn()
    .mockResolvedValueOnce(statusSnapshot("open"))
    .mockResolvedValueOnce({ errors: [{ message: "Mutation denied" }] })
    .mockResolvedValueOnce(statusSnapshot("open"));
  await expect(updateGitHubProjectCardField(graph, statusProject, statusChange)).resolves.toEqual({
    state: "rejected",
    optionId: "open",
  });
  expect(graph.mock.calls.map(([query]) => query.startsWith("mutation"))).toEqual([false, true, false]);
});

test.each([
  ["a pending write", "open", true],
  ["an already satisfied write", "done", true],
  ["a read-only field", "open", false],
] as const)("checks changed project access after reading %s", async (_scenario, optionId, canWrite) => {
  const graph = vi.fn().mockResolvedValue(statusSnapshot(optionId, statusProject.projectId, canWrite));
  const change =
    optionId === "done" ? { ...statusChange, expectedOptionId: "done", expectedOptionName: "Done" } : statusChange;
  await expect(
    updateGitHubProjectCardField(graph, statusProject, change, () => {
      throw new Error("The project was detached");
    }),
  ).rejects.toThrow("The project was detached");
  expect(graph).toHaveBeenCalledOnce();
});

test.each([{ fieldName: "Old status" }, { expectedOptionName: "Old open" }, { targetOptionName: "Old done" }])(
  "rejects a project field confirmation with a stale label (%j)",
  async (labels) => {
    const graph = vi.fn().mockResolvedValue(statusSnapshot("open"));
    await expect(updateGitHubProjectCardField(graph, statusProject, { ...statusChange, ...labels })).rejects.toThrow(
      "Refresh the project before confirming again",
    );
    expect(graph).toHaveBeenCalledOnce();
  },
);

test("clears a project field with the dedicated mutation and verifies that the field is empty", async () => {
  const change = { ...statusChange, targetOptionId: null, targetOptionName: null };
  const graph = vi
    .fn()
    .mockResolvedValueOnce(statusSnapshot("open"))
    .mockRejectedValueOnce(new Error("Connection reset"))
    .mockResolvedValueOnce(statusSnapshot(null));
  await expect(updateGitHubProjectCardField(graph, statusProject, change)).resolves.toEqual({
    state: "confirmed",
    optionId: null,
  });
  expect(graph.mock.calls[1][0]).toContain("clearProjectV2ItemFieldValue");
  expect(graph.mock.calls[1][1]).toEqual({
    input: { projectId: "project-2", itemId: "card-1", fieldId: "status" },
  });
  expect(graph.mock.calls.map(([query]) => query.startsWith("mutation"))).toEqual([false, true, false]);
});

test("does not clear a project field that changed after confirmation was prepared", async () => {
  const graph = vi.fn().mockResolvedValue(statusSnapshot("done"));
  await expect(
    updateGitHubProjectCardField(graph, statusProject, {
      ...statusChange,
      targetOptionId: null,
      targetOptionName: null,
    }),
  ).resolves.toEqual({ state: "conflict", optionId: "done" });
  expect(graph).toHaveBeenCalledOnce();
});

test("reports revoked project write access observed while reading back a completed change", async () => {
  const graph = vi
    .fn()
    .mockResolvedValueOnce(statusSnapshot("open"))
    .mockResolvedValueOnce({ data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: "card-1" } } } })
    .mockResolvedValueOnce(statusSnapshot("done", statusProject.projectId, false));
  await expect(updateGitHubProjectCardField(graph, statusProject, statusChange)).resolves.toEqual({
    state: "confirmed",
    optionId: "done",
    viewerCanUpdate: false,
  });
  expect(graph.mock.calls.map(([query]) => query.startsWith("mutation"))).toEqual([false, true, false]);
});

test("propagates revoked credentials from a project card write without retrying it", async () => {
  const denied = new GitHubHttpError(new Response(null, { status: 401 }), "Bad credentials");
  const graph = vi.fn().mockResolvedValueOnce(statusSnapshot("open")).mockRejectedValueOnce(denied);
  await expect(updateGitHubProjectCardField(graph, statusProject, statusChange)).rejects.toBe(denied);
  expect(graph.mock.calls.map(([query]) => query.startsWith("mutation"))).toEqual([false, true]);
});

test("reports an HTTP refusal with the verified current card value", async () => {
  const refusal = new GitHubHttpError(new Response(null, { status: 403 }), "Forbidden");
  const graph = vi
    .fn()
    .mockResolvedValueOnce(statusSnapshot("open"))
    .mockRejectedValueOnce(refusal)
    .mockResolvedValueOnce(statusSnapshot("open"));
  await expect(updateGitHubProjectCardField(graph, statusProject, statusChange)).resolves.toEqual({
    state: "rejected",
    optionId: "open",
    rejectionMessage: refusal.message,
  });
  expect(graph.mock.calls.map(([query]) => query.startsWith("mutation"))).toEqual([false, true, false]);
});

test.each([true, false])(
  "preserves an HTTP refusal when the target appears or readback fails (readable=%s)",
  async (readable) => {
    const refusal = new GitHubHttpError(new Response(null, { status: 422 }), "Invalid option");
    const graph = vi.fn().mockResolvedValueOnce(statusSnapshot("open")).mockRejectedValueOnce(refusal);
    if (readable) graph.mockResolvedValueOnce(statusSnapshot("done"));
    else graph.mockRejectedValueOnce(new Error("Could not read the card"));
    await expect(updateGitHubProjectCardField(graph, statusProject, statusChange)).resolves.toEqual(
      readable
        ? { state: "conflict", optionId: "done" }
        : { state: "rejected", optionId: "open", rejectionMessage: refusal.message },
    );
    expect(graph.mock.calls.map(([query]) => query.startsWith("mutation"))).toEqual([false, true, false]);
  },
);

test("uses field values on later pages before and after a project status change", async () => {
  const page = statusSnapshot(null);
  page.data.item.fieldValues.pageInfo = { hasNextPage: true, endCursor: "more-values" };
  const graph = vi
    .fn()
    .mockResolvedValueOnce(page)
    .mockResolvedValueOnce(statusSnapshot("open"))
    .mockResolvedValueOnce({ data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: statusChange.itemId } } } })
    .mockResolvedValueOnce(page)
    .mockResolvedValueOnce(statusSnapshot("done"));

  await expect(updateGitHubProjectCardField(graph, statusProject, statusChange)).resolves.toEqual({
    state: "confirmed",
    optionId: "done",
  });
  expect(
    graph.mock.calls.map(([query, variables]) => (query.startsWith("mutation") ? "mutation" : variables.cursor)),
  ).toEqual([null, "more-values", "mutation", null, "more-values"]);
});

test.each(["cycle", "different card version", "conflicting values", "changed field", "duplicate option"] as const)(
  "refuses to write after an inconsistent card field page (%s)",
  async (scenario) => {
    const first = statusSnapshot("open");
    first.data.item.fieldValues.pageInfo = { hasNextPage: true, endCursor: "more-values" };
    const next = statusSnapshot(scenario === "conflicting values" ? "done" : "open");
    if (scenario === "cycle") next.data.item.fieldValues.pageInfo = first.data.item.fieldValues.pageInfo;
    if (scenario === "different card version") next.data.item.updatedAt = "2026-03-02T09:01:00Z";
    if (scenario === "changed field") next.data.field.options[1].name = "Renamed";
    if (scenario === "duplicate option") next.data.field.options.push({ ...next.data.field.options[0] });
    const graph = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(next);
    await expect(updateGitHubProjectCardField(graph, statusProject, statusChange)).rejects.toThrow();
    expect(graph).toHaveBeenCalledTimes(2);
    expect(graph.mock.calls.every(([query]) => query.startsWith("query ProjectCardField"))).toBe(true);
  },
);

test("hydrates paged board fields only for verified cards within the request budget", async () => {
  const saved = statusProject;
  const version = "2026-03-02T09:00:00Z";
  const item = (id: string) => ({
    id,
    type: "DRAFT_ISSUE",
    updatedAt: version,
    content: { title: id },
    fieldValues: {
      nodes: [{ field: { id: "priority" }, optionId: "high" }],
      pageInfo: { hasNextPage: true, endCursor: "more-values" },
    },
  });
  const resultPage = (cardId: string, version: string) => ({
    data: {
      viewer,
      node: {
        id: cardId,
        type: "DRAFT_ISSUE",
        isArchived: false,
        updatedAt: version,
        project: { id: saved.projectId, url: saved.url },
        content: { __typename: "DraftIssue" },
        fieldValues: {
          nodes: [{ field: { id: "status" }, optionId: "open" }],
          pageInfo: withoutNextPage,
        },
      },
    },
  });
  const graph = vi
    .fn()
    .mockResolvedValueOnce({
      data: {
        viewer,
        node: {
          id: saved.projectId,
          title: saved.title,
          url: saved.url,
          fields: { nodes: [], pageInfo: withoutNextPage },
          items: {
            nodes: ["complete", "changed", "hidden", "outside-budget"].map(item),
            pageInfo: withoutNextPage,
          },
        },
      },
    })
    .mockResolvedValueOnce(resultPage("complete", version))
    .mockResolvedValueOnce(resultPage("changed", "2026-03-02T09:01:00Z"))
    .mockResolvedValueOnce({ data: { viewer, node: null } });

  const result = await readGitHubProject(graph, saved);
  expect(result.partial).toBe(true);
  expect(result.hiddenItemIds).toEqual(["hidden"]);
  expect(result.items.map(({ id, fields, fieldsPartial }) => ({ id, fields, fieldsPartial }))).toEqual([
    { id: "complete", fields: { status: "open", priority: "high" }, fieldsPartial: false },
    { id: "changed", fields: { priority: "high" }, fieldsPartial: true },
    { id: "outside-budget", fields: { priority: "high" }, fieldsPartial: true },
  ]);
  expect(graph.mock.calls.slice(1).map(([, variables]) => variables)).toEqual([
    { id: "complete", cursor: "more-values" },
    { id: "changed", cursor: "more-values" },
    { id: "hidden", cursor: "more-values" },
  ]);
});

test.each([
  { source: "metadata", failure: "service unavailable" },
  { source: "card", failure: "timeout" },
  { source: "card", failure: "rate limited" },
  { source: "card", failure: "denied" },
  { source: "card", failure: "aborted" },
])("handles $failure when reading additional $source pages", async ({ source, failure }) => {
  const availableField = { id: "status", name: "Status", options: [{ id: "open", name: "Open" }] };
  const paged = { hasNextPage: true, endCursor: "continue" };
  const status =
    failure === "service unavailable" ? 503 : failure === "rate limited" ? 429 : failure === "denied" ? 403 : null;
  const error =
    status === null
      ? new DOMException(failure, failure === "timeout" ? "TimeoutError" : "AbortError")
      : new GitHubHttpError(new Response(null, { status }), failure);
  const graph = vi
    .fn()
    .mockResolvedValueOnce({
      data: {
        viewer,
        node: {
          id: statusProject.projectId,
          title: statusProject.title,
          url: statusProject.url,
          fields: {
            nodes: [availableField],
            pageInfo: source === "metadata" ? paged : withoutNextPage,
          },
          items: {
            nodes: ["one", "two"].map((id) => ({
              id,
              type: "DRAFT_ISSUE",
              updatedAt: "2026-03-02T09:00:00Z",
              content: { title: id },
              fieldValues: { nodes: [{ field: { id: "status" }, optionId: "open" }], pageInfo: paged },
            })),
            pageInfo: withoutNextPage,
          },
        },
      },
    })
    .mockRejectedValueOnce(error);

  const read = readGitHubProject(graph, statusProject);
  if (failure === "denied" || failure === "aborted") {
    await expect(read).rejects.toBe(error);
  } else {
    await expect(read).resolves.toMatchObject({
      partial: true,
      fields: [availableField],
      items: [
        { id: "one", fields: { status: "open" }, fieldsPartial: true },
        { id: "two", fields: { status: "open" }, fieldsPartial: true },
      ],
    });
  }
  expect(graph).toHaveBeenCalledTimes(2);
});

test("keeps only verified project memberships for the exact GitHub issue", async () => {
  const issueUrl = "https://ghe.example/acme/repo/issues/42";
  const project = { id: "p1", title: "Work", url: "https://ghe.example/orgs/acme/projects/2" };
  const membership = {
    id: "issue-node",
    url: issueUrl,
    projectItems: {
      nodes: [
        { project },
        { project },
        { project: { ...project, url: project.url.replace("ghe.example", "other.example") } },
      ],
      pageInfo: { hasNextPage: true, endCursor: null },
    },
  };
  const graph = vi
    .fn()
    .mockResolvedValueOnce({ data: { node: membership } })
    .mockResolvedValueOnce({ data: { node: { ...membership, url: issueUrl.replace("/42", "/43") } } })
    .mockRejectedValueOnce(new Error("Projects unavailable"));
  await expect(readGitHubIssueProjects(graph, "issue-node", issueUrl)).resolves.toEqual({
    state: "partial",
    entries: [{ title: "Work", url: project.url }],
  });
  await expect(readGitHubIssueProjects(graph, "issue-node", issueUrl)).resolves.toEqual({
    state: "unavailable",
    entries: [],
  });
  await expect(readGitHubIssueProjects(graph, "issue-node", issueUrl)).resolves.toEqual({
    state: "unavailable",
    entries: [],
  });
  expect(graph.mock.calls[0][1]).toEqual({ id: "issue-node", cursor: null });
});

test.each([readGitHubIssueProjects, readGitHubIssueProjectActivity])(
  "propagates a revoked GitHub token from %p",
  async (read) => {
    const denied = new GitHubHttpError(new Response(null, { status: 401 }), "Bad credentials");
    const graph = vi.fn().mockRejectedValue(denied);
    await expect(read(graph, "issue-node", `${host}/acme/widgets/issues/42`)).rejects.toBe(denied);
  },
);

test.each(["complete", "cycle", "unavailable", "different issue", "denied"] as const)(
  "checks each page of GitHub issue project memberships (%s)",
  async (scenario) => {
    const issueUrl = "https://ghe.example/acme/repo/issues/42";
    const project = { id: "p1", title: "Work", url: "https://ghe.example/orgs/acme/projects/2" };
    const nextProject = { id: "p2", title: "Release", url: "https://ghe.example/orgs/acme/projects/3" };
    const response = (nodes: Array<{ project: typeof project }>, endCursor: string | null, url = issueUrl) => ({
      data: {
        node: {
          id: "issue-node",
          url,
          projectItems: { nodes, pageInfo: { hasNextPage: endCursor !== null, endCursor } },
        },
      },
    });
    const graph = vi.fn().mockResolvedValueOnce(response([{ project }], "more-projects"));
    if (scenario === "unavailable") graph.mockRejectedValueOnce(new Error("Page unavailable"));
    else if (scenario === "denied")
      graph.mockRejectedValueOnce(new GitHubHttpError(new Response(null, { status: 403 }), "Forbidden"));
    else {
      graph.mockResolvedValueOnce(
        response(
          [{ project }, { project: nextProject }],
          scenario === "cycle" ? "more-projects" : null,
          scenario === "different issue" ? issueUrl.replace("/42", "/43") : issueUrl,
        ),
      );
    }
    const result = await readGitHubIssueProjects(graph, "issue-node", issueUrl);
    const inaccessible = scenario === "different issue" || scenario === "denied";
    expect(result.state).toBe(inaccessible ? "unavailable" : scenario === "complete" ? "complete" : "partial");
    expect(result.entries.map(({ title }) => title)).toEqual(
      inaccessible ? [] : scenario === "unavailable" ? ["Work"] : ["Work", "Release"],
    );
    expect(graph.mock.calls.map(([, variables]) => variables)).toEqual([
      { id: "issue-node", cursor: null },
      { id: "issue-node", cursor: "more-projects" },
    ]);
  },
);

test("fetches one requested project page and exposes only its continuation", async () => {
  const issueUrl = "https://ghe.example/acme/repo/issues/42";
  const request = { cursor: "page-3", number: 3 };
  const graph = vi.fn().mockResolvedValue({
    data: {
      node: {
        id: "issue-node",
        url: issueUrl,
        projectItems: {
          nodes: [{ project: { id: "p1", title: "Work", url: "https://ghe.example/orgs/acme/projects/2" } }],
          pageInfo: { hasNextPage: true, endCursor: "page-4" },
        },
      },
    },
  });
  await expect(readGitHubIssueProjects(graph, "issue-node", issueUrl, request)).resolves.toMatchObject({
    nextPage: { cursor: "page-4", number: 4 },
    entries: [{ title: "Work" }],
    state: "partial",
  });
  expect(graph).toHaveBeenCalledOnce();
  expect(graph.mock.calls[0][1]).toEqual({ id: "issue-node", cursor: "page-3" });
});

test("reads recent Project v2 membership and status events only for the verified issue", async () => {
  const issueUrl = `${host}/acme/repo/issues/42`;
  const createdAt = "2026-03-02T09:00:00Z";
  const project = { id: "p1", title: "Work", url: projectUrl };
  const joined = { __typename: "AddedToProjectV2Event", id: "event1", actor: { login: "alice" }, createdAt, project };
  const moved = {
    ...joined,
    id: "event2",
    __typename: "ProjectV2ItemStatusChangedEvent",
    previousStatus: "",
    status: "Done",
  };
  const removed = { ...joined, id: "event3", __typename: "RemovedFromProjectV2Event", actor: null };
  const node = {
    id: "issue-node",
    url: issueUrl,
    timelineItems: {
      nodes: [
        joined,
        joined,
        moved,
        removed,
        { ...joined, id: "other", project: { ...project, url: "https://other.example/orgs/acme/projects/2" } },
      ],
      pageInfo: { hasPreviousPage: true, startCursor: "earlier-project-events" },
    },
  };
  const graph = vi
    .fn()
    .mockResolvedValueOnce({ data: { node } })
    .mockResolvedValueOnce({ data: { node: { ...node, url: issueUrl.replace("/42", "/43") } } })
    .mockResolvedValueOnce({ errors: [{ message: "Unsupported event type" }] })
    .mockResolvedValueOnce({ data: { node } })
    .mockRejectedValueOnce(new GitHubHttpError(new Response(null, { status: 503 }), "Service unavailable"));

  await expect(readGitHubIssueProjectActivity(graph, node.id, issueUrl)).resolves.toEqual({
    state: "partial",
    nextPage: { number: 2, cursor: "earlier-project-events" },
    incomplete: true,
    events: [
      { id: "event1", kind: joined.__typename, actor: "alice", createdAt, project: { title: "Work", url: projectUrl } },
      {
        id: "event2",
        kind: moved.__typename,
        actor: "alice",
        createdAt,
        project: { title: "Work", url: projectUrl },
        transition: "No status → Done",
      },
      { id: "event3", kind: removed.__typename, actor: "", createdAt, project: { title: "Work", url: projectUrl } },
    ],
  });
  expect(graph).toHaveBeenNthCalledWith(1, expect.stringContaining("timelineItems(last: $count"), {
    id: node.id,
    count: 30,
    before: null,
  });
  await expect(readGitHubIssueProjectActivity(graph, node.id, issueUrl)).resolves.toEqual({
    state: "unavailable",
    events: [],
  });
  await expect(readGitHubIssueProjectActivity(graph, node.id, issueUrl)).resolves.toEqual({
    state: "unavailable",
    events: [],
  });
  const request = { number: 2, cursor: "earlier-project-events" };
  const page = await readGitHubIssueProjectActivity(graph, node.id, issueUrl, request);
  expect(page.state).toBe("partial");
  expect(page.nextPage).toBeUndefined();

  expect(graph).toHaveBeenLastCalledWith(expect.stringContaining("before: $before"), {
    id: node.id,
    count: 30,
    before: request.cursor,
  });
  await expect(readGitHubIssueProjectActivity(graph, node.id, issueUrl, request)).resolves.toEqual({
    state: "partial",
    events: [],
    nextPage: request,
  });
});
