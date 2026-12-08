import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import type { AppState, WorkspaceState } from "../shared/types/state.js";
import type { ReviewProviderId } from "../shared/review-providers.js";
import { REVIEW_PROVIDERS } from "../shared/review-providers.js";
import { assertClosedPrCleanupPath } from "./closed-pr-cleanup.js";
import { shortPathKey } from "./shared/provider-utils.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture(provider: ReviewProviderId) {
  const base = await mkdtemp(path.join(os.tmpdir(), "strideterm-closed-pr-cleanup-"));
  roots.push(base);
  const parentCwd = path.join(base, "inbox");
  const ownedRoot = path.join(parentCwd, "reviews", shortPathKey("conn-1", "connection"));
  const target = path.join(ownedRoot, "pr-7");
  await mkdir(target, { recursive: true });
  const expected = { parentWorkspaceId: "parent", connectionId: "conn-1", prKey: "conn-1:key:7" };
  const parent = { id: "parent", kind: REVIEW_PROVIDERS[provider].workspaceKind, cwd: parentCwd, profileId: "p1" };
  const workspace = {
    id: "child",
    cwd: target,
    profileId: "p1",
    review: {
      provider,
      parentWorkspaceId: "parent",
      connectionId: "conn-1",
      prKey: "conn-1:key:7",
      checkout: { mode: "managed-worktree", rootPath: target },
    },
  } as unknown as WorkspaceState;
  const state = { workspaces: [parent, workspace] } as unknown as AppState;
  return { base, ownedRoot, target, expected, workspace, state, parent };
}

describe.each(["azure-devops", "github", "gitlab"] as const)("assertClosedPrCleanupPath (%s)", (provider) => {
  const label = REVIEW_PROVIDERS[provider].shortLabel;

  test("accepts the provider's own managed worktree, live and as recorded", async () => {
    const f = await fixture(provider);
    await expect(
      assertClosedPrCleanupPath({ getState: () => f.state }, provider, f.workspace, f.target, f.ownedRoot, f.expected),
    ).resolves.toBeUndefined();
  });

  test("refuses a workspace of another provider, with the provider's own wording", async () => {
    const f = await fixture(provider);
    const other: ReviewProviderId = provider === "gitlab" ? "github" : "gitlab";
    await expect(
      assertClosedPrCleanupPath({ getState: () => f.state }, other, f.workspace, f.target, f.ownedRoot, f.expected),
    ).rejects.toThrow(`${REVIEW_PROVIDERS[other].shortLabel} review workspace metadata changed before deletion.`);
  });

  test("refuses changed metadata (connection, PR key, parent, checkout mode, path)", async () => {
    const f = await fixture(provider);
    const check = (expected: typeof f.expected) =>
      assertClosedPrCleanupPath({ getState: () => f.state }, provider, f.workspace, f.target, f.ownedRoot, expected);
    await expect(check({ ...f.expected, connectionId: "conn-2" })).rejects.toThrow(
      `${label} review workspace metadata changed before deletion.`,
    );
    await expect(check({ ...f.expected, prKey: "x" })).rejects.toThrow(/metadata changed/);
    await expect(check({ ...f.expected, parentWorkspaceId: "other" })).rejects.toThrow(/metadata changed/);
    await expect(
      assertClosedPrCleanupPath(
        { getState: () => f.state },
        provider,
        f.workspace,
        path.join(f.ownedRoot, "pr-8"),
        f.ownedRoot,
        f.expected,
      ),
    ).rejects.toThrow(/metadata changed/);
  });

  test("refuses a live parent of another kind, another profile, or a moved root", async () => {
    const f = await fixture(provider);
    const run = (state: AppState) =>
      assertClosedPrCleanupPath({ getState: () => state }, provider, f.workspace, f.target, f.ownedRoot, f.expected);
    await expect(
      run({ workspaces: [{ ...f.parent, kind: "manual" }, f.workspace] } as unknown as AppState),
    ).rejects.toThrow(`${label} review workspace changed before deletion.`);
    await expect(
      run({ workspaces: [{ ...f.parent, profileId: "p2" }, f.workspace] } as unknown as AppState),
    ).rejects.toThrow(/changed before deletion/);
    await expect(
      run({ workspaces: [{ ...f.parent, cwd: path.join(f.base, "elsewhere") }, f.workspace] } as unknown as AppState),
    ).rejects.toThrow(/changed before deletion/);
    await expect(run({ workspaces: [f.parent] } as unknown as AppState)).rejects.toThrow(/changed before deletion/);
    // The live check is skipped for a delete already in progress.
    await expect(
      assertClosedPrCleanupPath(
        { getState: () => ({ workspaces: [] }) as unknown as AppState },
        provider,
        f.workspace,
        f.target,
        f.ownedRoot,
        f.expected,
        false,
      ),
    ).resolves.toBeUndefined();
  });

  test("refuses a symlinked target and a directory that is not owned by the connection", async () => {
    const f = await fixture(provider);
    const link = path.join(f.ownedRoot, "pr-9");
    await symlink(f.target, link, "dir");
    const linked = {
      ...f.workspace,
      cwd: link,
      review: { ...f.workspace.review!, checkout: { mode: "managed-worktree", rootPath: link } },
    } as unknown as WorkspaceState;
    await expect(
      assertClosedPrCleanupPath({ getState: () => f.state }, provider, linked, link, f.ownedRoot, f.expected, false),
    ).rejects.toThrow(`${label} managed review directory is missing or unsafe.`);
    await expect(
      assertClosedPrCleanupPath(
        { getState: () => f.state },
        provider,
        f.workspace,
        f.target,
        path.join(f.base, "inbox", "reviews", "not-the-connection-key"),
        f.expected,
        false,
      ),
    ).rejects.toThrow(/metadata changed/);
  });

  test("refuses the owned root itself as a target", async () => {
    const f = await fixture(provider);
    const asRoot = {
      ...f.workspace,
      cwd: f.ownedRoot,
      review: { ...f.workspace.review!, checkout: { mode: "managed-worktree", rootPath: f.ownedRoot } },
    } as unknown as WorkspaceState;
    await expect(
      assertClosedPrCleanupPath(
        { getState: () => f.state },
        provider,
        asRoot,
        f.ownedRoot,
        f.ownedRoot,
        f.expected,
        false,
      ),
    ).rejects.toThrow(/metadata changed|outside the managed directory|not a PR child/);
  });
});
