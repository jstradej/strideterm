import { randomUUID } from "node:crypto";
import type { AutomationState } from "../../shared/automation.js";
import { isRepositoryIssueEventKind, type AutomationEvent } from "../../shared/automation-events.js";
import { reviewProviderInfo } from "../../shared/review-providers.js";
import type { AutomationJournal } from "./automation-journal.js";

export interface EventAutomation {
  workspaceId: string;
  profileId: string;
  automation: AutomationState;
}

export function automationEventSubject(event: AutomationEvent): string | null {
  if ((event.source === "gitlab" || event.source === "gitea") && event.pr) {
    return `pr:${event.source}:${encodeURIComponent(event.connectionId)}:${event.pr.repositoryName.toLowerCase()}:${event.pr.pullRequestNumber}`;
  }
  if (event.pr) return `pr:${event.source}:${event.pr.repositoryName.toLowerCase()}:${event.pr.pullRequestNumber}`;
  if (event.issue) {
    const repository = event.issue.repositoryName.toLowerCase();
    if (event.source === "gitlab")
      return `issue:gitlab:${encodeURIComponent(event.connectionId)}:${repository}:${event.issue.number}`;
    if (event.source === "github" || event.source === "gitea")
      return `issue:${event.source}:${event.issue.host.toLowerCase()}/${repository}:${event.issue.number}`;
    return null;
  }
  if (event.jira) return `jira:${event.connectionId}:${event.jira.issueId}`;
  return null;
}

/** A subject for people: "owner/repo #42" for pull requests and issues, the issue key for Jira. */
export function automationSubjectLabel(subject: string, events: readonly unknown[]): string {
  const event = events[0] as Partial<AutomationEvent> | undefined;
  if (event?.pr) {
    const prefix = reviewProviderInfo(event.source)?.prIdPrefix ?? "#";
    return `${event.pr.repositoryName} ${prefix}${event.pr.pullRequestNumber}`;
  }
  if (event?.issue) return `${event.issue.repositoryName} #${event.issue.number}`;
  if (event?.jira?.issueKey) return event.jira.issueKey;
  const pr = /^pr:([^:]+):(.+):(\d+)$/u.exec(subject);
  if (pr) {
    const [, provider, scope, number] = pr;
    const prefix = reviewProviderInfo(provider)?.prIdPrefix ?? "#";
    let repository = scope;
    if (provider === "gitlab" || provider === "gitea") repository = scope.slice(scope.indexOf(":") + 1);
    return `${repository} ${prefix}${number}`;
  }
  const issue = /^issue:(?:(?:github|gitea):[^/]+\/|gitlab:[^:]+:)(.+):(\d+)$/u.exec(subject);
  if (issue) return `${issue[1]} #${issue[2]}`;
  return subject.startsWith("jira:") ? "Jira issue" : subject;
}

/** Preserve persisted cooldowns for events written before Jira and GitLab subjects included their connection. */
function legacyAutomationEventSubject(event: AutomationEvent): string | null {
  if (event.source === "gitlab" && event.pr) {
    return `pr:gitlab:${event.pr.repositoryName.toLowerCase()}:${event.pr.pullRequestNumber}`;
  }
  return event.jira ? `jira:${event.jira.issueId}` : null;
}

/** An absent role keeps the original meaning: the user's own PRs and PRs they review, not observed ones. */
export function matchesAutomationRole(
  triggerRole: "author" | "reviewer" | "observer" | "any" | undefined,
  role: "author" | "reviewer" | "observer" | undefined,
): boolean {
  if (!role) return false;
  if (triggerRole === "any") return true;
  if (!triggerRole) return role === "author" || role === "reviewer";
  return triggerRole === role;
}

/** GitHub and GitLab use case-insensitive paths; Azure DevOps keeps exact names. */
export function matchesAutomationRepository(
  source: AutomationEvent["source"],
  repositories: readonly string[],
  repositoryName: string,
): boolean {
  if (reviewProviderInfo(source)?.repoPathCaseSensitive !== false) return repositories.includes(repositoryName);
  const wanted = repositoryName.toLowerCase();
  return repositories.some((repository) => repository.toLowerCase() === wanted);
}

function matchesIssueLabels(trigger: { labels?: string[] }, event: AutomationEvent): boolean {
  if (!trigger.labels?.length) return true;
  const wanted = new Set(trigger.labels.map((label) => label.toLowerCase()));
  const issue = event.issue;
  if (!issue) return false;
  if (event.kind === "issue-labeled") return Boolean(issue.label && wanted.has(issue.label.toLowerCase()));
  return issue.labels.some((label) => wanted.has(label.toLowerCase()));
}

