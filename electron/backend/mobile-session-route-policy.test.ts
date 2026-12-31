import { describe, expect, test } from "vitest";
import {
  MOBILE_DENIED_PREFIXES,
  MOBILE_GET_DETAIL_ROUTES,
  MOBILE_NON_POST_ROUTES,
  MOBILE_PROBE_ROUTES,
  MOBILE_REQUIRED_CAPABILITIES,
  classifyMobileRoute,
  evaluateMobileRoute,
  type MobileRouteClass,
  type MobileRouteInput,
} from "./mobile-session-route-policy.js";
import { readSourceFamily } from "../../test/helpers/source-family.js";

const PROFILE = "home";
const WORKSPACES: Record<string, string> = { "ws-home": "home", "ws-work": "work" };
const CONNECTIONS: Record<string, string> = {
  "az-home": "home",
  "az-work": "work",
  "jira-home": "home",
  "jira-work": "work",
  "gl-home": "home",
  "gl-work": "work",
};

function decide(pathname: string, body: Record<string, unknown> = {}, capabilities: string[] = []) {
  const input: MobileRouteInput = {
    pathname,
    body,
    capabilities,
    profileId: PROFILE,
    workspaceProfile: (id) => WORKSPACES[id],
    connectionProfile: (id) => CONNECTIONS[id],
  };
  return evaluateMobileRoute(input);
}

/**
 * Every `"/api/..."` literal in remote-server.ts, and what a mobile session gets for it.
 * A route added to the server without a line here fails the completeness test below:
 * it has to be placed on purpose, never inherited.
 *   deny       never available to a mobile session
 *   own-check  carries its own authorization (the session itself, not a target in the body)
 *   guarded    allowed, with the blanket profile guard over the targets its body names
 */
