import type {
  AzurePipelineSummary,
  AzureBuildRef,
  AzurePipelineRun,
  AzurePipelineRunSeed,
  AzurePipelineParameterDef,
  AzurePipelineRefs,
  AzurePipelineCommit,
  AzureRunDetail,
} from "../shared/types/azure-pipelines.js";
import type { PipelineRunFacts } from "./pipeline-agent-files.js";
import type { AzureProject } from "./azure-devops-manager-support.js";
import type { AzureDevOpsManager } from "./azure-devops-manager.js";

// --- Pipelines tab (Build definitions + Pipelines run API) ---

/** List pipelines (build definitions) with their latest run, honoring projectFilters. */
export async function listPipelines(
  this: AzureDevOpsManager,
  { connectionId }: { connectionId: string },
): Promise<AzurePipelineSummary[]> {
  const { connection, token } = this.resolveAzureConnectionAndToken(connectionId);
  this.setAuditContext({ connectionId, userInitiated: true });

  const toBuildRef = (raw: unknown): AzureBuildRef | undefined => {
    const b = raw as {
      id?: number | string;
      buildNumber?: string;
      status?: string;
      result?: string;
      sourceBranch?: string;
      queueTime?: string;
      startTime?: string;
      finishTime?: string;
      requestedFor?: { displayName?: string };
      reason?: string;
      sourceVersion?: string;
      _links?: { web?: { href?: string } };
    } | null;
    if (!b || b.id == null) return undefined;
    return {
      id: Number(b.id),
      buildNumber: b.buildNumber || String(b.id),
      status: b.status || "",
      result: b.result || undefined,
      sourceBranch: b.sourceBranch || "",
      queueTime: b.queueTime,
      startTime: b.startTime,
      finishTime: b.finishTime,
      requestedFor: b.requestedFor?.displayName || undefined,
      reason: b.reason || undefined,
      sourceVersion: b.sourceVersion || undefined,
      webUrl: b._links?.web?.href || "",
    };
  };

  const projects = (await this.azureApi.listProjects(connection, token)) as AzureProject[];
  const filteredProjects = connection.projectFilters?.length
    ? projects.filter(
        (project) =>
          connection.projectFilters!.includes(project.name) || connection.projectFilters!.includes(project.id),
      )
    : projects;

  const pipelines: AzurePipelineSummary[] = [];
  for (const project of filteredProjects) {
    const definitions = (await this.azureApi.listBuildDefinitionsWithLatest(connection, token, project.name)) as Array<{
      id?: number | string;
      name?: string;
      path?: string;
      queueStatus?: string;
      url?: string;
      _links?: { web?: { href?: string } };
      project?: { id?: string; name?: string };
      latestBuild?: unknown;
    }>;
    for (const def of definitions) {
      if (def.id == null) continue;
      pipelines.push({
        connectionId,
        project: { id: def.project?.id || project.id, name: def.project?.name || project.name },
        id: Number(def.id),
        name: def.name || `#${def.id}`,
        folder: def.path || "",
        queueStatus: def.queueStatus || "enabled",
        webUrl: def._links?.web?.href || def.url || "",
        lastRun: toBuildRef(def.latestBuild),
      });
    }
  }
  return pipelines;
}

/**
 * Recent runs for a single pipeline (for the expand view). Sourced from the
 * Build API so each run carries who/branch/commit/timing — `state` is filled
 * from the build `status` to keep the status-icon logic unchanged.
 */
export async function listPipelineRuns(
  this: AzureDevOpsManager,
  {
    connectionId,
    projectName,
    pipelineId,
  }: {
    connectionId: string;
    projectName: string;
    pipelineId: number | string;
  },
): Promise<AzurePipelineRun[]> {
  const { connection, token } = this.resolveAzureConnectionAndToken(connectionId);
  this.setAuditContext({ connectionId, userInitiated: true });
  const builds = (await this.azureApi.listBuildsByDefinition(connection, token, projectName, pipelineId)) as Array<{
    id?: number | string;
    buildNumber?: string;
    status?: string;
    result?: string;
    queueTime?: string;
    startTime?: string;
    finishTime?: string;
    sourceBranch?: string;
    sourceVersion?: string;
    requestedFor?: { displayName?: string };
    _links?: { web?: { href?: string } };
  }>;
  return builds
    .filter((b) => b.id != null)
    .map((b) => ({
      id: Number(b.id),
      name: b.buildNumber || `#${b.id}`,
      state: b.status || "",
      result: b.result || undefined,
      createdDate: b.startTime || b.queueTime,
      finishedDate: b.finishTime,
      requestedFor: b.requestedFor?.displayName || undefined,
      sourceBranch: b.sourceBranch || undefined,
      sourceVersion: b.sourceVersion || undefined,
      startTime: b.startTime,
      finishTime: b.finishTime,
      webUrl: b._links?.web?.href || "",
    }));
}

