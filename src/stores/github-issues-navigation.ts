import { defineStore } from "pinia";
import { ref } from "vue";
import type { GitHubIssue } from "../../electron/shared/github-issue.js";

/** A request to show one issue in the Issues tab of a GitHub inbox, e.g. from the header quick search. */
export interface GitHubIssuesNavigation {
  workspaceId: string;
  issue: GitHubIssue;
}

export const useGitHubIssuesNavigation = defineStore("github-issues-navigation", () => {
  const request = ref<GitHubIssuesNavigation | null>(null);
  let latestNavigation = 0;

  async function open(view: GitHubIssuesNavigation, activateWorkspace: (id: string) => Promise<void>) {
    const navigation = ++latestNavigation;
    await activateWorkspace(view.workspaceId);
    if (navigation === latestNavigation) request.value = view;
  }

  return { request, open };
});