const MOBILE_ROUTE_CLASSIFICATION: Record<string, MobileRouteClass> = {
  "/api/jira/ensure-workspace": "guarded",
  "/api/jira/connections": "own-check",
  "/api/jira/polling/nudge": "own-check",
  "/api/jira/my-issues": "own-check",
  "/api/jira/queries": "guarded",
  "/api/jira/own-issues-query": "guarded",
  "/api/jira/own-identity/verify": "guarded",
  "/api/jira/own-identity/set": "deny",
  "/api/jira/recent-searches": "guarded",
  "/api/jira/recent-searches/remember": "guarded",
  "/api/jira/recent-issues": "guarded",
  "/api/jira/recent-issues/viewed": "guarded",
  "/api/jira/workspace-views/get": "guarded",
  "/api/jira/workspace-views/save": "guarded",
  "/api/jira/workspace-project-scope/get": "guarded",
  "/api/jira/workspace-project-scope/set": "guarded",
  "/api/jira/workspace-views/rename": "guarded",
  "/api/jira/workspace-views/reorder": "guarded",
  "/api/jira/workspace-views/remove": "guarded",
  "/api/jira/workspace-views/active": "guarded",
  "/api/jira/workspace-views/refresh": "guarded",
  "/api/jira/board-view": "guarded",
  "/api/jira/board-quick-filters": "guarded",
  "/api/jira/boards": "guarded",
  "/api/jira/projects": "guarded",
  "/api/jira/boards/search": "guarded",
  "/api/jira/attachment/content": "guarded",
  "/api/jira/comments": "guarded",
  "/api/jira/issue": "guarded",
  "/api/jira/search": "guarded",
  "/api/jira/users/search": "guarded",
  "/api/jira/transitions": "guarded",
  "/api/jira/write/preview": "guarded",
  "/api/jira/write/execute": "guarded",
  "/api/jira/write/history": "guarded",
  "/api/jira/write/reconcile": "guarded",
  "/api/ssh/capabilities": "own-check",
  "/api/azure/delete-connection": "deny",
  "/api/azure/save-connection": "deny",
  "/api/azure/verify-connection": "deny",
  "/api/claude-hook/configure": "deny",
  "/api/claude-hook/remove": "deny",
  "/api/claude-hook/status": "guarded",
  "/api/claude-hook/test": "deny",
  "/api/codex-hook/configure": "deny",
  "/api/codex-hook/remove": "deny",
  "/api/codex-hook/status": "guarded",
  "/api/codex-hook/test": "deny",
  "/api/copilot-hook/configure": "deny",
  "/api/copilot-hook/remove": "deny",
  "/api/copilot-hook/status": "guarded",
  "/api/copilot-hook/test": "deny",
  "/api/docker/action": "guarded",
  "/api/docker/builder/prune": "deny",
  "/api/docker/compose-action": "guarded",
  "/api/docker/image/prune": "deny",
  "/api/docker/image/pull": "deny",
  "/api/docker/image/remove": "deny",
  "/api/docker/network/prune": "deny",
  "/api/docker/network/remove": "deny",
  "/api/docker/open-lazydocker": "deny",
  "/api/docker/open-session": "deny",
  "/api/docker/shell/close": "deny",
  "/api/docker/shell/open": "deny",
  "/api/docker/volume/prune": "deny",
  "/api/docker/volume/remove": "deny",
  "/api/file/copy": "guarded",
  "/api/file/create-file": "guarded",
  "/api/file/delete": "guarded",
  "/api/file/git-ignore": "guarded",
  "/api/file/move": "guarded",
  "/api/file/rename": "guarded",
  "/api/file/upload": "guarded",
  "/api/file/write": "guarded",
  "/api/ssh-file/realpath": "guarded",
  "/api/ssh-file/list": "guarded",
  "/api/ssh-file/mkdir": "guarded",
  "/api/ssh-file/rename": "guarded",
  "/api/ssh-file/delete": "guarded",
  "/api/ssh-file/upload": "guarded",
  "/api/ssh-file/download": "guarded",
  "/api/ssh-file/transfer-cancel": "guarded",
  "/api/gemini-hook/configure": "deny",
  "/api/gemini-hook/remove": "deny",
  "/api/gemini-hook/status": "guarded",
  "/api/gemini-hook/test": "deny",
  "/api/github/delete-connection": "deny",
  "/api/github/save-connection": "deny",
  "/api/github/verify-connection": "deny",
  "/api/gitlab/delete-connection": "deny",
  "/api/gitlab/save-connection": "deny",
  "/api/gitlab/verify-connection": "deny",
  "/api/opencode-hook/configure": "deny",
  "/api/opencode-hook/remove": "deny",
  "/api/opencode-hook/status": "guarded",
  "/api/opencode-hook/test": "deny",
  "/api/profile/delete": "deny",
  "/api/profile/save": "deny",
  "/api/remote/token/regenerate": "deny",
  "/api/session/activate": "deny",
  "/api/session/activate-in-window": "deny",
  "/api/settings/update": "guarded",
  "/api/task/reject-verdict": "guarded",
  "/api/task/resend-instruction": "guarded",
  "/api/telegram/delete-connection": "deny",
  "/api/telegram/detect-chats": "deny",
  "/api/telegram/refresh": "deny",
  "/api/telegram/preferences": "deny",
  "/api/telegram/save-connection": "deny",
  "/api/telegram/verify-connection": "deny",
  "/api/terminal/restart": "guarded",
  "/api/tunnel/create": "deny",
  "/api/tunnel/refresh": "deny",
  "/api/tunnel/stop": "deny",
  "/api/approvals/audit-log": "own-check",
  "/api/approvals/audit-log/stats": "own-check",
  "/api/agent-usage/read": "guarded",
  "/api/attachment/delete": "own-check",
  "/api/attachment/read": "deny",
  "/api/attachment/upload/begin": "deny",
  "/api/attachment/upload/cancel": "deny",
  "/api/attachment/upload/chunk": "deny",
  "/api/attachment/upload/finish": "deny",
  "/api/attachment/list": "own-check",
  "/api/mobile/attachments": "own-check",
  "/api/mobile/session/bootstrap": "own-check",
  "/api/mobile/workspaces/": "own-check",
  "/api/mobile/workspaces/create": "own-check",
  "/api/mobile/workspaces/directories/create": "own-check",
  "/api/mobile/workspaces/directories/list": "own-check",
  "/api/mobile/workspaces/scratchpads/create": "own-check",
  "/api/mobile/workspaces/scratchpads/discard": "own-check",
  "/api/mobile/workspaces/scratchpads/keep": "own-check",
  "/api/mobile/workspaces/scratchpads/list": "own-check",
  "/api/remote-client/": "own-check",
  "/api/remote-client/profile/activate": "own-check",
  "/api/remote-client/session/activate": "own-check",
  "/api/remote-client/target/activate": "own-check",
  "/api/remote-client/workspace/activate": "own-check",
  "/api/state": "own-check",
  "/api/": "guarded",
  "/api/attention/clear-all": "guarded",
  "/api/attention/clear-session": "guarded",
  "/api/attention/sync": "guarded",
  "/api/azure/audit-log/query": "guarded",
  "/api/azure/audit-log/stats": "guarded",
  "/api/azure/create-pull-request": "guarded",
  "/api/azure/inbox": "guarded",
  "/api/azure/list-remote-branches": "guarded",
  "/api/agent-handoff/options": "guarded",
  "/api/agent-handoff/start": "guarded",
  "/api/azure/pipelines/agent-start": "guarded",
  "/api/issue/development/batch": "guarded",
  "/api/issue/development/start": "guarded",
  "/api/jira/development/start": "guarded",
  "/api/azure/pipelines/build-log": "guarded",
  "/api/azure/pipelines/cancel": "guarded",
  "/api/azure/pipelines/commits": "guarded",
  "/api/azure/pipelines/list": "guarded",
  "/api/azure/pipelines/refs": "guarded",
  "/api/azure/pipelines/run": "guarded",
  "/api/azure/pipelines/run-detail": "guarded",
  "/api/azure/pipelines/run-parameters": "guarded",
  "/api/azure/pipelines/run-seed": "guarded",
  "/api/azure/pipelines/run-status": "guarded",
  "/api/azure/pipelines/runs": "guarded",
  "/api/azure/pull-request-detail": "guarded",
  "/api/azure/pull-request/comment": "guarded",
  "/api/azure/pull-request/open": "guarded",
  "/api/azure/pull-request/seen": "guarded",
  "/api/azure/pull-request/thread-status": "guarded",
  "/api/azure/pull-request/vote": "guarded",
  "/api/azure/quickfix/create": "guarded",
  "/api/azure/quickfix/list-branches": "guarded",
  "/api/azure/quickfix/list-projects": "guarded",
  "/api/azure/quickfix/list-repositories": "guarded",
  "/api/azure/refresh": "guarded",
  "/api/azure/rerun-check": "guarded",
  "/api/azure/workspace/cleanup-closed-prs": "guarded",
  "/api/check-command": "guarded",
  "/api/docker/detail": "guarded",
  "/api/docker/image/inspect": "guarded",
  "/api/docker/inspect": "guarded",
  "/api/docker/logs/close": "guarded",
  "/api/docker/logs/open": "guarded",
  "/api/docker/logs/update": "guarded",
  "/api/docker/network/inspect": "guarded",
  "/api/docker/refresh": "guarded",
  "/api/docker/stats": "guarded",
  "/api/docker/system/df": "guarded",
  "/api/docker/top": "guarded",
  "/api/docker/volume/inspect": "guarded",
  "/api/docker/volume/list": "guarded",
  "/api/docker/volume/read": "guarded",
  "/api/file/clipboard-copy": "guarded",
  "/api/file/create-dir": "guarded",
  "/api/file/commit-diff": "guarded",
  "/api/file/commit-files": "guarded",
  "/api/file/git-diff": "guarded",
  "/api/file/git-refs": "guarded",
  "/api/file/git-status": "guarded",
  "/api/file/search": "guarded",
  "/api/file/info": "guarded",
  "/api/file/list": "guarded",
  "/api/file/open-in-editor": "guarded",
  "/api/file/open-in-explorer": "guarded",
  "/api/file/preview": "guarded",
  "/api/file/read": "guarded",
  "/api/file/read-chunk": "guarded",
  "/api/file/tree": "guarded",
  "/api/fs/probe-directory": "guarded",
  "/api/git/abort": "guarded",
  "/api/git/checkout-branch": "guarded",
  "/api/git/checkout-remote-branch": "guarded",
  "/api/git/cherry-pick": "guarded",
  "/api/git/commit-all": "guarded",
  "/api/git/commit-diff": "guarded",
  "/api/git/commit-info": "guarded",
  "/api/git/unmerged-worktrees": "guarded",
  "/api/git/worktree-plan": "guarded",
  "/api/git/worktree-statuses": "guarded",
  "/api/git/worktree-integrate": "guarded",
  "/api/git/task-result": "guarded",
  "/api/git/compare-branch": "guarded",
  "/api/git/conflict-detail": "guarded",
  "/api/git/continue": "guarded",
  "/api/git/create-branch": "guarded",
  "/api/git/create-tag": "guarded",
  "/api/git/create-worktree": "guarded",
  "/api/git/preview-worktree-path": "guarded",
  "/api/git/delete-branch": "guarded",
  "/api/git/delete-remote-branch": "guarded",
  "/api/git/delete-remote-tag": "guarded",
  "/api/git/delete-tag": "guarded",
  "/api/git/diff-preview": "guarded",
  "/api/git/fetch": "guarded",
  "/api/git/force-push-with-lease": "guarded",
  "/api/git/list-branches": "guarded",
  "/api/git/list-conflicts": "guarded",
  "/api/git/list-tags": "guarded",
  "/api/git/log-graph": "guarded",
  "/api/git/log-page": "guarded",
  "/api/git/merge-into-base": "guarded",
  "/api/git/merge-into-current": "guarded",
  "/api/git/open-lazygit": "guarded",
  "/api/git/pull": "guarded",
  "/api/git/push": "guarded",
  "/api/git/push-all-tags": "guarded",
  "/api/git/push-tag": "guarded",
  "/api/git/rebase-onto": "guarded",
  "/api/git/refresh": "guarded",
  "/api/git/remove-worktree": "guarded",
  "/api/git/rename-branch": "guarded",
  "/api/git/resolve-conflict": "guarded",
  "/api/git/skip": "guarded",
  "/api/git/squash-commits": "guarded",
  "/api/git/stash": "guarded",
  "/api/git/stash-apply": "guarded",
  "/api/git/stash-branch": "guarded",
  "/api/git/stash-drop": "guarded",
  "/api/git/stash-export": "guarded",
  "/api/git/stash-file-diff": "guarded",
  "/api/git/stash-files": "guarded",
  "/api/git/stash-import": "guarded",
  "/api/git/stash-list": "guarded",
  "/api/git/stash-pop": "guarded",
  "/api/git/stage-file": "guarded",
  "/api/git/stage-hunk": "guarded",
  "/api/git/unstage-file": "guarded",
  "/api/git/commit-staged": "guarded",
  "/api/git/unresolve-conflict": "guarded",
  "/api/git/workspace-detail": "guarded",
  "/api/git/interest": "guarded",
  "/api/github/audit-log/query": "guarded",
  "/api/github/audit-log/stats": "guarded",
  "/api/github/create-pull-request": "guarded",
  "/api/github/inbox": "guarded",
  "/api/github/list-remote-branches": "guarded",
  "/api/github/pull-request-detail": "guarded",
  "/api/github/pull-request/comment": "guarded",
  "/api/github/pull-request/open": "guarded",
  "/api/github/pull-request/review": "guarded",
  "/api/github/pull-request/seen": "guarded",
  "/api/github/quickfix/create": "guarded",
  "/api/github/quickfix/list-branches": "guarded",
  "/api/github/quickfix/list-repos": "guarded",
  "/api/github/refresh": "guarded",
  "/api/github/rerun-check": "guarded",
  "/api/git/provider-for-remote": "guarded",
  "/api/gitlab/audit-log/query": "guarded",
  "/api/gitlab/audit-log/stats": "guarded",
  "/api/gitlab/cancel-check": "guarded",
  "/api/gitlab/create-pull-request": "guarded",
  "/api/gitea/inbox": "guarded",
  "/api/gitea/pull-request-detail": "guarded",
  "/api/gitea/request": "guarded",
  "/api/gitlab/inbox": "guarded",
  "/api/gitlab/job-log": "guarded",
  "/api/gitlab/list-remote-branches": "guarded",
  "/api/gitlab/pull-request-detail": "guarded",
  "/api/gitlab/pull-request/comment": "guarded",
  "/api/gitlab/pull-request/open": "guarded",
  "/api/gitlab/pull-request/open-by-reference": "guarded",
  "/api/gitlab/pull-request-search": "guarded",
  "/api/gitlab/pull-request-lookup": "guarded",
  "/api/gitlab/pull-request/review-decision": "guarded",
  "/api/gitlab/pull-request/seen": "guarded",
  "/api/gitlab/pull-request/thread-status": "guarded",
  "/api/gitlab/quickfix/create": "guarded",
  "/api/gitlab/quickfix/list-branches": "guarded",
  "/api/gitlab/quickfix/list-repos": "guarded",
  "/api/gitlab/refresh": "guarded",
  "/api/gitlab/rerun-check": "guarded",
  "/api/gitlab/project-pipelines/projects": "guarded",
  "/api/gitlab/project-pipelines/list": "guarded",
  "/api/gitlab/project-pipelines/detail": "guarded",
  "/api/gitlab/project-pipelines/refs": "guarded",
  "/api/gitlab/project-pipelines/job-log": "guarded",
  "/api/gitlab/issues/projects": "guarded",
  "/api/gitlab/issues/assignees": "guarded",
  "/api/gitlab/issues/search": "guarded",
  "/api/gitlab/issues/detail": "guarded",
  "/api/gitlab/issues/comment": "guarded",
  "/api/gitlab/issues/create": "guarded",
  "/api/github/file-viewed": "guarded",
  "/api/github/comment-reaction": "guarded",
  "/api/github/review-thread-resolution": "guarded",
  "/api/github/actions-job-log": "guarded",
  "/api/github/check-detail": "guarded",
  "/api/github/issue-search": "guarded",
  "/api/github/issue-filter-options": "guarded",
  "/api/github/issues/comment": "guarded",
  "/api/github/issues/create": "guarded",
  "/api/github/issues/update": "guarded",
  "/api/github/issues/status": "guarded",
  "/api/github/actions-command": "guarded",
  "/api/github/pull-requests/labels": "guarded",
  "/api/github/pull-requests/assignees": "guarded",
  "/api/github/pull-requests/request-reviewer": "guarded",
  "/api/github/pull-requests/follow": "guarded",
  "/api/gitlab/issues/update": "guarded",
  "/api/gitlab/issues/status": "guarded",
  "/api/gitlab/project-pipelines/run": "guarded",
  "/api/gitlab/project-pipelines/retry": "guarded",
  "/api/gitlab/project-pipelines/cancel": "guarded",
  "/api/gitlab/merge-requests/follow": "guarded",
  "/api/github/issue-attachment": "guarded",
  "/api/github/project-board": "guarded",
  "/api/github/pull-request-lookup": "guarded",
  "/api/github/workspace-pull-request": "guarded",
  "/api/github/pull-request-template": "guarded",
  "/api/github/pull-request-search": "guarded",
  "/api/github/actions-catalog": "guarded",
  "/api/github/review-history": "guarded",
  "/api/gitlab/review-history": "guarded",
  "/api/github/closed-pull-requests": "guarded",
  "/api/project/activate": "guarded",
  "/api/project/delete": "guarded",
  "/api/project/reorder": "guarded",
  "/api/project/save": "guarded",
  "/api/review-bridge/agent-prompt/reset": "guarded",
  "/api/review-bridge/agent-prompts": "guarded",
  "/api/review-bridge/comment/delete": "guarded",
  "/api/review-bridge/comment/reply-with-changes": "guarded",
  "/api/review-bridge/draft-comment/create": "guarded",
  "/api/review-bridge/draft/delete": "guarded",
  "/api/review-bridge/draft/queue": "guarded",
  "/api/review-bridge/draft/save": "guarded",
  "/api/review-bridge/pull-request": "guarded",
  "/api/review-git/start": "guarded",
  "/api/review-pr-action/confirm": "guarded",
  "/api/review-pr-action/prepare": "guarded",
  "/api/review/start": "guarded",
  "/api/review/trust-folder": "guarded",
  "/api/review/agent-prepare": "guarded",
  "/api/review/agent-prepare/stop": "guarded",
  "/api/review-bridge/pull-request/sync": "guarded",
  "/api/ssh/auth/answer": "guarded",
  "/api/ssh/auth/cancel": "guarded",
  "/api/ssh/certs/delete": "guarded",
  "/api/ssh/certs/import": "guarded",
  "/api/ssh/certs/list": "guarded",
  "/api/ssh/config/import": "guarded",
  "/api/ssh/config/preview": "guarded",
  "/api/sidebar-notes/installation/get": "guarded",
  "/api/sidebar-notes/installation/save": "guarded",
  "/api/sidebar-notes/installation/undo": "guarded",
  "/api/sidebar-notes/list": "guarded",
  "/api/sidebar-notes/save": "guarded",
  "/api/sidebar-notes/undo": "guarded",
  "/api/sidebar-notes/delete": "guarded",
  "/api/sidebar-notes/set-color": "guarded",
  "/api/ssh/host-key/accept": "guarded",
  "/api/ssh/host-key/reject": "guarded",
  "/api/ssh/hosts/create": "guarded",
  "/api/ssh/hosts/delete": "guarded",
  "/api/ssh/hosts/duplicate": "guarded",
  "/api/ssh/hosts/list": "guarded",
  "/api/ssh/hosts/test": "guarded",
  "/api/ssh/hosts/update": "guarded",
  "/api/ssh/keys/delete": "guarded",
  "/api/ssh/keys/generate": "guarded",
  "/api/ssh/keys/import": "guarded",
  "/api/ssh/keys/list": "guarded",
  "/api/ssh/keys/rename": "guarded",
  "/api/ssh/keys/transfer/start": "guarded",
  "/api/ssh/keys/transfer/stop": "guarded",
  "/api/ssh/known-hosts/import": "guarded",
  "/api/task-recovery/resolve": "guarded",
  "/api/task/answer-companion": "guarded",
  "/api/task/check-git-repo": "guarded",
  "/api/task/check-providers": "guarded",
  "/api/automation/create": "guarded",
  "/api/automation/update": "guarded",
  "/api/automation/set-enabled": "guarded",
  "/api/automation/run-now": "guarded",
  "/api/automation/stop-run": "guarded",
  "/api/automation/runs": "guarded",
  "/api/automation/delete-runs": "guarded",
  "/api/automation/run-result": "guarded",
  "/api/automation/set-paused": "guarded",
  "/api/task/create": "guarded",
  "/api/task/create-companion": "guarded",
  "/api/task/pause": "guarded",
  "/api/task/recheck-claude": "guarded",
  "/api/task/reset": "guarded",
  "/api/task/resume": "guarded",
  "/api/task/start": "guarded",
  "/api/task/status": "guarded",
  "/api/task/stop": "guarded",
  "/api/task/update-settings": "guarded",
  "/api/task/update-description": "guarded",
  "/api/terminal/replay": "guarded",
  "/api/workspace-grid/disable": "guarded",
  "/api/workspace-grid/enable": "guarded",
  "/api/workspace-grid/set-cell": "guarded",
  "/api/workspace-grid/set-layout": "guarded",
  "/api/workspace-grid/swap-cells": "guarded",
  "/api/workspace/activate": "guarded",
  "/api/workspace/delete": "guarded",
  "/api/workspace/reorder": "guarded",
  "/api/workspace/save": "guarded",
  "/api/workspace/set-ui-state": "guarded",
};