/**
 * On-demand detail for one run: its stages and surfaced errors, derived from a
 * single build-timeline fetch. Best-effort — returns empties if the timeline
 * is unavailable. buildId == run id.
 */
export async function getPipelineRunDetail(
  this: AzureDevOpsManager,
  {
    connectionId,
    projectName,
    buildId,
  }: {
    connectionId: string;
    projectName: string;
    buildId: number | string;
  },
): Promise<AzureRunDetail> {
  const { connection, token } = this.resolveAzureConnectionAndToken(connectionId);
  this.setAuditContext({ connectionId, userInitiated: true });
  let records: Array<{
    id?: string;
    parentId?: string | null;
    name?: string;
    type?: string;
    state?: string;
    result?: string;
    order?: number;
    issues?: Array<{ type?: string; message?: string }>;
  }> = [];
  try {
    const timeline = (await this.azureApi.fetchBuildTimeline(connection, token, projectName, buildId)) as {
      records?: typeof records;
    };
    records = timeline?.records || [];
  } catch {
    return { stages: [], errors: [] };
  }

  const byId = new Map(records.map((r) => [String(r.id), r]));
  // Walk the parent chain to a stage→job→task breadcrumb (skip structural noise).
  const breadcrumb = (rec: (typeof records)[number]): string => {
    const parts: string[] = [];
    let cur: (typeof records)[number] | undefined = rec;
    let guard = 0;
    while (cur && guard++ < 12) {
      if (cur.name && cur.type !== "Checkpoint" && cur.type !== "Phase") parts.unshift(cur.name);
      cur = cur.parentId ? byId.get(String(cur.parentId)) : undefined;
    }
    return parts.join(" • ");
  };

  const stages = records
    .filter((r) => r.type === "Stage")
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    .map((r) => ({ name: r.name || "Stage", state: r.state || "", result: r.result || undefined }));

  const errors: AzureRunDetail["errors"] = [];
  for (const rec of records) {
    for (const issue of rec.issues || []) {
      if (issue.type === "error" && issue.message) {
        errors.push({ message: issue.message, context: breadcrumb(rec) });
        if (errors.length >= 100) break;
      }
    }
    if (errors.length >= 100) break;
  }

  return { stages, errors };
}

/** Seed the re-run dialog from a specific past run's branch, parameters and variables. */
export async function getPipelineRunSeed(
  this: AzureDevOpsManager,
  {
    connectionId,
    projectName,
    pipelineId,
    runId,
  }: {
    connectionId: string;
    projectName: string;
    pipelineId: number | string;
    runId: number | string;
  },
): Promise<AzurePipelineRunSeed> {
  const { connection, token } = this.resolveAzureConnectionAndToken(connectionId);
  this.setAuditContext({ connectionId, userInitiated: true });
  const run = (await this.azureApi.getPipelineRun(connection, token, projectName, pipelineId, runId)) as {
    templateParameters?: Record<string, unknown>;
    variables?: Record<string, { value?: string; isSecret?: boolean }>;
    resources?: { repositories?: { self?: { refName?: string } } };
  };
  const parameters: Record<string, string> = {};
  for (const [key, value] of Object.entries(run.templateParameters || {})) {
    parameters[key] = value == null ? "" : String(value);
  }
  const variables = Object.entries(run.variables || {}).map(([name, v]) => ({
    name,
    // Secrets are not returned by Azure — blank them but flag so the UI can hint.
    value: v?.isSecret ? "" : String(v?.value ?? ""),
    isSecret: Boolean(v?.isSecret),
  }));
  return {
    branch: run.resources?.repositories?.self?.refName || "",
    parameters,
    variables,
  };
}

/**
 * Runtime parameter schema for a pipeline (name/type/default/allowed values),
 * used to render typed controls in the re-run dialog. Cached per
 * connection:project:pipeline:branch with a short TTL so opening the dialog
 * repeatedly doesn't re-hit Azure; a pipeline's YAML rarely changes mid-edit.
 * Best-effort: returns [] (rather than throwing) when the schema can't be read.
 */
