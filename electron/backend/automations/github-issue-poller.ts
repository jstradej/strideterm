import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { AutomationEvent } from "../../shared/automation-events.js";
import { githubConnectionAllowsRepository, isGitHubIssueEventKind } from "../../shared/automation-events.js";
import type { AppState } from "../../shared/types/state.js";
import { GitHubHttpError } from "../github-http-error.js";
import { writeFileAtomic } from "../shared/fs-durable.js";
import { pollGitHubIssueActivity, type GitHubIssueCursor, type GitHubIssueFeed } from "./github-issue-activity.js";

const MAX_BACKOFF_MS = 15 * 60_000;
const REPOSITORY_SLUG = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;

export interface GitHubIssuePollTarget {
  profileId: string;
  connectionId: string;
  /** As written in the trigger; compared and keyed case-insensitively. */
  repositoryName: string;
}

function targetKey(target: GitHubIssuePollTarget): string {
  return JSON.stringify([target.profileId, target.connectionId, target.repositoryName.toLowerCase()]);
}

export interface GitHubIssueUnreachableRepository {
  workspaceId: string;
  profileId: string;
  repositoryName: string;
  /** User-readable; shown in the automation's dashboard and logged once. */
  message: string;
}

export interface GitHubIssuePollPlan {
  targets: GitHubIssuePollTarget[];
  /** Repositories an enabled automation names but no enabled connection of its profile may read. */
  unreachable: GitHubIssueUnreachableRepository[];
}

/**
 * Repositories that enabled issue triggers refer to, each read through the connections of the automation's own
 * profile that are allowed to see it. Nothing is polled for a repository no enabled automation names; one that no
 * connection may read is reported in `unreachable` instead of being dropped without a trace.
 */
export function planGitHubIssuePolling(state: Pick<AppState, "workspaces" | "settings">): GitHubIssuePollPlan {
  const targets = new Map<string, GitHubIssuePollTarget>();
  const unreachable: GitHubIssueUnreachableRepository[] = [];
  const connections = state.settings.integrations.github.connections;
  for (const workspace of state.workspaces) {
    const trigger = workspace.kind === "automation" ? workspace.automation?.trigger : undefined;
    if (
      !workspace.automation?.enabled ||
      trigger?.type !== "event" ||
      trigger.source !== "github" ||
      !trigger.kinds.some(isGitHubIssueEventKind)
    )
      continue;
    const profileId = workspace.profileId || "default";
    for (const repositoryName of trigger.repositories ?? []) {
      if (!REPOSITORY_SLUG.test(repositoryName)) continue;
      // Without a pinned connection every enabled connection of the profile that may see the repository is read, so a
      // private repository is found whichever token can reach it. Event ids do not depend on the connection, so the
      // same activity seen twice is delivered once.
      const readers = connections.filter(
        (item) =>
          item.enabled !== false &&
          (item.profileId || "default") === profileId &&
          (!trigger.connectionId || item.id === trigger.connectionId) &&
          githubConnectionAllowsRepository(item, repositoryName),
      );
      if (!readers.length)
        unreachable.push({
          workspaceId: workspace.id,
          profileId,
          repositoryName,
          message: trigger.connectionId
            ? `The connection pinned for ${repositoryName} is disabled, was removed, or its owner and repository filters exclude it.`
            : `No enabled GitHub connection in this profile can read ${repositoryName} (check the connection's owner and repository filters).`,
        });
      for (const connection of readers) {
        const target = { profileId, connectionId: connection.id, repositoryName };
        if (!targets.has(targetKey(target))) targets.set(targetKey(target), target);
      }
    }
  }
  return { targets: [...targets.values()], unreachable };
}

export function githubIssuePollTargets(state: Pick<AppState, "workspaces" | "settings">): GitHubIssuePollTarget[] {
  return planGitHubIssuePolling(state).targets;
}

