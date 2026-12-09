import { expect, test, vi } from "vitest";
import { createGitHubApi } from "./github-api.js";

const headSha = "a".repeat(40);
const workflowPath = ".github/workflows/release.yml";
const source = `name: Check release
on:
  workflow_dispatch:
    inputs:
      target:
        required: true
        type: choice
        options: [test, production]
      verbose:
        type: boolean
        default: false
jobs: {}
`;
const request = {
  action: "dispatch" as const,
  connectionId: "gh",
  repository: "acme/widgets",
  workflowId: 16,
  ref: "main",
  inputs: { target: "test", verbose: true },
};

function fixture({ apiBase = "https://api.github.com", status = 200, workflow = source } = {}) {
  const root = `${apiBase}/repos/acme/widgets`;
  const workflowUrl = `${root}/actions/workflows/16`;
  const postUrl = `${workflowUrl}/dispatches`;
  let sha = headSha;
  let defaultSha = "c".repeat(40);
  let workflowState = "active";
  let accountId = 50;
  let branchExists = true;
  const fetchImpl = vi.fn<typeof fetch>(async (url, options) => {
    switch (String(url)) {
      case root:
        return Response.json({
          id: 21,
          full_name: "acme/widgets",
          default_branch: "default",
          permissions: { push: true },
        });
      case `${apiBase}/user`:
        return Response.json({ id: accountId, login: "operator" });
      case workflowUrl:
        return Response.json({
          id: 16,
          name: "Check release",
          path: workflowPath,
          state: workflowState,
          url: workflowUrl,
        });
      case `${root}/git/ref/heads/main`:
        return branchExists ? Response.json({ ref: "refs/heads/main" }) : new Response(null, { status: 404 });
      case `${root}/git/ref/tags/main`:
        return new Response(null, { status: 404 });
      case `${root}/commits/refs%2Fheads%2Fmain`:
        return Response.json({ sha });
      case `${root}/commits/refs%2Fheads%2Fdefault`:
        return Response.json({ sha: defaultSha });
      case `${root}/contents/${workflowPath}?ref=${headSha}`:
      case `${root}/contents/${workflowPath}?ref=${defaultSha}`:
        return Response.json({
          path: workflowPath,
          encoding: "base64",
          size: Buffer.byteLength(workflow),
          content: Buffer.from(workflow).toString("base64"),
        });
      case postUrl:
        expect(options?.method).toBe("POST");
        return status === 200
          ? Response.json({ workflow_run_id: 501, html_url: "https://wrong.example" })
          : new Response(null, { status });
      default:
        return new Response(null, { status: 404 });
    }
  });
  const api = createGitHubApi(fetchImpl);
  return {
    api,
    fetchImpl,
    postUrl,
    connection: { id: "gh", apiBaseUrl: apiBase },
    removeBranch: () => {
      branchExists = false;
    },
    replaceAccount: () => {
      accountId = 51;
    },
    moveDefaultRef: () => {
      defaultSha = "d".repeat(40);
    },
    disableWorkflow: () => {
      workflowState = "disabled_manually";
    },
    moveRef: () => {
      sha = "b".repeat(40);
    },
  };
}

test.each([
  ["https://api.github.com", 200, { kind: "accepted", runId: 501 }],
  ["https://ghes.example/api/v3", 204, { kind: "accepted" }],
  ["https://api.github.com", 403, { kind: "rejected" }],
] as const)("dispatches once on %s and interprets HTTP %s", async (apiBase, status, expected) => {
  const { api, fetchImpl, connection, postUrl } = fixture({ apiBase, status });
  const plan = await api.prepareActionsCommand(connection, "test-token", request);
  expect(plan.target).toMatchObject({
    headSha,
    ref: "refs/heads/main",
    workflowId: 16,
    account: "operator",
    inputNames: ["target", "verbose"],
  });
  expect(fetchImpl.mock.calls.some(([, options]) => options?.method === "POST")).toBe(false);
  await expect(plan.submit()).resolves.toEqual(expected);
  const writes = fetchImpl.mock.calls.filter(([, options]) => options?.method === "POST");
  expect(writes).toHaveLength(1);
  expect(writes[0][0]).toBe(postUrl);
  expect(JSON.parse(String(writes[0][1]?.body))).toEqual({
    ref: "main",
    inputs: request.inputs,
    ...(apiBase === "https://api.github.com" && { return_run_details: true }),
  });
});

test("rejects unconfigured workflow files, wrong input types and unknown input names", async () => {
  const unconfigured = fixture({ workflow: "on: push\njobs: {}\n" });
  await expect(unconfigured.api.prepareActionsCommand(unconfigured.connection, "token", request)).rejects.toThrow(
    /not configured/,
  );
  const { api, connection, fetchImpl } = fixture();
  for (const [inputs, error] of [
    [{ verbose: false }, /Required workflow input/],
    [{ target: "unknown" }, /Invalid value/],
    [{ target: "test", verbose: "true" }, /Invalid value/],
    [{ target: "test", unknown: 1 }, /not defined/],
  ] as const) {
    await expect(api.prepareActionsCommand(connection, "token", { ...request, inputs })).rejects.toThrow(error);
  }
  expect(fetchImpl.mock.calls.some(([, options]) => options?.method === "POST")).toBe(false);
});

test("refuses to dispatch after the ref moves between validation and submission", async () => {
  const { api, connection, fetchImpl, moveRef } = fixture();
  const plan = await api.prepareActionsCommand(connection, "token", request);
  moveRef();
  await expect(plan.submit()).resolves.toEqual({ kind: "stale" });
  expect(fetchImpl.mock.calls.some(([, options]) => options?.method === "POST")).toBe(false);
});

test.each(["moveDefaultRef", "disableWorkflow", "replaceAccount", "removeBranch"] as const)(
  "refuses dispatch after %s",
  async (change) => {
    const mock = fixture();
    const plan = await mock.api.prepareActionsCommand(mock.connection, "token", request);
    mock[change]();
    await expect(plan.submit()).resolves.toEqual({ kind: "stale" });
    expect(mock.fetchImpl.mock.calls.some(([, options]) => options?.method === "POST")).toBe(false);
  },
);
