import path from "node:path";
import { createHash } from "node:crypto";
import {
  pollGitLabIssueActivity,
  type GitLabIssueCursor,
  type GitLabIssuePollTarget,
} from "./automations/gitlab-issue-polling.js";
import { assertPrKeyBelongsToProvider } from "./shared/provider-utils.js";
import { isGitLabRequestError, type GitLabApi } from "./gitlab-api.js";
import type { GitLabConnection, GitLabConnectionCapabilities } from "../shared/types/state.js";
import {
  GITLAB_DEFAULT_HOST_URL,
  parseGitLabPrKey,
  deriveApiBaseUrl,
  deriveCapabilities,
  gitlabVersionAtLeast,
  isSupportedGitLabVersion,
  normalizeConnectionInput,
  parseDate,
  trimTrailingSlash,
} from "./gitlab-utils.js";
import {
  errorText,
  PROJECT_CACHE_TTL_MS,
  GRANULAR_TOKEN_HINT_MIN_VERSION,
  type GitLabManagerConnection,
  type Raw,
  type SyncWorkspace,
  type GitLabMetadata,
  type GitLabVerifyResult,
} from "./gitlab-manager-support.js";
import type { GitLabManager } from "./gitlab-manager.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- GitLab responses are open-ended JSON decoded by the summary builders */

export function rememberProjectPath(
  this: GitLabManager,
  connectionId: string,
  projectId: unknown,
  path: unknown,
): void {
  const id = String(projectId ?? "");
  const value = String(path ?? "");
  if (!connectionId || !/^\d+$/.test(id) || !value) return;
  const key = `${connectionId}:${id}`;
  this.projectPaths.delete(key);
  this.projectPaths.set(key, value);
  if (this.projectPaths.size > 1000) this.projectPaths.delete(this.projectPaths.keys().next().value as string);
}

export function runAsAgent<T>(this: GitLabManager, sessionId: string, connectionId: string, request: () => T): T {
  return this.auditContext.run({ sessionId, connectionId, userInitiated: true }, request);
}

export function withAuditConnection<T>(
  this: GitLabManager,
  connectionId: string,
  userInitiated: boolean,
  request: () => T,
): T {
  if (this.auditContext.getStore()) return request();
  return this.auditContext.run({ connectionId, userInitiated }, request);
}

export function pollIssueActivity(
  this: GitLabManager,
  connection: GitLabConnection,
  token: string,
  target: GitLabIssuePollTarget,
  cursor: GitLabIssueCursor | undefined,
  now: Date,
) {
  return this.withAuditConnection(connection.id, false, () =>
    pollGitLabIssueActivity(this.gl, connection, token, target, cursor, now),
  );
}

/** What the "Send as review" module (`gitlab-publish.ts`) needs: the typed API, an API-ready connection + token, the clock. */
export function getPublishDeps(this: GitLabManager): {
  api: GitLabApi;
  resolveConnectionAndToken: (connectionId: string) => { connection: GitLabManagerConnection; token: string };
  now: () => number;
} {
  return {
    api: this.gl,
    resolveConnectionAndToken: (connectionId) => this.resolveGl(connectionId),
    now: this.now,
  };
}

/** A stored or snapshot connection with the API base URL derived by the backend (a stored one is never trusted). */
export function apiConnection(this: GitLabManager, raw: Raw): GitLabManagerConnection {
  const hostUrl = trimTrailingSlash(raw.hostUrl || GITLAB_DEFAULT_HOST_URL);
  const capabilities = this.currentCapabilities(raw);
  return {
    ...raw,
    id: String(raw.id),
    hostUrl,
    apiBaseUrl: deriveApiBaseUrl(hostUrl),
    ...(capabilities ? { capabilities } : {}),
  } as GitLabManagerConnection;
}

/** The stored capabilities, or the ones a probe derived from exactly those (a re-verified connection drops the probe). */
export function currentCapabilities(this: GitLabManager, raw: Raw): GitLabConnectionCapabilities | null {
  const stored = (raw.capabilities ?? null) as GitLabConnectionCapabilities | null;
  const hit = this.probedCapabilities.get(String(raw.id));
  return hit && hit.base === JSON.stringify(stored) ? hit.capabilities : stored;
}

/**
 * The MR's approval state. A connection whose approval-state support is still `unknown` probes it once: the
 * result (Premium or not) is cached, handed to `onCapabilitiesProbed` for persistence, and from then on
 * decides `requestChanges` and whether the endpoint is read at all. A failing probe is only logged.
 */