export async function getPipelineRunParameterSchema(
  this: AzureDevOpsManager,
  {
    connectionId,
    projectName,
    pipelineId,
    branch,
  }: {
    connectionId: string;
    projectName: string;
    pipelineId: number | string;
    branch?: string;
  },
): Promise<AzurePipelineParameterDef[]> {
  const branchLabel = branch || "(default)";
  const cacheKey = `${connectionId}:${projectName}:${pipelineId}:${branch || ""}`;
  const cached = this.paramSchemaCache.get(cacheKey);
  if (cached && this.now() - cached.at < this.limits.PARAM_SCHEMA_TTL_MS) {
    this.log.info("pipeline params: cache hit", {
      pipelineId,
      branch: branchLabel,
      params: cached.defs.length,
      ageSec: Math.round((this.now() - cached.at) / 1000),
    });
    return cached.defs;
  }

  this.log.info("pipeline params: fetching schema from Azure", {
    connectionId,
    projectName,
    pipelineId,
    branch: branchLabel,
    reason: cached ? "expired" : "miss",
  });
  const { connection, token } = this.resolveAzureConnectionAndToken(connectionId);
  this.setAuditContext({ connectionId, userInitiated: true });

  let defs: AzurePipelineParameterDef[];
  try {
    const raw = (await this.azureApi.getPipelineRunParameters(connection, token, projectName, pipelineId, branch)) as {
      dataProviders?: Record<string, { templateParameters?: unknown[]; parameters?: unknown[] } | null>;
    };
    const providers = raw?.dataProviders || {};
    const provider = providers["ms.vss-build-web.pipeline-run-parameters-data-provider"];
    const list = provider?.templateParameters ?? provider?.parameters ?? [];

    // Raw payload so we can see exactly which keys Azure uses for type/values.
    this.log.debug("pipeline params: raw provider payload", {
      pipelineId,
      branch: branchLabel,
      raw: JSON.stringify(Array.isArray(list) ? list : provider).slice(0, 2000),
    });

    // Diagnostic: if the expected provider is missing, surface what *was* returned
    // so a wrong provider id / context is visible in the log instead of silent [].
    if (!provider) {
      this.log.warn("pipeline params: data provider missing in response", {
        pipelineId,
        branch: branchLabel,
        providerKeys: Object.keys(providers),
      });
    }

    defs = (Array.isArray(list) ? list : [])
      .map((entry): AzurePipelineParameterDef | null => {
        const p = (entry ?? {}) as Record<string, unknown>;
        const name = String(p.name ?? "");
        if (!name) return null;
        const rawValues = Array.isArray(p.values) ? p.values : Array.isArray(p.enum) ? p.enum : undefined;
        const values = rawValues?.map((v) => String(v)).filter((v) => v.length > 0);
        const def = p.default ?? p.defaultValue;
        const defaultStr = def == null ? undefined : String(def);
        // Azure's data provider encodes the parameter type as a numeric code
        // (e.g. "3" = boolean), not the YAML type name. We only need to single
        // out booleans (→ checkbox): a param with no choice-values whose default
        // reads as true/false. Choice params keep their values (→ dropdown);
        // everything else stays text.
        const type =
          !(values && values.length) && /^(true|false)$/i.test(defaultStr ?? "")
            ? "boolean"
            : String(p.type ?? "string");
        return {
          name,
          displayName: String(p.displayName || name),
          type,
          default: defaultStr,
          values: values && values.length ? values : undefined,
        };
      })
      .filter((d): d is AzurePipelineParameterDef => d !== null);
  } catch (err) {
    // Best-effort — the re-run dialog falls back to free-text inputs. Don't cache
    // the failure so a transient error clears on the next open.
    this.log.warn("pipeline params: schema fetch failed; falling back to free-text", {
      pipelineId,
      branch: branchLabel,
      err: (err as Error)?.message || String(err),
    });
    return [];
  }

  this.paramSchemaCache.set(cacheKey, { at: this.now(), defs });
  this.log.info("pipeline params: schema fetched + cached", {
    pipelineId,
    branch: branchLabel,
    params: defs.length,
    // Full parsed shape so we can see why a param renders as text vs combobox/checkbox.
    defs: defs.map((d) => ({ name: d.name, type: d.type, default: d.default, values: d.values })),
    ttlSec: Math.round(this.limits.PARAM_SCHEMA_TTL_MS / 1000),
  });
  return defs;
}

