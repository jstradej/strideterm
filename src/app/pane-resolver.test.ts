import { describe, expect, test } from "vitest";
import { resolvePaneComponent, resolvePaneProps } from "./pane-resolver.js";
import { classifyViewType, isGitLabViewId } from "./helpers.js";

describe("resolvePaneProps", () => {
  test("passes Jira view identity separately from workspace identity", () => {
    expect(resolvePaneProps("jira", "jira:profile:workspace:view:board%3A42", "profile:workspace")).toEqual({
      workspaceId: "profile:workspace",
      jiraViewId: "board:42",
    });
    expect(resolvePaneProps("jira", "jira:profile:workspace", "profile:workspace")).toEqual({
      workspaceId: "profile:workspace",
      jiraViewId: "issues",
    });
  });

  test("a gitlab view mounts the shared inbox pane with provider gitlab", () => {
    expect(resolvePaneProps("gitlab", "gitlab:ws-9", "ws-9")).toEqual({ workspaceId: "ws-9", provider: "gitlab" });
    expect(resolvePaneComponent("gitlab")).toBe(resolvePaneComponent("github"));
    expect(resolvePaneComponent("gitlab")).not.toBeNull();
  });

  test("classifies gitlab view ids without confusing them with other providers", () => {
    expect(isGitLabViewId("gitlab:ws-9")).toBe(true);
    expect(isGitLabViewId("github:ws-9")).toBe(false);
    expect(classifyViewType("gitlab:ws-9", "ws-9", null)).toBe("gitlab");
    expect(classifyViewType("github:ws-9", "ws-9", null)).toBe("github");
    expect(classifyViewType("azure:ws-9", "ws-9", null)).toBe("azure");
  });
});