describe("mobile session route policy", () => {
  test("Jira inbox creation requires the paired device's remote web session grant", () => {
    const route = "/api/jira/ensure-workspace";
    expect(decide(route)).toMatchObject({ allow: false, reason: "capability-missing" });
    expect(decide(route, { profileId: "work" }, ["remote.webSession"])).toMatchObject({
      allow: false,
      reason: "target-outside-profile",
    });
    expect(decide(route, {}, ["remote.webSession"])).toEqual({ allow: true });
    expect(decide("/api/jira/own-identity/set").allow).toBe(false);
  });

  test("Jira writes guard the connection named inside the issue ref", () => {
    const ref = (connectionId: string) => ({ connectionId, issueId: "10001", issueKey: "ABC-1" });
    for (const route of ["/api/jira/transitions", "/api/jira/write/preview", "/api/jira/write/execute"]) {
      expect(decide(route, { ref: ref("jira-home") }).allow).toBe(true);
      expect(decide(route, { ref: ref("jira-work") })).toMatchObject({
        allow: false,
        reason: "target-outside-profile",
      });
    }
    expect(decide("/api/jira/write/history", { connectionId: "jira-work" }).allow).toBe(false);
  });

  test("Jira remote reads enforce connection ownership", () => {
    expect(decide("/api/jira/search", { connectionId: "jira-home" }).allow).toBe(true);
    expect(decide("/api/jira/search", { connectionId: "jira-work" }).allow).toBe(false);
  });
  test("every /api literal in remote-server.ts is classified, and the policy agrees with the table", () => {
    const source = readRemoteServerSource();
    const literals = [...new Set([...source.matchAll(/"(\/api\/[^"]*)"/g)].map((m) => m[1]))].sort();
    const unclassified = literals.filter((route) => !(route in MOBILE_ROUTE_CLASSIFICATION));
    expect(unclassified, "add the new route(s) to MOBILE_ROUTE_CLASSIFICATION on purpose").toEqual([]);
    const stale = Object.keys(MOBILE_ROUTE_CLASSIFICATION).filter((route) => !literals.includes(route));
    expect(stale, "routes no longer in remote-server.ts").toEqual([]);
    for (const route of literals) {
      expect(classifyMobileRoute(route), route).toBe(MOBILE_ROUTE_CLASSIFICATION[route]);
    }
  });

  test.each([
    "/api/remote/token/regenerate",
    "/api/tunnel/create",
    "/api/tunnel/stop",
    "/api/telegram/preferences",
    "/api/telegram/save-connection",
    "/api/telegram/delete-connection",
    "/api/profile/save",
    "/api/profile/delete",
    "/api/claude-hook/configure",
    "/api/gemini-hook/remove",
    "/api/codex-hook/configure",
    "/api/copilot-hook/configure",
    "/api/opencode-hook/configure",
    "/api/docker/image/remove",
    "/api/docker/volume/prune",
    "/api/docker/open-session",
    "/api/docker/open-lazydocker",
    "/api/docker/shell/open",
    "/api/docker/shell/close",
    "/api/azure/save-connection",
    "/api/azure/delete-connection",
    "/api/github/save-connection",
    "/api/github/delete-connection",
    "/api/gitlab/save-connection",
    "/api/gitlab/delete-connection",
    "/api/gitlab/verify-connection",
    "/api/session/activate",
  ])("%s is never available to a mobile session", (route) => {
    expect(decide(route, { workspaceId: "ws-home" })).toMatchObject({ allow: false });
  });

  test("terminal restart requires a session id in an existing workspace of the current profile", () => {
    const route = "/api/terminal/restart";
    expect(decide(route, { sessionId: "ws-home:a" })).toEqual({ allow: true });
    for (const sessionId of [
      "ws-work:a",
      "unknown:a",
      "ws-home",
      "ws-home:",
      "ws-home:a:b",
      ["ws-home:a"],
      undefined,
    ]) {
      expect(decide(route, { sessionId })).toMatchObject({ allow: false, reason: "target-outside-profile" });
    }
  });

  test("SSH file routes are guarded by the workspace named in the body", () => {
    for (const route of ["list", "mkdir", "rename", "delete", "upload", "download", "realpath"]) {
      expect(
        decide(`/api/ssh-file/${route}`, { workspaceId: "ws-home", panelId: "p" }, ["remote.webSession"]),
        route,
      ).toEqual({
        allow: true,
      });
      expect(
        decide(`/api/ssh-file/${route}`, { workspaceId: "ws-work", panelId: "p" }, ["remote.webSession"]),
        route,
      ).toMatchObject({
        allow: false,
        reason: "target-outside-profile",
      });
    }
  });

  test("Docker read routes stay available", () => {
    for (const route of [
      "/api/docker/refresh",
      "/api/docker/inspect",
      "/api/docker/top",
      "/api/docker/stats",
      "/api/docker/system/df",
      "/api/docker/volume/list",
      "/api/docker/volume/read",
      "/api/docker/logs/open",
      "/api/docker/logs/update",
      "/api/docker/logs/close",
    ]) {
      expect(decide(route), route).toEqual({ allow: true });
    }
    expect(MOBILE_DENIED_PREFIXES).toContain("/api/docker/");
  });

  test.each(["/api/docker/action", "/api/docker/compose-action"])("only permits lifecycle actions at %s", (route) => {
    for (const action of ["start", "stop", "restart"]) {
      expect(decide(route, { action })).toMatchObject({ allow: false, reason: "capability-missing" });
      expect(decide(route, { action }, ["remote.webSession"])).toEqual({ allow: true });
    }
    for (const action of ["remove", "down", "prune", "exec", "", undefined]) {
      expect(decide(route, { action }, ["remote.webSession"])).toMatchObject({ allow: false });
    }
  });

  test("permits hook status and only the host preferences shown on the phone", () => {
    const grants = ["remote.webSession"];
    for (const provider of ["claude", "codex", "gemini", "copilot", "opencode"]) {
      expect(decide(`/api/${provider}-hook/status`, {}, grants)).toEqual({ allow: true });
      for (const op of ["configure", "test", "remove"]) {
        expect(decide(`/api/${provider}-hook/${op}`, {}, grants)).toMatchObject({ allow: false });
      }
    }
    const route = "/api/settings/update";
    const settings = {
      terminalFontSizeRemote: 16,
      git: { ui: { showAllActions: true, updateStrategy: "merge" } },
      notifications: { agentTopic: true, alertCooldownMs: 0 },
      tabTemplates: [{ id: "id", title: "Shell", command: "sh", icon: "s" }],
      tabTemplatesBase: [],
    };
    expect(decide(route, { settings }, grants)).toEqual({ allow: true });
    expect(decide(route, { settings })).toMatchObject({ allow: false });
    for (const patch of [
      { notifications: { autoApprovePermissions: true } },
      { notifications: { agentHook: true } },
      { git: { ui: { externalEditor: "bad" } } },
      { tabTemplatesBase: [], tabTemplates: undefined },
      { remoteAccess: { paused: false } },
    ]) {
      expect(decide(route, { settings: { ...settings, ...patch } }, grants)).toMatchObject({ allow: false });
    }
  });

  test("terminal zoom stays available by itself, invalid or mixed unsafe patches fail", () => {
    expect(decide("/api/settings/update", { settings: { terminalFontSizeRemote: 14 } })).toEqual({ allow: true });
    expect(decide("/api/settings/update", { settings: { terminalFontSizeRemote: 8 } })).toEqual({ allow: true });
    expect(decide("/api/settings/update", { settings: { terminalFontSizeRemote: 32 } })).toEqual({ allow: true });

    for (const body of [
      { settings: { terminalFontSizeRemote: 7 } },
      { settings: { terminalFontSizeRemote: 33 } },
      { settings: { terminalFontSizeRemote: 14.5 } },
      { settings: { terminalFontSizeRemote: Number.NaN } },
      { settings: { terminalFontSizeRemote: Number.POSITIVE_INFINITY } },
      { settings: { terminalFontSizeRemote: "14" } },
      { settings: { terminalFontSizeLocal: 14 } },
      { settings: { externalEditor: "x" } },
      { settings: { terminalFontSizeRemote: 14, externalEditor: "x" } },
      { settings: { terminalFontSizeRemote: 14 }, workspaceId: "ws-home" },
      { settings: null },
      { settings: [] },
      { settings: {} },
      {},
    ]) {
      expect(decide("/api/settings/update", body), JSON.stringify(body)).toMatchObject({
        allow: false,
        reason: "route-not-available-to-mobile",
      });
    }
  });

  test("automation actions are profile guarded, including their parent on create", () => {
    expect(decide("/api/automation/create", { parentWorkspaceId: "ws-work" })).toMatchObject({
      allow: false,
      reason: "target-outside-profile",
    });
    for (const route of [
      "/api/automation/update",
      "/api/automation/set-enabled",
      "/api/automation/run-now",
      "/api/automation/stop-run",
      "/api/automation/runs",
      "/api/automation/delete-runs",
      "/api/automation/run-result",
    ]) {
      expect(decide(route, { workspaceId: "ws-work" }), route).toMatchObject({
        allow: false,
        reason: "target-outside-profile",
      });
    }
  });

  test("a workspace, project or session of another profile is refused on any guarded route", () => {
    for (const route of [
      "/api/git/refresh",
      "/api/task/stop",
      "/api/workspace/delete",
      "/api/file/read",
      "/api/sidebar-notes/list",
      "/api/sidebar-notes/save",
      "/api/sidebar-notes/undo",
      "/api/sidebar-notes/delete",
      "/api/sidebar-notes/set-color",
    ]) {
      expect(decide(route, { workspaceId: "ws-work" }), route).toMatchObject({
        allow: false,
        reason: "target-outside-profile",
      });
    }
    expect(decide("/api/git/refresh", { projectId: "ws-work" })).toMatchObject({ allow: false });
    expect(decide("/api/git/create-worktree", { parentWorkspaceId: "ws-work" })).toMatchObject({ allow: false });
    expect(decide("/api/task/stop", { sessionId: "ws-work:panel-1" })).toMatchObject({ allow: false });
    expect(decide("/api/attention/sync", { visibleSessionIds: ["ws-home:a", "ws-work:b"] })).toMatchObject({
      allow: false,
    });
    expect(decide("/api/workspace/reorder", { workspaceIds: ["ws-home", "ws-work"] })).toMatchObject({ allow: false });
    expect(decide("/api/workspace/save", { workspace: { id: "ws-work" } })).toMatchObject({ allow: false });
    expect(decide("/api/azure/pipelines/run", { connectionId: "az-work" })).toMatchObject({ allow: false });
    expect(decide("/api/workspace/save", { profileId: "work" })).toMatchObject({ allow: false });
  });

  test("a phone reads and writes the installation note, but not another profile's note", () => {
    expect(decide("/api/sidebar-notes/installation/get")).toEqual({ allow: true });
    expect(decide("/api/sidebar-notes/installation/save", { text: "t", expectedRevision: 0 })).toEqual({ allow: true });
    expect(decide("/api/sidebar-notes/installation/undo", { expectedRevision: 1 })).toEqual({ allow: true });
    expect(
      decide("/api/sidebar-notes/save", {
        profileId: PROFILE,
        workspaceId: "ws-work",
        id: "n",
        text: "t",
        expectedRevision: 0,
      }),
    ).toMatchObject({ allow: false, reason: "target-outside-profile" });
  });

  test("a phone cannot delete a note of another profile's workspace, but can in its own", () => {
    const note = { profileId: PROFILE, id: "n", expectedRevision: 1 };
    expect(decide("/api/sidebar-notes/delete", { ...note, workspaceId: "ws-work" })).toMatchObject({
      allow: false,
      reason: "target-outside-profile",
    });
    expect(decide("/api/sidebar-notes/delete", { ...note, workspaceId: "ws-home" })).toEqual({ allow: true });
  });

  test("a phone can set a note colour only in its own profile", () => {
    const note = { profileId: PROFILE, id: "n", color: "red" };
    expect(decide("/api/sidebar-notes/set-color", { ...note, workspaceId: "ws-work" })).toMatchObject({
      allow: false,
      reason: "target-outside-profile",
    });
    expect(decide("/api/sidebar-notes/set-color", { ...note, workspaceId: "ws-home" })).toEqual({ allow: true });
  });

  test("the caller's own profile, and ids that name nothing yet, pass", () => {
    expect(decide("/api/task/stop", { workspaceId: "ws-home" })).toEqual({ allow: true });
    expect(decide("/api/task/stop", { sessionId: "ws-home:panel-1" })).toEqual({ allow: true });
    expect(decide("/api/azure/pipelines/run", { connectionId: "az-home" })).toEqual({ allow: true });
    // An agent on a pipeline run is started from the phone's webview like from the desktop: the profile is the
    // only gate, no extra device grant.
    expect(decide("/api/azure/pipelines/agent-start", { connectionId: "az-home" })).toEqual({ allow: true });
    expect(decide("/api/azure/pipelines/agent-start", { connectionId: "az-work" })).toMatchObject({ allow: false });
    // The renderer generates the id of a new workspace on the client, so creating one sends an
    // id the state has never seen: there is nothing behind it to protect.
    expect(decide("/api/workspace/save", { workspace: { id: "workspace-new-uuid", cwd: "/anywhere" } })).toEqual({
      allow: true,
    });
    expect(decide("/api/task/create", { workspaceId: "workspace-new-uuid" })).toEqual({ allow: true });
  });

  test("a phone may answer the prompt of its own SFTP connection; the runtime decides whose it is", () => {
    for (const route of [
      "/api/ssh/auth/answer",
      "/api/ssh/auth/cancel",
      "/api/ssh/host-key/accept",
      "/api/ssh/host-key/reject",
    ]) {
      expect(decide(route, { sessionId: "ssh-file:0b1c2d3e", promptId: "p1" })).toEqual({ allow: true });
    }
  });

  test.each([
    ["/api/task/reject-verdict", "task.control", "workspaceId"],
    ["/api/task/resend-instruction", "task.control", "workspaceId"],
    ["/api/review/agent-prepare", "review.start", "parentWorkspaceId"],
  ])("%s requires the device grant and stays within the current profile", (route, capability, key) => {
    expect(decide(route, { [key]: "ws-home" })).toMatchObject({ allow: false, reason: "capability-missing" });
    expect(decide(route, { [key]: "ws-home" }, [capability])).toEqual({ allow: true });
    expect(decide(route, { [key]: "ws-work" }, [capability])).toMatchObject({
      allow: false,
      reason: "target-outside-profile",
    });
  });

  test("review start requires its explicit capability grant", () => {
    const common = {
      pathname: "/api/review/start",
      body: { provider: "github", prKey: "org/repo#1", idempotencyKey: "key" },
      profileId: PROFILE,
      workspaceProfile: (id: string) => WORKSPACES[id],
      connectionProfile: (id: string) => CONNECTIONS[id],
    };
    expect(MOBILE_REQUIRED_CAPABILITIES[common.pathname]).toBe("review.start");
    expect(evaluateMobileRoute(common)).toMatchObject({ allow: false, reason: "capability-missing" });
    expect(evaluateMobileRoute({ ...common, capabilities: ["review.start"] })).toEqual({ allow: true });
  });

  test("provider usage requires the paired device status.read grant", () => {
    const common = {
      pathname: "/api/agent-usage/read",
      body: {},
      profileId: PROFILE,
      workspaceProfile: (id: string) => WORKSPACES[id],
      connectionProfile: (id: string) => CONNECTIONS[id],
    };
    expect(MOBILE_REQUIRED_CAPABILITIES[common.pathname]).toBe("status.read");
    expect(evaluateMobileRoute(common)).toMatchObject({ allow: false, reason: "capability-missing" });
    expect(evaluateMobileRoute({ ...common, capabilities: ["status.read"] })).toEqual({ allow: true });
  });

  test("routes that carry their own authorization are not judged by the body guard", () => {
    for (const route of [
      "/api/state",
      "/api/mobile/attachments",
      "/api/mobile/workspaces/create",
      "/api/remote-client/profile/activate",
    ]) {
      expect(decide(route, { workspaceId: "ws-work", profileId: "work" }), route).toEqual({ allow: true });
    }
  });
});

function readRemoteServerSource(): string {
  return readSourceFamily("electron/backend/remote-server.ts", "remote-", 16);
}

const sorted = (values: Iterable<string>) => [...values].sort();

describe("mobile route gate: methods other than POST", () => {
  // The gate in remote-server.ts runs for `request.method === "POST"` only. A route that answers
  // any other method therefore skips it. That has been harmless because the few such routes
  // authorize themselves — but it was an accident of the code, not a property anyone pinned.
  //
  // WHAT A FAILURE HERE MEANS: you added (or changed) a handler that reads `request.method` for a
  // method other than POST. Either put that route behind the mobile gate (run the gate for its
  // method too), or add it to MOBILE_NON_POST_ROUTES in mobile-session-route-policy.ts and
  // classify it "own-check" on purpose, with a reason it cannot name another profile's target.
  test("every /api route answered for a non-POST method is on the explicit allowlist", () => {
    let rest = readRemoteServerSource();
    const routes: string[] = [];

    // `request.method === "GET" && url.pathname === "/api/..."` (any non-POST method, any whitespace).
    rest = rest.replace(
      /request\.method === "(?:GET|HEAD|PUT|PATCH|DELETE|OPTIONS)"\s*&&\s*url\.pathname === "([^"]*)"/g,
      (_match, route: string) => {
        routes.push(route);
        return "";
      },
    );
    // The detail-resource table is looked up for GET only; its keys are pinned in the next test.
    rest = rest.replace(/request\.method === "GET" \? DETAIL_ROUTES\[url\.pathname\]/g, "");
    // A POST comparison and a log field (`method: request.method`) are not a non-POST handler.
    rest = rest.replace(/request\.method === "POST"/g, "").replace(/\bmethod: request\.method\b/g, "");

    const apiRoutes = routes.filter((route) => route.startsWith("/api/"));
    expect(sorted(apiRoutes)).toEqual(sorted(MOBILE_NON_POST_ROUTES));

    // Any other way of branching on the method is a handler this test cannot classify: refuse it
    // rather than guess (`!== "POST"`, `switch (request.method)`, `req.method`, `{ method } = request`).
    expect(rest.match(/\brequest\.method\b[^\n]*/g) ?? [], "unrecognised use of request.method").toEqual([]);
    expect(rest.match(/(?<!request)(?<!ctx\?)\.method\b[^\n]*/g) ?? [], "unrecognised .method access").toEqual([]);
    expect(rest.match(/\{[^{}]*\bmethod\b[^{}]*\}\s*=\s*(?:request|req)\b/g) ?? []).toEqual([]);

    // The two dispatchers that would answer a non-POST request are POST-only.
    const source = readRemoteServerSource();
    const postGate = source.indexOf('if (request.method === "POST") {');
    const apiHandler = source.indexOf("const handler = API_ROUTES[url.pathname];", postGate);
    expect(postGate).toBeGreaterThan(-1);
    expect(apiHandler).toBeGreaterThan(postGate);
    const gateDepthAtHandler = [...source.slice(postGate, apiHandler)].reduce(
      (depth, character) => depth + (character === "{" ? 1 : character === "}" ? -1 : 0),
      0,
    );
    expect(gateDepthAtHandler, "API_ROUTES dispatch must remain inside the POST gate").toBe(1);
    expect(source).toMatch(/request\.method === "POST" \? slotAwareRoute\[url\.pathname\]/);
  });

  test("each non-POST route is classified own-check", () => {
    for (const route of MOBILE_NON_POST_ROUTES) {
      expect(MOBILE_ROUTE_CLASSIFICATION[route], route).toBe("own-check");
      expect(classifyMobileRoute(route), route).toBe("own-check");
    }
  });

  test("the GET detail table is exactly the allowlisted set, and authorizes the resource before building it", () => {
    const source = readRemoteServerSource();
    const start = source.indexOf("const DETAIL_ROUTES");
    expect(start, "DETAIL_ROUTES not found").toBeGreaterThan(-1);
    const end = source.indexOf("\n  };", start);
    const keys = [...source.slice(start, end).matchAll(/^ {4}"(\/api\/[^"]+)":/gm)].map((m) => m[1]);
    expect(sorted(keys)).toEqual(sorted(MOBILE_GET_DETAIL_ROUTES));
    for (const route of MOBILE_GET_DETAIL_ROUTES) {
      expect(MOBILE_ROUTE_CLASSIFICATION[route], route).toBeDefined();
    }

    // These skip the gate (GET), so the profile check is the branch's own, and it must precede the build.
    const branch = source.indexOf('request.method === "GET" ? DETAIL_ROUTES[url.pathname]');
    const authorize = source.indexOf("resourceProfileAuthorized(rawPayload, profileId, resourceKey)", branch);
    const build = source.indexOf("buildResourceDetail(rawPayload, profileId, resourceKey)", branch);
    expect(branch).toBeGreaterThan(-1);
    expect(authorize, "detail branch must authorize the resource").toBeGreaterThan(branch);
    expect(build, "detail branch must build the resource").toBeGreaterThan(authorize);
  });
});

