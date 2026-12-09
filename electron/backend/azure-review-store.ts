/// <reference types="node" />
import path from "node:path";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import { getLogger } from "./logger.js";

const log = getLogger("azure-review-store");

interface TrackedPullRequest {
  key: string;
  [key: string]: unknown;
}

interface ConnectionState {
  connectionId: string;
  [key: string]: unknown;
}

export interface GitHubCheckRerunReceipt {
  target: string;
  suite?: string;
  suiteIdentity?: string;
  suiteIdentities?: string[];
  status: "pending" | "accepted" | "rejected";
}

interface AzureReviewState {
  version: number;
  trackedPullRequests: Record<string, TrackedPullRequest>;
  connections: Record<string, ConnectionState>;
  githubCheckReruns?: Record<string, GitHubCheckRerunReceipt>;
}

function createDefaultState(): AzureReviewState {
  return {
    version: 1,
    trackedPullRequests: {},
    connections: {},
  };
}

function corruptPathFor(filePath: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return `${filePath}.corrupt-${stamp}`;
}

async function loadState(filePath: string): Promise<AzureReviewState> {
  if (!existsSync(filePath)) {
    return createDefaultState();
  }

  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return createDefaultState();
    }
    // Any other read failure (EPERM/EBUSY/permission denied/...) means the
    // file exists but we couldn't safely read it. Falling back to defaults
    // here would immediately overwrite real state via the persist() call
    // in createAzureReviewStore — rethrow so startup fails loudly instead.
    log.error("failed to read azure review state file", {
      filePath,
      err: (error as Error)?.message || String(error),
    });
    throw error;
  }

  try {
    const parsed = JSON.parse(raw) as {
      trackedPullRequests?: unknown;
      connections?: unknown;
      githubCheckReruns?: unknown;
    };
    return {
      version: 1,
      trackedPullRequests:
        typeof parsed?.trackedPullRequests === "object" && parsed.trackedPullRequests
          ? (parsed.trackedPullRequests as Record<string, TrackedPullRequest>)
          : {},
      connections:
        typeof parsed?.connections === "object" && parsed.connections
          ? (parsed.connections as Record<string, ConnectionState>)
          : {},
      ...(typeof parsed?.githubCheckReruns === "object" &&
        parsed.githubCheckReruns !== null && {
          githubCheckReruns: parsed.githubCheckReruns as Record<string, GitHubCheckRerunReceipt>,
        }),
    };
  } catch (error) {
    log.error("failed to parse azure review state file, quarantining corrupt file", {
      filePath,
      err: (error as Error)?.message || String(error),
    });
    try {
      await fs.rename(filePath, corruptPathFor(filePath));
    } catch (renameError) {
      // Quarantine failed, so the corrupt file is still at `filePath`.
      // Returning defaults here would let the persist() call in
      // createAzureReviewStore immediately overwrite the (possibly
      // recoverable) original — rethrow so startup fails loudly instead.
      log.error("failed to quarantine corrupt azure review state file", {
        filePath,
        err: (renameError as Error)?.message || String(renameError),
      });
      throw renameError;
    }
    return createDefaultState();
  }
}

export async function createAzureReviewStore(filePath: string) {
  const state = await loadState(filePath);
  let pending: Promise<unknown> = Promise.resolve();

  async function persist(): Promise<void> {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const temporary = `${filePath}.tmp`;
    await fs.writeFile(temporary, JSON.stringify(state, null, 2));
    await fs.rename(temporary, filePath);
  }

  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const next = pending.then(operation, operation) as Promise<T>;
    pending = next.catch(() => {});
    return next;
  }

  await persist();

  return {
    getState(): AzureReviewState {
      return state;
    },
    getGitHubCheckRerun(id: string): GitHubCheckRerunReceipt | undefined {
      return state.githubCheckReruns?.[id];
    },
    async recordGitHubCheckRerun(id: string, receipt: GitHubCheckRerunReceipt): Promise<void> {
      await enqueue(async () => {
        const previous = state.githubCheckReruns;
        const existing = previous?.[id];
        if (existing) {
          if (
            existing.target !== receipt.target ||
            (existing.suite && receipt.suite && existing.suite !== receipt.suite) ||
            (existing.suiteIdentity && receipt.suiteIdentity && existing.suiteIdentity !== receipt.suiteIdentity) ||
            (existing.suiteIdentities &&
              receipt.suiteIdentities &&
              JSON.stringify(existing.suiteIdentities) !== JSON.stringify(receipt.suiteIdentities))
          ) {
            throw new Error("The GitHub check rerun request ID has a different target.");
          }
          if (receipt.status === "pending") {
            throw new Error("A GitHub check rerun with this request ID was already recorded.");
          }
          if (existing.status !== "pending") {
            if (existing.status === receipt.status) return;
            throw new Error("The GitHub check rerun already has a final outcome.");
          }
        }
        const entries = Object.entries(previous || {}).filter(([key]) => key !== id);
        while (entries.length >= 200) {
          const oldestSettled = entries.findIndex(([, value]) => value?.status !== "pending");
          if (oldestSettled === -1) {
            throw new Error("The GitHub check rerun history is full of unconfirmed requests.");
          }
          entries.splice(oldestSettled, 1);
        }
        const updated = {
          ...receipt,
          suite: receipt.suite ?? existing?.suite,
          ...(existing?.suiteIdentity && { suiteIdentity: existing.suiteIdentity }),
          ...(existing?.suiteIdentities && { suiteIdentities: existing.suiteIdentities }),
        };
        state.githubCheckReruns = Object.fromEntries([...entries, [id, updated]]);
        try {
          await persist();
        } catch (error) {
          state.githubCheckReruns = previous;
          throw error;
        }
      });
    },
    getTrackedPullRequest(key: string | undefined | null): TrackedPullRequest | null {
      return key ? state.trackedPullRequests[key] || null : null;
    },
    async upsertTrackedPullRequest(
      key: string,
      patch: Record<string, unknown>,
      assertCurrent?: (current: TrackedPullRequest | undefined) => void,
    ): Promise<TrackedPullRequest> {
      if (!key) {
        throw new Error("Tracked pull request key is required.");
      }
      return enqueue(async () => {
        const current = state.trackedPullRequests[key];
        assertCurrent?.(current);
        state.trackedPullRequests[key] = {
          ...current,
          ...patch,
          key,
        };
        try {
          await persist();
        } catch (error) {
          if (current) state.trackedPullRequests[key] = current;
          else delete state.trackedPullRequests[key];
          throw error;
        }
        return state.trackedPullRequests[key];
      });
    },
    async deleteTrackedPullRequest(key: string | undefined | null): Promise<void> {
      if (!key) {
        return;
      }
      return enqueue(async () => {
        delete state.trackedPullRequests[key];
        await persist();
      });
    },
    async upsertConnectionState(connectionId: string, patch: Record<string, unknown>): Promise<ConnectionState> {
      if (!connectionId) {
        throw new Error("Connection id is required.");
      }
      return enqueue(async () => {
        state.connections[connectionId] = {
          ...(state.connections[connectionId] || {}),
          ...patch,
          connectionId,
        };
        await persist();
        return state.connections[connectionId];
      });
    },
  };
}
