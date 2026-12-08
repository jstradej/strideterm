import { describe, expect, test, vi } from "vitest";
import {
  resolveRootPath,
  assertPrInViewerProfile,
  assertPrInViewerProfileAnyProvider,
  mirrorActivationIntoSlot,
  filterConnectionsByOpenProfiles,
  computeMinPollSeconds,
  providerGuardDescriptor,
  resolveReviewWorkTarget,
} from "./runtime-provider-guards.js";

describe("resolveRootPath", () => {
  test("returns the resolved path when resolveGitRootPath finds a match", () => {
    const resolveGitRootPath = vi.fn(() => "/resolved/path");
    const workspace = { id: "ws-1" } as never;
    const result = resolveRootPath(resolveGitRootPath, workspace, "sub/dir");
    expect(result).toBe("/resolved/path");
    expect(resolveGitRootPath).toHaveBeenCalledWith(workspace, "sub/dir");
  });

  test("returns empty string when rawRootPath is empty (no throw)", () => {
    const resolveGitRootPath = vi.fn(() => null);
    const workspace = { id: "ws-1" } as never;
    const result = resolveRootPath(resolveGitRootPath, workspace, "");
    expect(result).toBe("");
    expect(resolveGitRootPath).toHaveBeenCalledWith(workspace, "");
  });

  test("throws when a non-empty rawRootPath does not resolve", () => {
    const resolveGitRootPath = vi.fn(() => null);
    const workspace = { id: "ws-1" } as never;
    expect(() => resolveRootPath(resolveGitRootPath, workspace, "unknown/path")).toThrow(
      /Root path not found in workspace gitRoots: unknown\/path/,
    );
  });
});

describe("assertPrInViewerProfile", () => {
  function makeDeps(payload: unknown, callerProfileId: string | null) {
    return {
      getPayload: vi.fn(() => payload),
      getViewerProfileId: vi.fn(() => callerProfileId),
    };
  }

  test("no-op when the caller has no viewer profile (desktop IPC)", () => {
    const deps = makeDeps({ azureDevops: { pullRequests: { "pr-1": { profileId: "p1" } } } }, null);
    expect(() => assertPrInViewerProfile(deps, "azureDevops", "pr-1", undefined)).not.toThrow();
  });

  test("allows access when the PR's profile matches the caller's profile", () => {
    const deps = makeDeps({ azureDevops: { pullRequests: { "pr-1": { profileId: "p1" } } } }, "p1");
    expect(() => assertPrInViewerProfile(deps, "azureDevops", "pr-1", "win-a")).not.toThrow();
  });

  test("refuses when the PR belongs to a different profile", () => {
    const deps = makeDeps({ azureDevops: { pullRequests: { "pr-1": { profileId: "p1" } } } }, "p2");
    expect(() => assertPrInViewerProfile(deps, "azureDevops", "pr-1", "win-b")).toThrow(/Cross-profile refused/);
  });

  test("treats a missing profileId on the PR as 'default'", () => {
    const deps = makeDeps({ azureDevops: { pullRequests: { "pr-1": {} } } }, "default");
    expect(() => assertPrInViewerProfile(deps, "azureDevops", "pr-1", "win-a")).not.toThrow();
  });

  test("no-op when the PR isn't present in the snapshot (nothing to compare against)", () => {
    const deps = makeDeps({ azureDevops: { pullRequests: {} } }, "p1");
    expect(() => assertPrInViewerProfile(deps, "azureDevops", "pr-missing", "win-a")).not.toThrow();
  });

  test("snapshotKey selects the right slice of the payload — 'github' does not see azureDevops PRs", () => {
    const deps = makeDeps(
      {
        azureDevops: { pullRequests: { "pr-1": { profileId: "p2" } } },
        github: { pullRequests: { "pr-1": { profileId: "p1" } } },
      },
      "p1",
    );
    // Same prKey "pr-1" exists under both providers with different owning
    // profiles — snapshotKey must route to the correct one.
    expect(() => assertPrInViewerProfile(deps, "github", "pr-1", "win-a")).not.toThrow();
    expect(() => assertPrInViewerProfile(deps, "azureDevops", "pr-1", "win-a")).toThrow(/Cross-profile refused/);
  });
});

