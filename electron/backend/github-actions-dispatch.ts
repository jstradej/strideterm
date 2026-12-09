import { createRequire } from "node:module";
import { z } from "zod";
import type { GitHubActionsDispatchRequest, GitHubActionsDispatchPreview } from "../shared/github-actions-catalog.js";

const yaml = createRequire(import.meta.url)("js-yaml") as {
  CORE_SCHEMA: unknown;
  load(source: string, options: { schema: unknown; maxDepth: number }): unknown;
};
const commitSchema = z.object({ sha: z.string().regex(/^[a-f0-9]{40}$/i) });
const inputSchema = z.object({
  type: z.enum(["boolean", "choice", "number", "environment", "string"]).default("string"),
  required: z.boolean().default(false),
  default: z.union([z.string(), z.boolean(), z.number()]).optional(),
  options: z.array(z.string()).optional(),
});
const fileSchema = z.object({
  path: z.string(),
  encoding: z.literal("base64"),
  size: z
    .number()
    .int()
    .min(0)
    .max(128 * 1024),
  content: z.string().max(180 * 1024),
});
const workflowSchema = z.object({
  id: z.number().int().positive(),
  name: z.string(),
  path: z.string().regex(/^\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml$/),
  state: z.literal("active"),
  url: z.string(),
});

function dispatchInputs(source: unknown, path: string) {
  const file = fileSchema.parse(source);
  if (file.path !== path) throw new Error("GitHub did not confirm the workflow file.");
  const bytes = Buffer.from(file.content, "base64");
  if (bytes.length !== file.size) throw new Error("GitHub did not return the full workflow file.");
  let data: unknown;
  try {
    data = yaml.load(bytes.toString("utf8"), {
      schema: yaml.CORE_SCHEMA,
      maxDepth: 100,
    });
  } catch {
    throw new Error("The workflow YAML could not be verified.");
  }
  const triggers = z.object({ on: z.unknown() }).parse(data).on;
  if (triggers === "workflow_dispatch" || (Array.isArray(triggers) && triggers.includes("workflow_dispatch")))
    return {};
  if (!triggers || typeof triggers !== "object" || !Object.hasOwn(triggers, "workflow_dispatch")) {
    throw new Error("GitHub Actions workflow_dispatch is not configured at this revision.");
  }
  const dispatch = (triggers as { workflow_dispatch: unknown }).workflow_dispatch;
  if (dispatch === null) return {};
  const inputs = z.object({ inputs: z.record(z.string(), z.unknown()).default({}) }).parse(dispatch).inputs;
  if (Object.keys(inputs).length > 25) throw new Error("The workflow declares too many dispatch inputs.");
  return z.record(z.string(), inputSchema).parse(inputs);
}