/** The current state of a repository whose polling is failing. Times are epoch milliseconds. */
export interface GitHubIssuePollHealth extends GitHubIssuePollTarget {
  /** User-readable cause, without status codes or timestamps. */
  message: string;
  failingSince: number;
  nextRetryAt: number;
}

export interface GitHubIssuePollingProblem {
  repository: string;
  message: string;
  /** ISO time of the next attempt; absent when nothing will be retried (the repository is unreachable). */
  nextRetryAt?: string;
}

/**
 * What keeps one automation's issue triggers from firing: repositories no connection can read, and repositories
 * whose polling fails through every connection that could read them.
 */
export function githubIssuePollingProblems(
  workspace: { id: string; profileId?: string; automation?: { trigger?: { type: string; repositories?: string[] } } },
  plan: GitHubIssuePollPlan,
  health: readonly GitHubIssuePollHealth[],
): GitHubIssuePollingProblem[] {
  const profileId = workspace.profileId || "default";
  const problems: GitHubIssuePollingProblem[] = [];
  for (const item of plan.unreachable)
    if (item.workspaceId === workspace.id) problems.push({ repository: item.repositoryName, message: item.message });
  for (const repository of workspace.automation?.trigger?.repositories ?? []) {
    const lower = repository.toLowerCase();
    const targets = plan.targets.filter(
      (item) => item.profileId === profileId && item.repositoryName.toLowerCase() === lower,
    );
    if (!targets.length) continue;
    const failing = targets.map((target) => health.find((item) => targetKey(item) === targetKey(target)));
    if (failing.some((item) => !item)) continue;
    const first = failing[0]!;
    problems.push({
      repository,
      message: first.message,
      nextRetryAt: new Date(Math.min(...failing.map((item) => item!.nextRetryAt))).toISOString(),
    });
  }
  return problems;
}

function describePollFailure(error: unknown, repositoryName: string): string {
  const prefix = `Issue polling for ${repositoryName} is failing: `;
  if (error instanceof GitHubHttpError) {
    if (error.cooldown) return `${prefix}GitHub's rate limit was reached.`;
    if (error.requiresSso)
      return `${prefix}the connection's token is not authorized for the organization's single sign-on.`;
    if (error.status === 401) return `${prefix}GitHub rejected the connection's token.`;
    if (error.status === 403) return `${prefix}GitHub refused access for the connection's token.`;
    if (error.status === 404) return `${prefix}the connection cannot see this repository.`;
    return `${prefix}GitHub returned an error.`;
  }
  if (error instanceof Error && error.message === "PAT is missing.")
    return `${prefix}the connection has no token saved.`;
  return `${prefix}GitHub could not be reached.`;
}

const cursorSchema = z
  .object({
    since: z.string(),
    eventId: z.number().int().nonnegative(),
    commentId: z.number().int().nonnegative(),
    issueNumber: z.number().int().nonnegative(),
  })
  .strict();
const cursorFileSchema = z.object({ v: z.literal(1), cursors: z.record(z.string(), cursorSchema) }).strict();

/** Durable cursors, so a restart resumes where polling stopped instead of replaying or losing events. */
export class GitHubIssueCursorStore {
  private cursors: Map<string, GitHubIssueCursor> | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  constructor(
    private readonly file: string,
    private readonly warn: (message: string) => void,
  ) {}

  private async load(): Promise<Map<string, GitHubIssueCursor>> {
    if (this.cursors) return this.cursors;
    let parsed: z.infer<typeof cursorFileSchema> | undefined;
    try {
      parsed = cursorFileSchema.parse(JSON.parse(await readFile(this.file, "utf8")));
    } catch (error) {
      // A missing file is the normal first start. A damaged one only costs a fresh, silent baseline.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        this.warn("GitHub issue cursors were unreadable; starting from a new baseline");
    }
    this.cursors = new Map(Object.entries(parsed?.cursors ?? {}));
    return this.cursors;
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const current = this.queue.catch(() => {}).then(operation);
    this.queue = current;
    return current;
  }