/**
 * Branch + tag refs of a pipeline's repository, for the re-run dialog's branch
 * picker. Best-effort: returns empty lists (the field stays free-text) when the
 * definition can't be read or the repo isn't Azure Repos Git (e.g. GitHub),
 * which the git refs API can't enumerate.
 */
export async function listPipelineRefs(
  this: AzureDevOpsManager,
  {
    connectionId,
    projectName,
    pipelineId,
  }: {
    connectionId: string;
    projectName: string;
    pipelineId: number | string;
  },
): Promise<AzurePipelineRefs> {
  const { connection, token } = this.resolveAzureConnectionAndToken(connectionId);
  this.setAuditContext({ connectionId, userInitiated: true });

  let repo: { id?: string; type?: string } | undefined;
  try {
    const def = (await this.azureApi.getBuildDefinition(connection, token, projectName, pipelineId)) as {
      repository?: { id?: string; type?: string };
    };
    repo = def?.repository;
  } catch (err) {
    this.log.warn("pipeline refs: definition fetch failed", {
      pipelineId,
      err: (err as Error)?.message || String(err),
    });
    return { branches: [], tags: [], repositoryId: "" };
  }
  const repoId = repo?.id || "";
  const repoType = repo?.type || "";

  // The git refs API only enumerates Azure Repos Git ("TfsGit"). GitHub/external
  // repos can't be listed here — leave the branch field as free-text.
  if (!repoId || repoType !== "TfsGit") {
    this.log.info("pipeline refs: repo not Azure Git, skipping picker", { pipelineId, repoType });
    return { branches: [], tags: [], repositoryId: "" };
  }

  try {
    const [heads, tags] = await Promise.all([
      this.azureApi.listRepositoryRefs(connection, token, projectName, repoId, "heads/"),
      this.azureApi.listRepositoryRefs(connection, token, projectName, repoId, "tags/"),
    ]);
    const names = (refs: unknown[]): string[] =>
      (refs as Array<{ name?: string }>).map((r) => r?.name || "").filter((n) => n.length > 0);
    const result = { branches: names(heads), tags: names(tags), repositoryId: repoId };
    this.log.info("pipeline refs: fetched", {
      pipelineId,
      repoId,
      branches: result.branches.length,
      tags: result.tags.length,
    });
    return result;
  } catch (err) {
    this.log.warn("pipeline refs: refs fetch failed", {
      pipelineId,
      err: (err as Error)?.message || String(err),
    });
    return { branches: [], tags: [], repositoryId: "" };
  }
}

/**
 * Recent commits on a repo (Commits tab of the re-run branch picker). Takes
 * the repositoryId from {@link listPipelineRefs}. Best-effort: returns [] when
 * the repo id is missing or the request fails.
 */
export async function listPipelineCommits(
  this: AzureDevOpsManager,
  {
    connectionId,
    projectName,
    repositoryId,
    top = 30,
  }: {
    connectionId: string;
    projectName: string;
    repositoryId: string;
    top?: number;
  },
): Promise<AzurePipelineCommit[]> {
  if (!repositoryId) return [];
  const { connection, token } = this.resolveAzureConnectionAndToken(connectionId);
  this.setAuditContext({ connectionId, userInitiated: true });
  try {
    const raw = (await this.azureApi.listRepositoryCommits(
      connection,
      token,
      projectName,
      repositoryId,
      top,
    )) as Array<{ commitId?: string; comment?: string; author?: { name?: string; date?: string } }>;
    const commits = raw
      .map((c): AzurePipelineCommit | null => {
        const id = String(c.commitId || "");
        if (!id) return null;
        return {
          id,
          shortId: id.slice(0, 8),
          comment: String(c.comment || "").split("\n")[0],
          author: String(c.author?.name || ""),
          date: c.author?.date,
        };
      })
      .filter((c): c is AzurePipelineCommit => c !== null);
    this.log.info("pipeline commits: fetched", { repositoryId, commits: commits.length });
    return commits;
  } catch (err) {
    this.log.warn("pipeline commits: fetch failed", {
      repositoryId,
      err: (err as Error)?.message || String(err),
    });
    return [];
  }
}