export async function prepareGitHubActionsDispatch(
  request: GitHubActionsDispatchRequest,
  apiBase: string,
  hostUrl: string,
  read: (path: string) => Promise<unknown>,
  readRef: (path: string) => Promise<boolean>,
) {
  const root = `/repos/${request.repository.split("/").map(encodeURIComponent).join("/")}`;
  const workflowPath = `${root}/actions/workflows/${request.workflowId}`;
  const ref = request.ref.split("/").map(encodeURIComponent).join("/");
  const [rawRepo, rawAccount, rawWorkflow, branch, tag] = await Promise.all([
    read(root),
    read("/user"),
    read(workflowPath),
    readRef(`${root}/git/ref/heads/${ref}`),
    readRef(`${root}/git/ref/tags/${ref}`),
  ]);
  const repositorySchema = z.object({
    id: z.number().int().positive(),
    full_name: z.string(),
    default_branch: z.string().min(1),
    permissions: z.object({ push: z.boolean() }),
  });
  const repo = repositorySchema.parse(rawRepo);
  if (!repo.permissions.push || repo.full_name.toLowerCase() !== request.repository.toLowerCase()) {
    throw new Error("The GitHub account needs write access to this repository.");
  }
  const accountSchema = z.object({ id: z.number().int().positive(), login: z.string().min(1) });
  const account = accountSchema.parse(rawAccount);
  const workflow = workflowSchema.parse(rawWorkflow);
  if (workflow.id !== request.workflowId || workflow.url.toLowerCase() !== `${apiBase}${workflowPath}`.toLowerCase()) {
    throw new Error("GitHub did not confirm the workflow in this repository.");
  }
  if (branch === tag)
    throw new Error(branch ? "A branch and tag share this name." : "GitHub did not find this branch or tag.");
  const resolveCommit = async (gitRef: string) =>
    commitSchema.parse(await read(`${root}/commits/${encodeURIComponent(gitRef)}`)).sha;
  const fullRef = `refs/${branch ? "heads" : "tags"}/${request.ref}`;
  const headSha = await resolveCommit(fullRef);
  const defaultRef = `refs/heads/${repo.default_branch}`;
  const defaultSha = fullRef === defaultRef ? headSha : await resolveCommit(defaultRef);
  const contentsPath = workflow.path.split("/").map(encodeURIComponent).join("/");
  const content = (sha: string) => read(`${root}/contents/${contentsPath}?ref=${sha}`);
  const schema = dispatchInputs(await content(headSha), workflow.path);
  if (defaultSha !== headSha) dispatchInputs(await content(defaultSha), workflow.path);

  const entries = Object.entries(request.inputs);
  if (entries.some(([key]) => !Object.hasOwn(schema, key))) throw new Error("An input is not defined by the workflow.");
  for (const [key, spec] of Object.entries(schema)) {
    const value = Object.hasOwn(request.inputs, key) ? request.inputs[key] : spec.default;
    if (value === undefined) {
      if (spec.required) throw new Error(`Required workflow input is missing: ${key}`);
      continue;
    }
    const valid =
      spec.type === "choice"
        ? typeof value === "string" && spec.options?.includes(value)
        : spec.type === "environment"
          ? typeof value === "string" && value.length > 0
          : typeof value === spec.type;
    if (!valid) throw new Error(`Invalid value for workflow input: ${key}`);
    if (spec.type === "environment") {
      const environment = z
        .object({ name: z.string() })
        .parse(await read(`${root}/environments/${encodeURIComponent(String(value))}`));
      if (environment.name !== value) throw new Error(`GitHub did not confirm the environment for input: ${key}`);
    }
  }
  const target: GitHubActionsDispatchPreview = {
    action: "dispatch",
    account: account.login,
    host: new URL(apiBase).host,
    repository: repo.full_name,
    workflow: workflow.name,
    workflowId: workflow.id,
    ref: fullRef,
    headSha,
    inputNames: entries.map(([key]) => key).sort(),
    actionsUrl: new URL(`/${repo.full_name}/actions`, hostUrl).href,
  };
  return {
    apiBase,
    repositoryId: repo.id,
    accountId: account.id,
    workflowRevision: { path: workflow.path, defaultRef, defaultSha },
    target,
    path: `${workflowPath}/dispatches`,
    body: { ref: request.ref, inputs: Object.fromEntries(entries.sort(([a], [b]) => a.localeCompare(b))) },
    async assertRef() {
      const currentHead = resolveCommit(fullRef);
      const [current, currentDefault, selectedRef, alternate, rawRepository, rawCurrentWorkflow, rawCurrentAccount] =
        await Promise.all([
          currentHead,
          fullRef === defaultRef ? currentHead : resolveCommit(defaultRef),
          readRef(`${root}/git/ref/${branch ? "heads" : "tags"}/${ref}`),
          readRef(`${root}/git/ref/${branch ? "tags" : "heads"}/${ref}`),
          read(root),
          read(workflowPath),
          read("/user"),
        ]);
      const repository = repositorySchema.parse(rawRepository);
      const currentWorkflow = workflowSchema.parse(rawCurrentWorkflow);
      const currentAccount = accountSchema.parse(rawCurrentAccount);
      if (
        currentAccount.id !== account.id ||
        currentAccount.login.toLowerCase() !== account.login.toLowerCase() ||
        current !== headSha ||
        currentDefault !== defaultSha ||
        !selectedRef ||
        alternate ||
        repository.id !== repo.id ||
        repository.full_name.toLowerCase() !== repo.full_name.toLowerCase() ||
        repository.default_branch !== repo.default_branch ||
        !repository.permissions.push ||
        currentWorkflow.id !== workflow.id ||
        currentWorkflow.path !== workflow.path ||
        currentWorkflow.url.toLowerCase() !== workflow.url.toLowerCase()
      ) {
        throw new Error("The confirmed GitHub account, workflow or ref changed.");
      }
    },
  };
}