describe("mirrorActivationIntoSlot", () => {
  test("returns null (no-op) when windowId is undefined — e.g. desktop IPC with no window context", () => {
    const draft = { windowSlots: [{ id: "win-a", profileId: "p1", activeWorkspaceId: "ws-old" }] };
    const result = mirrorActivationIntoSlot(draft, undefined, { id: "ws-new", profileId: "p1" });
    expect(result).toBeNull();
    expect(draft.windowSlots[0].activeWorkspaceId).toBe("ws-old");
  });

  test("returns null (no-op) when no slot matches windowId", () => {
    const draft = { windowSlots: [{ id: "win-a", profileId: "p1", activeWorkspaceId: "ws-old" }] };
    const result = mirrorActivationIntoSlot(draft, "win-missing", { id: "ws-new", profileId: "p1" });
    expect(result).toBeNull();
    expect(draft.windowSlots[0].activeWorkspaceId).toBe("ws-old");
  });

  test("mirrors the activation when the workspace profile matches the slot profile", () => {
    const draft = { windowSlots: [{ id: "win-a", profileId: "p1", activeWorkspaceId: "ws-old" }] };
    const result = mirrorActivationIntoSlot(draft, "win-a", { id: "ws-new", profileId: "p1" });
    expect(result).toEqual({ mirrored: true, slotProfileId: "p1", workspaceProfileId: "p1" });
    expect(draft.windowSlots[0].activeWorkspaceId).toBe("ws-new");
  });

  test("skips the mirror (cross-profile) and reports both profile ids without mutating the slot", () => {
    const draft = { windowSlots: [{ id: "win-b", profileId: "p2", activeWorkspaceId: "ws-old" }] };
    const result = mirrorActivationIntoSlot(draft, "win-b", { id: "ws-new", profileId: "p1" });
    expect(result).toEqual({ mirrored: false, slotProfileId: "p2", workspaceProfileId: "p1" });
    expect(draft.windowSlots[0].activeWorkspaceId).toBe("ws-old");
  });

  test("treats a missing workspace profileId as 'default' for the comparison", () => {
    const draft = { windowSlots: [{ id: "win-a", profileId: "default", activeWorkspaceId: "ws-old" }] };
    const result = mirrorActivationIntoSlot(draft, "win-a", { id: "ws-new" });
    expect(result).toEqual({ mirrored: true, slotProfileId: "default", workspaceProfileId: "default" });
    expect(draft.windowSlots[0].activeWorkspaceId).toBe("ws-new");
  });

  test("only mirrors into the targeted slot, leaving sibling slots of other windows untouched", () => {
    const draft = {
      windowSlots: [
        { id: "win-a", profileId: "p1", activeWorkspaceId: "ws-old-a" },
        { id: "win-a2", profileId: "p1", activeWorkspaceId: "ws-old-a2" },
      ],
    };
    mirrorActivationIntoSlot(draft, "win-a", { id: "ws-new", profileId: "p1" });
    expect(draft.windowSlots[0].activeWorkspaceId).toBe("ws-new");
    expect(draft.windowSlots[1].activeWorkspaceId).toBe("ws-old-a2");
  });
});

describe("filterConnectionsByOpenProfiles", () => {
  test("returns all connections unfiltered when there are no open window slots", () => {
    const connections = [
      { id: "c1", profileId: "p1" },
      { id: "c2", profileId: "p2" },
    ];
    expect(filterConnectionsByOpenProfiles(connections, [])).toEqual(connections);
    expect(filterConnectionsByOpenProfiles(connections, undefined)).toEqual(connections);
  });

  test("keeps only connections owned by a profile open in some window", () => {
    const connections = [
      { id: "c1", profileId: "p1" },
      { id: "c2", profileId: "p2" },
      { id: "c3", profileId: "p3" },
    ];
    const windowSlots = [{ profileId: "p1" }, { profileId: "p3" }];
    expect(filterConnectionsByOpenProfiles(connections, windowSlots).map((c) => c.id)).toEqual(["c1", "c3"]);
  });

  test("treats a missing connection profileId as 'default', matched by a slot with no profileId", () => {
    const connections = [{ id: "c1" }, { id: "c2", profileId: "p2" }];
    const windowSlots = [{}];
    expect(filterConnectionsByOpenProfiles(connections, windowSlots).map((c) => c.id)).toEqual(["c1"]);
  });

  test("a profile open in more than one window still dedupes to a single inclusion criterion", () => {
    const connections = [{ id: "c1", profileId: "p1" }];
    const windowSlots = [{ profileId: "p1" }, { profileId: "p1" }];
    expect(filterConnectionsByOpenProfiles(connections, windowSlots).map((c) => c.id)).toEqual(["c1"]);
  });
});

describe("computeMinPollSeconds", () => {
  test("picks the shortest per-connection pollSeconds", () => {
    const connections = [{ pollSeconds: 60 }, { pollSeconds: 30 }, { pollSeconds: 90 }];
    expect(computeMinPollSeconds(connections, 120)).toBe(30);
  });

  test("falls back to defaultPollSeconds when a connection has no pollSeconds", () => {
    const connections = [{}, { pollSeconds: 200 }];
    expect(computeMinPollSeconds(connections, 45)).toBe(45);
  });

  test("falls back to 120 when neither pollSeconds nor defaultPollSeconds is set", () => {
    const connections = [{}];
    expect(computeMinPollSeconds(connections, undefined)).toBe(120);
  });

  test("floors the result at 15 seconds even if every connection asks for less", () => {
    const connections = [{ pollSeconds: 5 }, { pollSeconds: 1 }];
    expect(computeMinPollSeconds(connections, 120)).toBe(15);
  });
});

