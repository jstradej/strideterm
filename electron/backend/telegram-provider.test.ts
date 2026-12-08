import { describe, expect, test } from "vitest";
import { telegramProviderIcon, telegramProviderLabel } from "./telegram-manager.js";

describe("telegram provider label and icon come from the registry", () => {
  test("every registered provider has its own label and a distinct icon", () => {
    expect(telegramProviderLabel("azure-devops")).toBe("Azure DevOps");
    expect(telegramProviderLabel("github")).toBe("GitHub");
    expect(telegramProviderLabel("gitlab")).toBe("GitLab");
    expect(new Set(["azure-devops", "github", "gitlab"].map(telegramProviderIcon)).size).toBe(3);
  });

  test("an unknown provider is never presented as Azure DevOps", () => {
    expect(telegramProviderLabel("bitbucket")).toBe("bitbucket");
    expect(telegramProviderIcon("bitbucket")).not.toBe(telegramProviderIcon("azure-devops"));
  });
});