/** Lightweight status poll of a single run (for completion watching). */
export async function getPipelineRunStatus(
  this: AzureDevOpsManager,
  {
    connectionId,
    projectName,
    pipelineId,
    runId,
  }: {
    connectionId: string;
    projectName: string;
    pipelineId: number | string;
    runId: number | string;
  },
): Promise<{ id: number; state: string; result?: string; webUrl: string }> {
  const { connection, token } = this.resolveAzureConnectionAndToken(connectionId);
  this.setAuditContext({ connectionId, userInitiated: false });
  const run = (await this.azureApi.getPipelineRun(connection, token, projectName, pipelineId, runId)) as {
    id?: number | string;
    state?: string;
    result?: string;
    _links?: { web?: { href?: string } };
  };
  return {
    id: Number(run.id),
    state: run.state || "",
    result: run.result || undefined,
    webUrl: run._links?.web?.href || "",
  };
}

/** Cancel an in-progress build/run (buildId == run id). Throws on 401/403 — surfaced to the UI. */
export async function cancelBuild(
  this: AzureDevOpsManager,
  {
    connectionId,
    projectName,
    buildId,
  }: {
    connectionId: string;
    projectName: string;
    buildId: number | string;
  },
): Promise<{ id: number; status: string }> {
  const { connection, token } = this.resolveAzureConnectionAndToken(connectionId);
  this.setAuditContext({ connectionId, userInitiated: true });
  const build = (await this.azureApi.cancelBuild(connection, token, projectName, buildId)) as {
    id?: number | string;
    status?: string;
  };
  return { id: Number(build.id ?? buildId), status: build.status || "cancelling" };
}

/**
 * Everything an agent needs about one finished run: the build (branch, commit, the repository it built) and the
 * timeline records with their log ids and error messages. Throws when the build cannot be read — unlike
 * getPipelineRunDetail, an agent started on a run it cannot see is useless.
 */
export async function getPipelineRunForAgent(
  this: AzureDevOpsManager,
  {
    connectionId,
    projectName,
    buildId,
  }: {
    connectionId: string;
    projectName: string;
    buildId: number;
  },
): Promise<{
  facts: PipelineRunFacts;
  status: string;
  repository: { id: string; name: string; type: string; url: string } | null;
}> {
  const { connection, token } = this.resolveAzureConnectionAndToken(connectionId);
  this.setAuditContext({ connectionId, userInitiated: true });
  const build = (await this.azureApi.fetchBuildDetail(connection, token, projectName, buildId)) as {
    id?: number;
    buildNumber?: string;
    status?: string;
    result?: string;
    sourceBranch?: string;
    sourceVersion?: string;
    requestedFor?: { displayName?: string };
    definition?: { name?: string };
    repository?: { id?: string; name?: string; type?: string; url?: string };
    _links?: { web?: { href?: string } };
  } | null;
  if (!build?.id) throw new Error(`Pipeline run ${buildId} was not found in ${projectName}.`);
  const timeline = (await this.azureApi.fetchBuildTimeline(connection, token, projectName, buildId)) as {
    records?: Array<{
      id?: string;
      parentId?: string | null;
      name?: string;
      type?: string;
      result?: string;
      order?: number;
      log?: { id?: number } | null;
      issues?: Array<{ type?: string; message?: string }> | null;
    }>;
  } | null;
  const records = (timeline?.records || [])
    .filter((record) => record.id)
    .map((record) => ({
      id: String(record.id),
      parentId: String(record.parentId || ""),
      name: record.name || "",
      type: record.type || "",
      result: record.result || "",
      order: record.order ?? 0,
      logId: record.log?.id != null && Number.isFinite(Number(record.log.id)) ? Number(record.log.id) : null,
      errors: (record.issues || [])
        .filter((issue) => issue.type === "error" && issue.message)
        .map((issue) => String(issue.message)),
    }));
  const repository = build.repository?.id
    ? {
        id: String(build.repository.id),
        name: String(build.repository.name || ""),
        type: String(build.repository.type || ""),
        url: String(build.repository.url || ""),
      }
    : null;
  return {
    status: build.status || "",
    repository,
    facts: {
      pipelineName: build.definition?.name || `Pipeline run ${buildId}`,
      projectName,
      buildId: Number(build.id),
      buildNumber: build.buildNumber || `#${build.id}`,
      result: build.result || "",
      sourceBranch: build.sourceBranch || "",
      sourceVersion: build.sourceVersion || "",
      webUrl: build._links?.web?.href || "",
      requestedFor: build.requestedFor?.displayName || "",
      records,
    },
  };
}