describe("GitLab guard descriptors (registry)", () => {
  test("snapshotKey and workspaceKind come from the registry for every provider", () => {
    expect(providerGuardDescriptor("azure-devops")).toEqual({ snapshotKey: "azureDevops", workspaceKind: "azure" });
    expect(providerGuardDescriptor("github")).toEqual({ snapshotKey: "github", workspaceKind: "github" });
    expect(providerGuardDescriptor("gitlab")).toEqual({ snapshotKey: "gitlab", workspaceKind: "gitlab" });
  });

  test("assertPrInViewerProfile checks the gitlab slice: a profile-B viewer cannot act on a profile-A merge request", () => {
    const payload = {
      azureDevops: { pullRequests: { "gl-1:7:3": { profileId: "p2" } } },
      gitlab: { pullRequests: { "gl-1:7:3": { profileId: "p1" } } },
    };
    const deps = { getPayload: () => payload, getViewerProfileId: () => "p2" };
    const { snapshotKey } = providerGuardDescriptor("gitlab");
    expect(() => assertPrInViewerProfile(deps, snapshotKey, "gl-1:7:3", "win-b")).toThrow(/Cross-profile refused/);
    expect(() =>
      assertPrInViewerProfile({ ...deps, getViewerProfileId: () => "p1" }, snapshotKey, "gl-1:7:3", "win-a"),
    ).not.toThrow();
  });

  test("resolveReviewWorkTarget credits the active GitLab inbox only for a GitLab merge request of the same profile", () => {
    const workspaces = [
      { id: "inbox-gl", kind: "gitlab", profileId: "p1" },
      { id: "inbox-gh", kind: "github", profileId: "p1" },
    ];
    const deps = (active: string) => ({
      getState: () => ({ workspaces }),
      getPayload: () => ({ gitlab: { pullRequests: { "gl-1:7:3": { profileId: "p1" } } } }),
      getViewerActiveWorkspaceId: () => active,
    });
    const descriptor = providerGuardDescriptor("gitlab");
    expect(resolveReviewWorkTarget(deps("inbox-gl"), descriptor, "gl-1:7:3")).toBe("inbox-gl");
    expect(resolveReviewWorkTarget(deps("inbox-gh"), descriptor, "gl-1:7:3")).toBeNull();
    // A GitHub-slice lookup does not see the GitLab PR at all.
    expect(resolveReviewWorkTarget(deps("inbox-gh"), providerGuardDescriptor("github"), "gl-1:7:3")).toBeNull();
  });
});

// Defect: the provider-neutral guard only looked in the Azure and GitHub slices, so a GitLab prKey found nothing and passed.
describe("assertPrInViewerProfileAnyProvider (review-bridge sync, provider unknown)", () => {
  const payload = {
    azureDevops: { pullRequests: { "az:1:1": { profileId: "profile-b" } } },
    github: { pullRequests: { "gh:1:1": { profileId: "profile-b" } } },
    gitlab: { pullRequests: { "gl:42:7": { profileId: "profile-b" }, "gl:42:8": { profileId: "profile-a" } } },
  };
  const profileOf = (viewer?: string) =>
    viewer === "remote:a" ? "profile-a" : viewer === "remote:b" ? "profile-b" : null;
  const guard = (prKey: string, viewer?: string) =>
    assertPrInViewerProfileAnyProvider({ getPayload: () => payload, getViewerProfileId: profileOf }, prKey, viewer);

  test.each(["az:1:1", "gh:1:1", "gl:42:7"])("%s of profile B is refused for a caller of profile A", (prKey) => {
    expect(() => guard(prKey, "remote:a")).toThrow(/Cross-profile refused/);
    expect(() => guard(prKey, "remote:b")).not.toThrow();
  });

  test("a prKey known to no provider is refused for a viewer with a profile (fail closed)", () => {
    expect(() => guard("gl:404:1", "remote:a")).toThrow(/not known/);
  });

  test("the caller's own GitLab MR passes; desktop IPC without a viewer is never narrowed", () => {
    expect(() => guard("gl:42:8", "remote:a")).not.toThrow();
    expect(() => guard("gl:404:1")).not.toThrow();
    expect(() => guard("gl:42:7")).not.toThrow();
  });
});

describe("assertPrInViewerProfile requireKnown", () => {
  const deps = { getPayload: () => ({ gitlab: { pullRequests: {} } }), getViewerProfileId: () => "p1" };
  test("refuses an absent MR only when asked to", () => {
    expect(() => assertPrInViewerProfile(deps, "gitlab", "k", "remote:a")).not.toThrow();
    expect(() => assertPrInViewerProfile(deps, "gitlab", "k", "remote:a", { requireKnown: true })).toThrow(/not known/);
  });
});
