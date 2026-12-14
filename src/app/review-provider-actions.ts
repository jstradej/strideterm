import { providerFromWorkspaceKind, type ReviewProviderId } from "../../electron/shared/review-providers.js";

interface QuickFixWizardOpeners {
  openQuickFixWizard: () => void;
  openGitHubQuickFixWizard: () => void;
  openGitLabQuickFixWizard: () => void;
  openGiteaQuickFixWizard: () => void;
}

/**
 * Opens the New Branch wizard of the provider that owns a workspace kind. A kind that is not a review provider
 * opens nothing: it never falls back to the Azure DevOps wizard. A new provider id fails typecheck here.
 */
export function openQuickFixWizardForKind(store: QuickFixWizardOpeners, kind: unknown): boolean {
  const provider = providerFromWorkspaceKind(kind);
  if (!provider) return false;
  const openers: Record<ReviewProviderId, () => void> = {
    "azure-devops": () => store.openQuickFixWizard(),
    github: () => store.openGitHubQuickFixWizard(),
    gitlab: () => store.openGitLabQuickFixWizard(),
    gitea: () => store.openGiteaQuickFixWizard(),
  };
  openers[provider]();
  return true;
}
