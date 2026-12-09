import { defineStore } from "pinia";
import { ref } from "vue";

export interface GitHubProjectsNavigation {
  workspaceId: string;
  connectionId: string;
  projectId: string;
  viewId?: string;
  repository: string;
  draftItemId?: string;
}

export const useGitHubProjectsNavigation = defineStore("github-projects-navigation", () => {
  const request = ref<GitHubProjectsNavigation | null>(null);
  let latestNavigation = 0;

  async function open(view: GitHubProjectsNavigation, activateWorkspace: (id: string) => Promise<void>) {
    const navigation = ++latestNavigation;
    await activateWorkspace(view.workspaceId);
    if (navigation === latestNavigation) request.value = view;
  }

  return { request, open };
});