/** Raw text of one step log of a build. */
export async function getBuildStepLog(
  this: AzureDevOpsManager,
  {
    connectionId,
    projectName,
    buildId,
    logId,
  }: {
    connectionId: string;
    projectName: string;
    buildId: number;
    logId: number;
  },
): Promise<string> {
  const { connection, token } = this.resolveAzureConnectionAndToken(connectionId);
  this.setAuditContext({ connectionId, userInitiated: true });
  return this.azureApi.getBuildLogText(connection, token, projectName, buildId, logId);
}

/** Concatenate a build's step/job logs into one raw text document for download. */
export async function getBuildLogText(
  this: AzureDevOpsManager,
  {
    connectionId,
    projectName,
    buildId,
  }: {
    connectionId: string;
    projectName: string;
    buildId: number | string;
  },
): Promise<string> {
  const { connection, token } = this.resolveAzureConnectionAndToken(connectionId);
  this.setAuditContext({ connectionId, userInitiated: true });

  // Map logId → { name, type, order } from the timeline so sections are labelled.
  const labelById = new Map<number, { name: string; type: string; order: number }>();
  try {
    const timeline = (await this.azureApi.fetchBuildTimeline(connection, token, projectName, buildId)) as {
      records?: Array<{ name?: string; type?: string; order?: number; log?: { id?: number } }>;
    };
    for (const rec of timeline?.records || []) {
      if (rec.log?.id != null) {
        labelById.set(Number(rec.log.id), { name: rec.name || "", type: rec.type || "", order: rec.order ?? 0 });
      }
    }
  } catch {
    // Timeline is best-effort labelling — fall back to log ids.
  }

  const logs = (await this.azureApi.listBuildLogs(connection, token, projectName, buildId)) as Array<{
    id?: number | string;
  }>;
  const ids = logs
    .map((l) => Number(l.id))
    .filter((n) => Number.isFinite(n))
    .sort((a, b) => (labelById.get(a)?.order ?? a) - (labelById.get(b)?.order ?? b));

  const parts: string[] = [];
  for (const id of ids) {
    const label = labelById.get(id);
    const header = label?.name ? `===== ${label.type || "Log"}: ${label.name} =====` : `===== Log ${id} =====`;
    let text: string;
    try {
      text = await this.azureApi.getBuildLogText(connection, token, projectName, buildId, id);
    } catch (err) {
      text = `(failed to fetch log ${id}: ${(err as Error).message})`;
    }
    parts.push(`${header}\n${text.replace(/\s+$/, "")}\n`);
  }
  return parts.length ? parts.join("\n") : "(no logs available for this run)";
}

/** Queue a new run. Throws on 401/403 (PAT lacks Build read & execute) — surfaced to the UI. */
export async function runPipeline(
  this: AzureDevOpsManager,
  {
    connectionId,
    projectName,
    pipelineId,
    branch,
    parameters = {},
    variables = [],
  }: {
    connectionId: string;
    projectName: string;
    pipelineId: number | string;
    branch?: string;
    parameters?: Record<string, string>;
    variables?: Array<{ name: string; value: string; isSecret?: boolean }>;
  },
): Promise<{ id: number; state: string; result?: string; webUrl: string }> {
  const { connection, token } = this.resolveAzureConnectionAndToken(connectionId);
  this.setAuditContext({ connectionId, userInitiated: true });

  const body: {
    resources?: { repositories: { self: { refName?: string; version?: string } } };
    templateParameters?: Record<string, string>;
    variables?: Record<string, { value: string }>;
  } = {};
  if (branch) {
    const ref = branch.trim();
    // The picker drops a full 40-char commit id here when a commit is chosen;
    // Azure wants that as `version`, whereas branches/tags go in `refName`.
    const self = /^[0-9a-f]{40}$/i.test(ref) ? { version: ref } : { refName: ref };
    body.resources = { repositories: { self } };
  }
  if (parameters && Object.keys(parameters).length) {
    body.templateParameters = parameters;
  }
  // Only send variables the user actually filled in — blank values (including
  // seeded secret placeholders left empty) are omitted so the pipeline keeps
  // its own default instead of being overwritten with "".
  const filledVars = variables.filter((v) => v.name && v.value !== "");
  if (filledVars.length) {
    body.variables = Object.fromEntries(filledVars.map((v) => [v.name, { value: v.value }]));
  }

  const run = (await this.azureApi.runPipeline(connection, token, projectName, pipelineId, body)) as {
    id?: number | string;
    state?: string;
    result?: string;
    _links?: { web?: { href?: string } };
  };
  return {
    id: Number(run.id),
    state: run.state || "",
    result: run.result || undefined,
    webUrl: run._links?.web?.href || "",
  };
}