  private async save(cursors: Map<string, GitHubIssueCursor>): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true });
    await writeFileAtomic(this.file, `${JSON.stringify({ v: 1, cursors: Object.fromEntries(cursors) })}\n`);
  }

  get(key: string): Promise<GitHubIssueCursor | undefined> {
    return this.enqueue(async () => (await this.load()).get(key));
  }

  set(key: string, cursor: GitHubIssueCursor): Promise<void> {
    return this.enqueue(async () => {
      const cursors = await this.load();
      cursors.set(key, cursor);
      await this.save(cursors);
    });
  }

  /** Forget repositories that no enabled automation refers to; they are baselined again if used later. */
  retain(keys: ReadonlySet<string>): Promise<void> {
    return this.enqueue(async () => {
      const cursors = await this.load();
      const stale = [...cursors.keys()].filter((key) => !keys.has(key));
      if (!stale.length) return;
      for (const key of stale) cursors.delete(key);
      await this.save(cursors);
    });
  }
}

export interface GitHubIssuePollerOptions {
  targets: () => GitHubIssuePollTarget[];
  /** Null when the connection is gone or disabled; throws when it cannot be used (for example, no token). */
  resolve: (target: GitHubIssuePollTarget) => { feed: GitHubIssueFeed; host: string; intervalMs: number } | null;
  cursors: GitHubIssueCursorStore;
  publish: (event: AutomationEvent) => void;
  warn: (message: string, meta: Record<string, unknown>) => void;
  info?: (message: string, meta: Record<string, unknown>) => void;
  /** Repositories no enabled connection can read; warned about once each. */
  unreachable?: () => GitHubIssueUnreachableRepository[];
  /** Called when a repository starts or stops failing, so the dashboard can be refreshed. */
  onHealthChange?: () => void;
  now?: () => number;
  tickMs?: number;
}

/**
 * Polls issue activity for the repositories automations refer to. It follows each connection's own poll interval,
 * waits out GitHub rate limits using the cooldown the API client already reports, and backs off after failures.
 * Only metadata is logged; issue and comment bodies are never read.
 */
export class GitHubIssuePoller {
  private timer: ReturnType<typeof setInterval> | undefined;
  private startup: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  private readonly nextDueAt = new Map<string, number>();
  private readonly failures = new Map<string, { count: number; message: string; health: GitHubIssuePollHealth }>();
  private readonly warnedUnreachable = new Set<string>();
  private readonly now: () => number;

