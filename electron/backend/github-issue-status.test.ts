import { expect, test, vi } from "vitest";
import {
  mergeGitHubIssueStatuses,
  mutateGitHubIssueStatus,
  parseGitHubPlanningStatuses,
  readGitHubIssueStatusAccess,
  readGitHubRepositoryStatuses,
} from "./github-issue-status.js";

const nodes = [
  { id: "S1", name: "Backlog", category: { key: "backlog", name: "Backlog", state: "OPEN", stateReason: null } },
  { id: "S2", name: "Done", category: { key: "completed", name: "Done", state: "CLOSED", stateReason: "COMPLETED" } },
  {
    id: "S3",
    name: "Duplicate",
    category: { key: "duplicate", name: "Dup", state: "CLOSED", stateReason: "DUPLICATE" },
  },
];

test("parses statuses, derives closes and the reason, and skips malformed nodes", () => {
  expect(parseGitHubPlanningStatuses([...nodes, { name: "No id" }, null, "x"])).toEqual([
    { id: "S1", name: "Backlog", category: "backlog", closes: false },
    { id: "S2", name: "Done", category: "completed", closes: true, stateReason: "completed" },
    { id: "S3", name: "Duplicate", category: "duplicate", closes: true, stateReason: "duplicate" },
  ]);
  expect(parseGitHubPlanningStatuses(undefined)).toEqual([]);
});

test("a repository without the field, or a GraphQL error, has no statuses", async () => {
  const errors = vi.fn().mockResolvedValue({ errors: [{ message: "Field 'planningStatuses' doesn't exist" }] });
  await expect(readGitHubRepositoryStatuses(errors, "acme", "web")).resolves.toEqual([]);
  const missing = vi.fn().mockResolvedValue({ data: { repository: null } });
  await expect(readGitHubRepositoryStatuses(missing, "acme", "web")).resolves.toEqual([]);
  const ok = vi.fn().mockResolvedValue({ data: { repository: { planningStatuses: { nodes } } } });
  await expect(readGitHubRepositoryStatuses(ok, "acme", "web")).resolves.toHaveLength(3);
  expect(ok.mock.calls[0]![1]).toEqual({ owner: "acme", name: "web" });
});

test("reads the status access of one issue and checks the node is the expected issue", async () => {
  const node = (extra = {}) => ({
    data: {
      node: {
        id: "I_1",
        url: "https://github.com/acme/web/issues/3",
        viewerCanSetStatus: true,
        repository: { planningStatuses: { nodes } },
        ...extra,
      },
    },
  });
  const url = "https://github.com/Acme/web/issues/3";
  await expect(readGitHubIssueStatusAccess(async () => node(), "I_1", url)).resolves.toMatchObject({
    viewerCanSetStatus: true,
    statusOptions: [{ id: "S1" }, { id: "S2" }, { id: "S3" }],
  });
  await expect(readGitHubIssueStatusAccess(async () => node({ id: "I_2" }), "I_1", url)).resolves.toBeUndefined();
  await expect(
    readGitHubIssueStatusAccess(async () => node({ viewerCanSetStatus: undefined }), "I_1", url),
  ).resolves.toBeUndefined();
  await expect(
    readGitHubIssueStatusAccess(async () => node({ repository: { planningStatuses: { nodes: [] } } }), "I_1", url),
  ).resolves.toBeUndefined();
  await expect(
    readGitHubIssueStatusAccess(async () => ({ errors: [{ message: "unknown field" }], data: {} }), "I_1", url),
  ).resolves.toBeUndefined();
});

test("the mutation sends the issue and status ids and reports a refusal", async () => {
  const read = vi.fn().mockResolvedValue({ data: { setIssueStatus: {} } });
  await expect(mutateGitHubIssueStatus(read, "I_1", "S2")).resolves.toBeUndefined();
  expect(read.mock.calls[0]![0]).toMatch(/^mutation SetIssueStatus/);
  expect(read.mock.calls[0]![1]).toEqual({ issueId: "I_1", statusId: "S2" });
  await expect(
    mutateGitHubIssueStatus(vi.fn().mockResolvedValue({ errors: [{ message: "Not allowed" }] }), "I_1", "S2"),
  ).resolves.toBe("Not allowed");
});

test("merges statuses by name, first seen wins", () => {
  const a = parseGitHubPlanningStatuses(nodes);
  const b = parseGitHubPlanningStatuses([{ id: "X", name: "done", category: { key: "completed", state: "CLOSED" } }]);
  expect(mergeGitHubIssueStatuses([a, b]).map((status) => status.id)).toEqual(["S1", "S2", "S3"]);
});
