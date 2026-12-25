import type { GitHubManager } from "./github-manager.js";
import { createHash } from "node:crypto";
import { createGitHubApi, GitHubHttpError } from "./github-api.js";
import { normalizeConnectionInput } from "./github-utils.js";
import {
  type SyncConnection,
  type AuthenticatedGitHubUser,
  githubConnectionScopeFingerprint,
} from "./github-manager-support.js";

export async function _getAuthenticatedUserIdentity(
  this: GitHubManager,
  connection: SyncConnection,
  token: string,
): Promise<AuthenticatedGitHubUser | null> {
  const slot = `${connection.profileId || "default"}\0${connection.id}`;
  const fingerprint = createHash("sha256")
    .update(`${connection.hostUrl || "https://github.com"}\0${connection.apiBaseUrl || ""}\0${token}`)
    .digest("hex");
  let entry = this.authenticatedUserCache.get(slot);
  if (entry?.fingerprint !== fingerprint) {
    entry = { fingerprint, identity: null };
    this.authenticatedUserCache.set(slot, entry);
  }
  if (entry.identity) return entry.identity;
  if (entry.pending) return entry.pending;
  if (entry.retryAfter && this.now() < entry.retryAfter) return null;

  const currentEntry = entry;
  const observeAuthentication = this.observeAuthentication(connection, token);
  const api = this.api as ReturnType<typeof createGitHubApi>;
  const pending = Promise.resolve().then(async () => {
    try {
      const user = await observeAuthentication(() => api.getAuthenticatedUser(connection, token));
      if (this.authenticatedUserCache.get(slot) !== currentEntry) return null;
      const rawId = user?.id;
      const id =
        typeof rawId === "string" && /^[1-9]\d*$/.test(rawId.trim())
          ? rawId.trim()
          : typeof rawId === "number" && Number.isSafeInteger(rawId) && rawId > 0
            ? String(rawId)
            : "";
      const login = typeof user?.login === "string" ? user.login.trim() : "";
      if (!id && !login) throw new Error("GitHub returned no authenticated user identity.");
      currentEntry.identity = { ...(id ? { id } : {}), ...(login ? { login } : {}) };
      return currentEntry.identity;
    } catch (error) {
      currentEntry.retryAfter = this.now() + 30_000;
      this.log.warn("GitHub authenticated user lookup failed; comment author identity is unknown", {
        connectionId: connection.id,
        err: (error as Error).message || String(error),
      });
      return null;
    } finally {
      currentEntry.pending = undefined;
    }
  });
  currentEntry.pending = pending;
  return pending;
}

export function findActionSummary(this: GitHubManager, prKey: string): Record<string, unknown> | null {
  const current = this.snapshot.pullRequests[prKey] || this.findSummary(prKey);
  if (current) {
    return this.accessDeniedConnections.has(String(current.connectionId || ""))
      ? null
      : (current as Record<string, unknown>);
  }
  const tracked = this.reviewStore.getTrackedPullRequest(prKey);
  if (
    typeof tracked?.connectionId !== "string" ||
    !tracked.connectionId ||
    this.accessDeniedConnections.has(tracked.connectionId) ||
    !tracked.owner ||
    !tracked.repo ||
    !tracked.pullRequestNumber
  )
    return null;
  return {
    prKey,
    connectionId: tracked.connectionId,
    repository: { owner: tracked.owner, name: tracked.repo },
    pullRequest: { number: tracked.pullRequestNumber },
  };
}

// ---------------------------------------------------------------------------
// Connection verification
// ---------------------------------------------------------------------------