  constructor(private readonly options: GitHubIssuePollerOptions) {
    this.now = options.now ?? Date.now;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.pollInBackground(), this.options.tickMs ?? 10_000);
    this.timer.unref?.();
    this.startup = setTimeout(() => this.pollInBackground(), 2_000);
    this.startup.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.startup) clearTimeout(this.startup);
    this.timer = undefined;
    this.startup = undefined;
  }

  /** Repositories that are failing now, with the next attempt. */
  health(): GitHubIssuePollHealth[] {
    return [...this.failures.values()].map((item) => item.health);
  }

  private warnUnreachable(): void {
    const current = new Map(
      (this.options.unreachable?.() ?? []).map((item) => [
        JSON.stringify([item.workspaceId, item.repositoryName.toLowerCase()]),
        item,
      ]),
    );
    for (const key of this.warnedUnreachable) if (!current.has(key)) this.warnedUnreachable.delete(key);
    for (const [key, item] of current) {
      if (this.warnedUnreachable.has(key)) continue;
      this.warnedUnreachable.add(key);
      this.options.warn(item.message, {
        workspaceId: item.workspaceId,
        profileId: item.profileId,
        repository: item.repositoryName,
      });
    }
  }

  /** Timer entry point: a failure here must not become an unhandled rejection that stops nothing and says nothing. */
  private pollInBackground(): void {
    this.pollDue().catch((error: unknown) => {
      this.options.warn("GitHub issue polling tick failed", {
        err: error instanceof Error ? error.message : String(error),
      });
    });
  }

  /** Poll every target that is due. Overlapping calls are ignored. */
  async pollDue(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const targets = this.options.targets();
      const active = new Set(targets.map(targetKey));
      this.warnUnreachable();
      let healthChanged = false;
      for (const key of [...this.nextDueAt.keys()]) {
        if (!active.has(key)) {
          this.nextDueAt.delete(key);
          if (this.failures.delete(key)) healthChanged = true;
        }
      }
      if (healthChanged) this.options.onHealthChange?.();
      await this.options.cursors
        .retain(active)
        .catch((error: unknown) =>
          this.options.warn("GitHub issue cursor cleanup failed", { err: (error as Error).message }),
        );
      for (const target of targets) {
        const key = targetKey(target);
        if ((this.nextDueAt.get(key) ?? 0) > this.now()) continue;
        await this.pollTarget(target, key);
      }
    } finally {
      this.running = false;
    }
  }

  private async pollTarget(target: GitHubIssuePollTarget, key: string): Promise<void> {
    const [owner, repo] = target.repositoryName.split("/");
    let intervalMs = 60_000;
    try {
      const resolved = this.options.resolve(target);
      if (!resolved) {
        this.nextDueAt.set(key, this.now() + intervalMs);
        return;
      }
      intervalMs = resolved.intervalMs;
      const cursor = await this.options.cursors.get(key);
      const result = await pollGitHubIssueActivity(
        resolved.feed,
        cursor,
        {
          host: resolved.host,
          profileId: target.profileId,
          connectionId: target.connectionId,
          repositoryName: `${owner}/${repo}`,
        },
        new Date(this.now()),
      );
      for (const event of result.events) this.options.publish(event);
      await this.options.cursors.set(key, result.cursor);
      if (this.failures.delete(key)) {
        this.options.info?.("GitHub issue polling recovered", {
          repository: target.repositoryName,
          connectionId: target.connectionId,
          profileId: target.profileId,
        });
        this.options.onHealthChange?.();
      }
      const truncated = [...(resolved.feed.truncated ?? []), ...(result.skippedComments ? ["comment-lookups"] : [])];
      if (truncated.length)
        this.options.info?.("GitHub issue polling dropped part of a busy window", {
          repository: target.repositoryName,
          connectionId: target.connectionId,
          profileId: target.profileId,
          lists: truncated,
          skippedComments: result.skippedComments,
        });
      if (!cursor)
        this.options.info?.("GitHub issue polling baseline established", { repository: target.repositoryName });
      this.nextDueAt.set(key, this.now() + intervalMs);
    } catch (error) {
      const previous = this.failures.get(key);
      const count = (previous?.count ?? 0) + 1;
      const message = error instanceof Error ? error.message : String(error);
      const cooldown = error instanceof GitHubHttpError && error.cooldown ? error.retryAt - this.now() : 0;
      const nextRetryAt =
        this.now() + Math.max(cooldown, Math.min(intervalMs * 2 ** Math.min(count, 6), MAX_BACKOFF_MS));
      const userMessage = describePollFailure(error, target.repositoryName);
      this.failures.set(key, {
        count,
        message,
        health: {
          ...target,
          message: userMessage,
          failingSince: previous?.health.failingSince ?? this.now(),
          nextRetryAt,
        },
      });
      // Log the first failure and any change of cause, not every retry.
      if (!previous || previous.message !== message)
        this.options.warn("GitHub issue polling failed", {
          repository: target.repositoryName,
          connectionId: target.connectionId,
          profileId: target.profileId,
          ...(error instanceof GitHubHttpError ? { status: error.status } : {}),
          err: message,
          count,
        });
      this.nextDueAt.set(key, nextRetryAt);
      this.options.onHealthChange?.();
    }
  }
}