export function matchesAutomationEvent(rule: EventAutomation, event: AutomationEvent): boolean {
  const definition = rule.automation;
  const trigger = definition.trigger;
  if (!definition.enabled || trigger.type !== "event" || !definition.enabledAt) return false;
  if (event.profileId !== rule.profileId || event.source !== trigger.source || !trigger.kinds.includes(event.kind))
    return false;
  const detected = Date.parse(event.detectedAt);
  if (!Number.isFinite(detected) || detected < Date.parse(definition.enabledAt)) return false;
  if (trigger.connectionId && trigger.connectionId !== event.connectionId) return false;
  const repositoryName = event.pr?.repositoryName ?? event.issue?.repositoryName;
  if (
    trigger.repositories?.length &&
    (!repositoryName || !matchesAutomationRepository(event.source, trigger.repositories, repositoryName))
  )
    return false;
  // Issue kinds need an issue payload and an explicit repository (this bounds polling); PR kinds never carry one.
  const issueEvent = isRepositoryIssueEventKind(event.kind);
  if (issueEvent !== Boolean(event.issue)) return false;
  if (issueEvent && !trigger.repositories?.length) return false;
  if (issueEvent && !matchesIssueLabels(trigger, event)) return false;
  if (event.pr ? !matchesAutomationRole(trigger.role, event.pr.role) : trigger.role) return false;
  if (
    trigger.targetBranches?.length &&
    (!event.pr?.targetBranch ||
      !trigger.targetBranches.some(
        (branch) => branch.replace(/^refs\/heads\//u, "") === event.pr!.targetBranch!.replace(/^refs\/heads\//u, ""),
      ))
  )
    return false;
  if (trigger.jiraQueryId && trigger.jiraQueryId !== event.jira?.queryId) return false;
  return automationEventSubject(event) !== null;
}

/** Queue matching events durably. The runner claims and removes a pending entry atomically with creating a run. */
export class AutomationEventRouter {
  constructor(
    private readonly journal: AutomationJournal,
    private readonly ready: (workspaceId: string) => void,
    private readonly isCurrent: (rule: EventAutomation) => boolean = () => true,
  ) {}

  async route(rule: EventAutomation, event: AutomationEvent, ownPollIntervalMs: number): Promise<void> {
    rule = structuredClone(rule);
    if (!matchesAutomationEvent(rule, event)) return;
    const subject = automationEventSubject(event)!;
    const legacySubject = legacyAutomationEventSubject(event);
    const sameSubject = (value: string | undefined) =>
      value === subject || (legacySubject !== null && value === legacySubject);
    // Construct a fresh object so future source extensions cannot accidentally copy comment or issue bodies.
    const metadata: AutomationEvent = {
      id: event.id,
      detectedAt: event.detectedAt,
      source: event.source,
      kind: event.kind,
      profileId: event.profileId,
      connectionId: event.connectionId,
      ...(event.pr
        ? {
            pr: {
              prKey: event.pr.prKey,
              repositoryName: event.pr.repositoryName,
              pullRequestNumber: event.pr.pullRequestNumber,
              title: event.pr.title,
              webUrl: event.pr.webUrl,
              headSha: event.pr.headSha,
              role: event.pr.role,
              targetBranch: event.pr.targetBranch,
              draft: event.pr.draft,
            },
          }
        : {}),
      ...(event.issue
        ? {
            issue: {
              host: event.issue.host,
              repositoryName: event.issue.repositoryName,
              number: event.issue.number,
              title: event.issue.title,
              webUrl: event.issue.webUrl,
              labels: [...event.issue.labels],
              state: event.issue.state,
              ...(event.issue.actor ? { actor: event.issue.actor } : {}),
              ...(event.issue.label ? { label: event.issue.label } : {}),
              ...(event.issue.assignee ? { assignee: event.issue.assignee } : {}),
            },
          }
        : {}),
      ...(event.jira
        ? { jira: { issueId: event.jira.issueId, issueKey: event.jira.issueKey, queryId: event.jira.queryId } }
        : {}),
      ...(event.check
        ? { check: { checkId: event.check.checkId, name: event.check.name, result: event.check.result } }
        : {}),
    };
    const enqueued = await this.journal.update(rule.workspaceId, (state) => {
      if (!this.isCurrent(rule)) return false;
      if (state.seenEventIds.includes(event.id)) return false;
      state.seenEventIds.push(event.id);
      const at = Date.parse(event.detectedAt);
      const ownWindow = state.runs.some(
        (run) =>
          sameSubject(run.subject) &&
          run.state !== "skipped" &&
          at >= Date.parse(run.startedAt) &&
          (!run.finishedAt || at <= Date.parse(run.finishedAt) + ownPollIntervalMs),
      );
      const previous = state.runs
        .filter((run) => sameSubject(run.subject) && run.state !== "skipped" && Date.parse(run.startedAt) <= at)
        .at(-1);
      const inCooldown =
        previous && at - Date.parse(previous.startedAt) < rule.automation.policy.subjectCooldownMinutes * 60_000;
      const pending = state.pendingEvents.find((item) => sameSubject(item.subject));
      const reason =
        ownWindow || inCooldown ? "cooldown" : !pending && state.pendingEvents.length >= 20 ? "queue-full" : null;
      if (reason) {
        state.runs.push({
          runId: randomUUID(),
          trigger: { type: "event", eventIds: [event.id] },
          subject,
          state: "skipped",
          reason,
          startedAt: event.detectedAt,
          finishedAt: event.detectedAt,
        });
        return false;
      }
      if (pending) pending.events.push(metadata);
      else state.pendingEvents.push({ subject, events: [metadata] });
      return true;
    });
    if (enqueued) this.ready(rule.workspaceId);
  }
}

/** Advance through skipped subjects; an active run or a retained busy subject waits for a later drain. */
export async function drainAutomationEventQueue(
  journal: AutomationJournal,
  runner: { fire(workspaceId: string, trigger: { type: "event" }, subject: string): Promise<string> },
  workspaceId: string,
  error: (workspaceId: string, cause: unknown) => void,
): Promise<void> {
  while (true) {
    const pending = (await journal.read(workspaceId)).pendingEvents[0];
    if (!pending) return;
    try {
      await runner.fire(workspaceId, { type: "event" }, pending.subject);
    } catch (cause) {
      if (!(cause instanceof Error && cause.message.includes("remains queued"))) error(workspaceId, cause);
      return;
    }
    const after = await journal.read(workspaceId);
    if (
      after.pendingEvents[0]?.subject === pending.subject ||
      after.runs.some((run) => ["starting", "running", "awaiting-user"].includes(run.state))
    )
      return;
  }
}