describe("mobile probe routes", () => {
  // These routes name a path or a command in the body and no workspace/profile target, so the body
  // guard has nothing to check: a phone can probe any directory / command on the desktop. See the
  // doc comment on MOBILE_PROBE_ROUTES for exactly what that reveals and why it is accepted.
  //
  // WHAT A FAILURE HERE MEANS: a route in the set was renamed or removed (update the set), or you
  // are adding a route that reads a body-named path without a target — add it to
  // MOBILE_PROBE_ROUTES on purpose, or give it a workspace/profile target the guard can check.
  test("each probe route is classified guarded", () => {
    expect([...MOBILE_PROBE_ROUTES].sort()).toEqual([
      "/api/check-command",
      "/api/fs/probe-directory",
      "/api/task/check-git-repo",
    ]);
    for (const route of MOBILE_PROBE_ROUTES) {
      expect(MOBILE_ROUTE_CLASSIFICATION[route], route).toBe("guarded");
      expect(classifyMobileRoute(route), route).toBe("guarded");
    }
  });

  test("a mobile body naming an arbitrary path or command is allowed", () => {
    for (const route of MOBILE_PROBE_ROUTES) {
      expect(decide(route, { cwd: "/etc", path: String.raw`C:\Windows\System32`, command: "git" }), route).toEqual({
        allow: true,
      });
    }
  });

  test("every probe route exists as a literal in remote-server.ts", () => {
    const source = readRemoteServerSource();
    for (const route of MOBILE_PROBE_ROUTES) {
      expect(source, route).toContain(`"${route}"`);
    }
  });
});

