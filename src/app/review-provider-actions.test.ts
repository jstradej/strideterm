import { describe, expect, test, vi } from "vitest";
import { openQuickFixWizardForKind } from "./review-provider-actions.js";
import { isReviewProviderViewId } from "./helpers.js";

describe("openQuickFixWizardForKind", () => {
  function openers() {
    return {
      openQuickFixWizard: vi.fn(),
      openGitHubQuickFixWizard: vi.fn(),
      openGitLabQuickFixWizard: vi.fn(),
      openGiteaQuickFixWizard: vi.fn(),
    };
  }

  test("opens the wizard of the provider that owns the workspace kind", () => {
    const store = openers();
    expect(openQuickFixWizardForKind(store, "gitea")).toBe(true);
    expect(store.openGiteaQuickFixWizard).toHaveBeenCalledTimes(1);
    expect(openQuickFixWizardForKind(store, "gitlab")).toBe(true);
    expect(openQuickFixWizardForKind(store, "github")).toBe(true);
    expect(openQuickFixWizardForKind(store, "azure")).toBe(true);
    expect(store.openGitLabQuickFixWizard).toHaveBeenCalledTimes(1);
    expect(store.openGitHubQuickFixWizard).toHaveBeenCalledTimes(1);
    expect(store.openQuickFixWizard).toHaveBeenCalledTimes(1);
  });

  test("opens nothing for another workspace kind instead of falling back to Azure DevOps", () => {
    const store = openers();
    for (const kind of ["terminal", "jira", "bitbucket", undefined, null]) {
      expect(openQuickFixWizardForKind(store, kind)).toBe(false);
    }
    expect(store.openQuickFixWizard).not.toHaveBeenCalled();
  });
});

describe("isReviewProviderViewId", () => {
  test("recognises every provider inbox prefix and nothing else", () => {
    for (const id of ["azure:w", "github:w", "gitlab:w", "gitea:w"]) expect(isReviewProviderViewId(id)).toBe(true);
    for (const id of ["review:w", "git:w", "jira:w", "", undefined]) expect(isReviewProviderViewId(id)).toBe(false);
  });
});