export async function loadApprovalState(
  this: GitLabManager,
  connection: GitLabManagerConnection,
  token: string,
  projectId: number,
  iid: number,
): Promise<Raw | null> {
  const capabilities = connection.capabilities;
  if (capabilities?.approvalState === "yes") {
    return this.softly(this.gl.getApprovalState(connection, token, projectId, iid), null);
  }
  if (!capabilities || capabilities.approvalState !== "unknown") return null;
  try {
    const probe = await this.gl.probeApprovalState(connection, token, projectId, iid);
    const derived = deriveCapabilities({
      version: connection.server?.version,
      plan: connection.server?.plan,
      approvalState: probe.state,
    });
    const next: GitLabConnectionCapabilities = {
      ...derived,
      requestChanges: derived.requestChanges === "unknown" ? capabilities.requestChanges : derived.requestChanges,
    };
    const base = JSON.stringify(this.findConnection(connection.id)?.capabilities ?? null);
    this.probedCapabilities.set(connection.id, { base, capabilities: next });
    connection.capabilities = next;
    try {
      await this.onCapabilitiesProbed?.(connection.id, next);
    } catch (error) {
      this.log.warn("could not persist the probed GitLab capabilities", {
        connectionId: connection.id,
        err: errorText(error),
      });
    }
    return probe.data;
  } catch (error) {
    this.log.warn("could not probe the GitLab approval state", {
      connectionId: connection.id,
      err: errorText(error),
    });
    return null;
  }
}

export function resolveGl(
  this: GitLabManager,
  connectionId: string,
): { connection: GitLabManagerConnection; token: string } {
  const found = this.findConnection(connectionId);
  if (!found) throw new Error(this.connectionNotFoundMessage);
  const token = this.credentialStore.getSecret(String(found.tokenRef || ""));
  if (!token) throw new Error("PAT is missing.");
  return { connection: this.apiConnection(found), token };
}

export function assertCallerProfile(
  this: GitLabManager,
  connection: GitLabManagerConnection,
  callerProfileId?: string,
): void {
  const owner = connection.profileId || "default";
  if (callerProfileId && owner !== callerProfileId) {
    throw new Error(
      `Cross-profile refused: connection ${connection.id} is in profile ${owner}, the caller is in ${callerProfileId}.`,
    );
  }
}

/** Every prKey-taking method starts here: validates the key, the connection, its profile and the token. */
export function resolveMr(this: GitLabManager, prKey: string, opts: { callerProfileId?: string } = {}) {
  assertPrKeyBelongsToProvider("gitlab", prKey);
  const parsed = parseGitLabPrKey(prKey);
  if (!parsed) throw new Error(`"${prKey}" is not a GitLab merge request key.`);
  const { connection, token } = this.resolveGl(parsed.connectionId);
  this.assertCallerProfile(connection, opts.callerProfileId);
  this.setAuditContext({ connectionId: connection.id, userInitiated: true });
  return {
    prKey,
    connectionId: parsed.connectionId,
    projectId: parsed.projectId,
    iid: parsed.iid,
    connection,
    token,
  };
}

export function findActionSummary(this: GitLabManager, prKey: string): Raw | null {
  return (this.snapshot.pullRequests[prKey] || this.findSummary(prKey) || null) as Raw | null;
}

export function invalidate(this: GitLabManager, prKey: string): void {
  this.pollWriters.delete(prKey);
  this.detailWriters.delete(prKey);
  this.hydration.delete(prKey);
}

export function profileWorkspaces(
  this: GitLabManager,
  workspaces: SyncWorkspace[],
  connection: GitLabManagerConnection,
  fallback = "default",
) {
  const profileId = connection.profileId || fallback;
  return workspaces.filter((ws) => (ws.profileId || "default") === profileId);
}

// Keep pending reads in the same scope as completed values. Replacing the
// scope detaches old requests, so they cannot populate a new account's cache.
export function metadataFor(this: GitLabManager, connection: GitLabManagerConnection, token: string): GitLabMetadata {
  const scope = JSON.stringify([
    connection.hostUrl,
    connection.profileId,
    createHash("sha256").update(token).digest("hex"),
  ]);
  let cache = this.metadata.get(connection.id);
  if (cache?.scope !== scope) {
    cache = { scope, projects: new Map() };
    this.metadata.set(connection.id, cache);
  }
  return cache;
}

export async function getProjectCached(
  this: GitLabManager,
  connection: GitLabManagerConnection,
  token: string,
  projectId: number,
): Promise<Raw> {
  const { projects } = this.metadataFor(connection, token);
  const hit = projects.get(projectId);
  if (hit && "pending" in hit) return hit.pending;
  if (hit && this.now() - hit.at < PROJECT_CACHE_TTL_MS) return hit.value;
  const pending = this.gl.getProject(connection, token, projectId);
  projects.set(projectId, { pending });
  try {
    const value = await pending;
    projects.set(projectId, { value, at: this.now() });
    return value;
  } catch (error) {
    projects.delete(projectId);
    throw error;
  }
}