export async function verifyConnection(
  this: GitHubManager,
  connectionInput: Record<string, unknown>,
): Promise<{
  ok: boolean;
  login: string;
  name: string;
  avatarUrl: string;
  hostUrl: string;
}> {
  this.setAuditContext({ connectionId: String(connectionInput.id || ""), userInitiated: true });
  const connection = normalizeConnectionInput(connectionInput as Parameters<typeof normalizeConnectionInput>[0]);
  const token = String(connectionInput.pat || "").trim();
  if (!connection.hostUrl || !token) {
    throw new Error("Host URL and PAT are required.");
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const api = this.api as any;
  const user = await api.getAuthenticatedUser(connection, token);
  return {
    ok: true,
    login: user.login,
    name: user.name || user.login,
    avatarUrl: user.avatar_url || "",
    hostUrl: connection.hostUrl,
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Sync (inbox polling)
// ---------------------------------------------------------------------------

export function belongsToConnection(this: GitHubManager, connectionId: string, entry: unknown, key?: string): boolean {
  const row = entry as { connectionId?: string; prKey?: string } | null;
  if (row?.connectionId) return row.connectionId === connectionId;
  return (key || row?.prKey || "").replace(/:[^:]+:\d+$/, "") === connectionId;
}

export function getConnectionScopeRevision(this: GitHubManager, connectionId: string): number {
  return this.connectionRevisions.get(connectionId) ?? 0;
}

export function invalidateConnection(
  this: GitHubManager,
  connectionId: string,
  profileId: string,
  denied?: GitHubHttpError,
): void {
  if (denied) this.accessDeniedConnections.add(connectionId);
  else this.accessDeniedConnections.delete(connectionId);
  this.connectionScopeRevision += 1;
  this.connectionRevisions.set(connectionId, this.connectionScopeRevision);
  (this.api as ReturnType<typeof createGitHubApi>).forgetConnectionSession(connectionId, profileId);
  this.authenticatedUserCache.delete(`${profileId}\0${connectionId}`);
  this.userRepositoryCache.delete(connectionId);
  this.lastInboxPolls.delete(connectionId);
  this.staleReviewRounds.delete(connectionId);
  const snapshot = this.snapshot;
  const belongsToConnection = (entry: unknown, key?: string) => this.belongsToConnection(connectionId, entry, key);
  this.setSnapshot({
    ...snapshot,
    connections: denied
      ? snapshot.connections.map((connection) =>
          connection.id === connectionId
            ? {
                ...connection,
                connectionScopeRevision: this.getConnectionScopeRevision(connectionId),
                accessDenied: true,
                status: "error",
                lastError: denied.message,
              }
            : connection,
        )
      : snapshot.connections.filter((connection) => connection.id !== connectionId),
    pullRequests: Object.fromEntries(
      Object.entries(snapshot.pullRequests).filter(([key, row]) => !belongsToConnection(row, key)),
    ),
    trackedPullRequests: Object.fromEntries(
      Object.entries(snapshot.trackedPullRequests).filter(([key, row]) => !belongsToConnection(row, key)),
    ),
    inbox: {
      needsMyReview: snapshot.inbox.needsMyReview.filter((row) => !belongsToConnection(row)),
      myPullRequests: snapshot.inbox.myPullRequests.filter((row) => !belongsToConnection(row)),
      recentlyUpdated: snapshot.inbox.recentlyUpdated.filter((row) => !belongsToConnection(row)),
      needsAttention: snapshot.inbox.needsAttention.filter((row) => !belongsToConnection(row)),
    },
    reviewActivity: snapshot.reviewActivity?.filter((row) => !belongsToConnection(row)) || [],
    sync: denied ? snapshot.sync : { ...snapshot.sync, running: false },
  });
}

export async function recordAuthenticationFailure(
  this: GitHubManager,
  connection: SyncConnection,
  error: GitHubHttpError,
): Promise<void> {
  this.invalidateConnection(connection.id, connection.profileId || "default", error);
  await this.reviewStore.upsertConnectionState(connection.id, {
    status: "error",
    lastError: error.message,
    lastSyncAt: new Date(this.now()).toISOString(),
    githubDeniedScope: githubConnectionScopeFingerprint(connection),
  });
}

export function currentConnectionFor(this: GitHubManager, connection: SyncConnection, token: string) {
  const { id } = connection;
  const revision = this.getConnectionScopeRevision(id);
  const scope = githubConnectionScopeFingerprint(connection, token);
  return () => {
    if (this.getConnectionScopeRevision(id) !== revision || this.accessDeniedConnections.has(id)) return null;
    const live = this.findConnection(id);
    const liveToken = live && this.credentialStore.getSecret(live.tokenRef || "");
    return live && live.enabled !== false && liveToken && githubConnectionScopeFingerprint(live, liveToken) === scope
      ? live
      : null;
  };
}

export function observeAuthentication(this: GitHubManager, connection: SyncConnection, token: string) {
  const currentConnection = this.currentConnectionFor(connection, token);
  return async <T>(run: () => T): Promise<Awaited<T>> => {
    try {
      return await run();
    } catch (error) {
      if (error instanceof GitHubHttpError && error.status === 401) {
        const live = currentConnection();
        if (live) {
          try {
            await this.recordAuthenticationFailure(live, error);
          } catch (persistError) {
            this.log.warn("Could not save GitHub authentication failure", {
              connectionId: connection.id,
              error: (persistError as Error).message,
            });
          }
        }
      }
      throw error;
    }
  };
}