describe("GitLab routes for a mobile session", () => {
  test("connection management is refused, as for GitHub and Azure DevOps", () => {
    for (const route of [
      "/api/gitlab/save-connection",
      "/api/gitlab/delete-connection",
      "/api/gitlab/verify-connection",
    ]) {
      expect(classifyMobileRoute(route), route).toBe("deny");
      expect(decide(route, { connectionId: "gl-home" }), route).toMatchObject({
        allow: false,
        reason: "route-not-available-to-mobile",
      });
    }
  });

  test("a connection of another profile is refused (403 path)", () => {
    expect(decide("/api/gitlab/rerun-check", { connectionId: "gl-work" })).toMatchObject({
      allow: false,
      reason: "target-outside-profile",
    });
    expect(decide("/api/gitlab/quickfix/list-repos", { connectionId: "gl-work" })).toMatchObject({
      allow: false,
      reason: "target-outside-profile",
    });
    expect(decide("/api/gitlab/quickfix/list-repos", { connectionId: "gl-home" })).toEqual({ allow: true });
  });

  test("a GitLab connection id that matches no connection fails closed, unlike the other providers", () => {
    expect(decide("/api/gitlab/quickfix/list-repos", { connectionId: "gl-unknown" })).toMatchObject({
      allow: false,
      reason: "target-outside-profile",
    });
    expect(decide("/api/github/quickfix/list-repos", { connectionId: "gh-unknown" })).toEqual({ allow: true });
  });

  test("MR search and preview are read-only paired-client routes and remain connection-scoped", () => {
    for (const route of ["/api/gitlab/pull-request-search", "/api/gitlab/pull-request-lookup"]) {
      expect(classifyMobileRoute(route)).toBe("guarded");
      expect(decide(route, { connectionId: "gl-work" })).toMatchObject({
        allow: false,
        reason: "target-outside-profile",
      });
      expect(decide(route, { connectionId: "gl-home" })).toEqual({ allow: true });
      expect(decide(route, { connectionId: "gl-unknown" })).toMatchObject({
        allow: false,
        reason: "target-outside-profile",
      });
    }
  });

  test("the connection named inside a prKey is checked too", () => {
    expect(decide("/api/gitlab/pull-request/comment", { prKey: "gl-work:12:3" })).toMatchObject({
      allow: false,
      reason: "target-outside-profile",
    });
    expect(decide("/api/gitlab/pull-request/comment", { prKey: "gl-unknown:12:3" })).toMatchObject({ allow: false });
    expect(decide("/api/gitlab/pull-request/comment", { prKey: "gl-home:12:3" })).toEqual({ allow: true });
  });

  test("inbox, detail and job log are GET detail routes", () => {
    for (const route of ["/api/gitlab/inbox", "/api/gitlab/pull-request-detail", "/api/gitlab/job-log"]) {
      expect(MOBILE_GET_DETAIL_ROUTES.has(route), route).toBe(true);
    }
  });
});