/** The user's id and login: from the connection when verification stored them, otherwise `GET /user` (cached). */
export async function currentIdentity(
  this: GitLabManager,
  connection: GitLabManagerConnection,
  token: string,
): Promise<{ id: string; login: string }> {
  const storedId = String(connection.currentUserId || "").trim();
  const storedLogin = String(connection.currentUserLogin || "").trim();
  if (storedId && storedLogin) return { id: storedId, login: storedLogin };
  const cache = this.metadataFor(connection, token);
  if (cache.identity) return cache.identity;
  cache.identity = this.gl.getCurrentUser(connection, token).then((user) => {
    const identity = { id: String(user?.id ?? storedId), login: String(user?.username || storedLogin) };
    if (!identity.id && !identity.login) throw new Error("GitLab returned no authenticated user identity.");
    return identity;
  });
  try {
    const identity = await cache.identity;
    cache.identity = identity;
    return identity;
  } catch (error) {
    delete cache.identity;
    throw error;
  }
}

/** Swallows only "this optional resource is not available to the token"; auth, rate limit and network errors surface. */
export async function softly<T>(this: GitLabManager, promise: Promise<T>, fallback: T): Promise<T> {
  try {
    return await promise;
  } catch (error) {
    if (isGitLabRequestError(error) && (error.kind === "not-found" || error.kind === "forbidden")) return fallback;
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Connection verification (plan §5.5)
// ---------------------------------------------------------------------------

export async function verifyConnection(
  this: GitLabManager,
  connectionInput: Record<string, unknown>,
): Promise<GitLabVerifyResult> {
  this.setAuditContext({ connectionId: String(connectionInput.id || ""), userInitiated: true });
  const normalized = normalizeConnectionInput(connectionInput as Parameters<typeof normalizeConnectionInput>[0]);
  const token = String(connectionInput.pat || "").trim();
  if (!normalized.hostUrl || !token) throw new Error("Host URL and PAT are required.");
  const connection = { id: String(connectionInput.id || ""), apiBaseUrl: normalized.apiBaseUrl };
  const checkedAt = new Date(this.now()).toISOString();
  const warnings: string[] = [];

  const user = await this.gl.getCurrentUser(connection, token);
  const self = await this.gl.getTokenSelf(connection, token);
  let metadata: { version: string; revision?: string; enterprise?: boolean; plan?: string } | null = null;
  try {
    metadata = await this.gl.getMetadata(connection, token);
  } catch (error) {
    warnings.push(`The server version could not be read (${errorText(error)}); newer-GitLab features stay off.`);
  }

  const scopes: string[] = Array.isArray(self?.scopes) ? self.scopes.map(String) : [];
  const tokenInfo = self
    ? {
        scopes,
        expiresAt: self.expires_at ? String(self.expires_at) : null,
        granular: Boolean(self.granular) || (Array.isArray(self.granular_scopes) && self.granular_scopes.length > 0),
        checkedAt,
      }
    : null;
  if (!self) warnings.push("The token's scopes could not be read; write actions may fail if it lacks the api scope.");
  else if (!scopes.includes("api")) {
    warnings.push("The token has no api scope: commenting, approving, merging and other writes will be unavailable.");
  }
  if (tokenInfo?.expiresAt) {
    const left = parseDate(tokenInfo.expiresAt) - this.now();
    if (left <= 0) warnings.push("The token has expired.");
    else if (left < 7 * 24 * 3600_000) warnings.push("The token expires within 7 days.");
  }
  const version = metadata?.version || "";
  if (version && !isSupportedGitLabVersion(version)) {
    warnings.push(`GitLab ${version} is older than the supported minimum; some features may not work.`);
  }
  // Heuristic, not a verified rule: recent servers are moving to fine-grained (granular) tokens, so a classic
  // token may stop working for some endpoints there. Soft wording; nothing is blocked.
  if (
    version &&
    tokenInfo &&
    tokenInfo.granular === false &&
    gitlabVersionAtLeast(version, GRANULAR_TOKEN_HINT_MIN_VERSION)
  ) {
    warnings.push(
      "This is a classic (non-granular) token. Newer GitLab versions may start to enforce fine-grained token permissions; if some actions fail later, create a granular token with the merge request, pipeline and project permissions this integration needs.",
    );
  }
  const isBot = user?.bot === true || /bot/i.test(String(user?.user_type || ""));
  return {
    ok: true,
    login: String(user?.username || ""),
    name: String(user?.name || user?.username || ""),
    avatarUrl: String(user?.avatar_url || ""),
    hostUrl: normalized.hostUrl,
    userId: String(user?.id ?? ""),
    isBot,
    server: {
      version,
      ...(metadata?.revision ? { revision: metadata.revision } : {}),
      ...(typeof metadata?.enterprise === "boolean" ? { enterprise: metadata.enterprise } : {}),
      ...(metadata?.plan ? { plan: metadata.plan } : {}),
      checkedAt,
    },
    token: tokenInfo,
    capabilities: deriveCapabilities({ version, plan: metadata?.plan }),
    warnings,
  };
}
