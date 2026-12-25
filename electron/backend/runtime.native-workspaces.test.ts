import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { describe, expect, test, vi } from "vitest";
import { isValidNativeDirectoryName } from "./runtime.js";
import { normalizeWorkspace } from "./default-state.js";
import { RemoteClientRegistry } from "./remote-client-registry.js";
import { startRemoteServer } from "./remote-server.js";
import type { AppState } from "../shared/types/state.js";
import {
  registerRuntimeCleanup,
  createFixture,
  fixtures,
  tempPaths,
  getFreePort,
} from "../../test/helpers/runtime-harness.js";

vi.mock("./logger.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockLogger(importOriginal),
);
vi.mock("./account/account-manager.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockAccountManager(importOriginal),
);
vi.mock("./notifications/classifier.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockClassifier(importOriginal),
);
vi.mock("./claude-hook-config.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockClaudeHookConfig(importOriginal),
);
vi.mock("./opencode-hook-config.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockOpencodeHookConfig(importOriginal),
);

registerRuntimeCleanup();

/* eslint-disable @typescript-eslint/no-explicit-any */
describe("native workspace and scratchpad lifecycle", () => {
  test("classifies malformed and missing browse paths while listing a valid directory", async () => {
    const fixture = await createFixture({
      initialState: { profiles: [{ id: "default", name: "Default", workspaceIds: [] }], workspaces: [] },
    });
    fixtures.push(fixture);
    const browseRoot = await fs.mkdtemp(path.join(os.tmpdir(), "native-browse-paths-"));
    tempPaths.push(browseRoot);
    await fs.mkdir(path.join(browseRoot, "child"));

    await expect(fixture.runtime.listWorkspaceDirectories("default", browseRoot)).resolves.toMatchObject({
      path: browseRoot,
      entries: [{ name: "child", path: path.join(browseRoot, "child") }],
    });
    await expect(
      fixture.runtime.listWorkspaceDirectories("default", path.join(browseRoot, "missing")),
    ).rejects.toMatchObject({ name: "NativeWorkspaceError", code: "directory-not-found" });
    await expect(fixture.runtime.listWorkspaceDirectories("default", "relative-folder")).rejects.toMatchObject({
      name: "NativeWorkspaceError",
      code: "invalid-directory-path",
    });

    await expect(fixture.runtime.createWorkspaceDirectory("default", browseRoot, "created")).resolves.toMatchObject({
      path: path.join(browseRoot, "created"),
    });
    await expect(fixture.runtime.createWorkspaceDirectory("default", browseRoot, "created")).rejects.toMatchObject({
      name: "NativeWorkspaceError",
      code: "directory-already-exists",
    });
    await expect(fixture.runtime.createWorkspaceDirectory("default", browseRoot, "invalid/name")).rejects.toMatchObject(
      { name: "NativeWorkspaceError", code: "invalid-directory-name" },
    );
  });

  test("creates a non-default workspace, keeps a renamed scratchpad, and moves files safely", async () => {
    const fixture = await createFixture({
      initialState: {
        profiles: [
          { id: "default", name: "Default", workspaceIds: [] },
          { id: "other", name: "Other", workspaceIds: [] },
        ],
        workspaces: [],
      },
    });
    fixtures.push(fixture);
    const source = await fs.mkdtemp(path.join(os.tmpdir(), "native-source-"));
    const destination = await fs.mkdtemp(path.join(os.tmpdir(), "native-destination-"));
    tempPaths.push(source, destination);
    await fs.writeFile(path.join(source, "notes.txt"), "keep me");

    const workspace = await fixture.runtime.createWorkspaceFromDirectory("other", source, "Project");
    expect(workspace.profileId).toBe("other");
    const scratch = await fixture.runtime.createScratchpadWorkspace("other");
    await fs.writeFile(path.join(scratch.path, "notes.txt"), "scratch bytes");
    await fixture.store.mutate((draft: any) => {
      const ws = draft.workspaces.find((item: any) => item.id === scratch.workspaceId);
      ws.gitRoots = [scratch.path, path.join(scratch.path, "repo")];
      ws.activeRootPath = scratch.path;
      ws.panels[0].cwd = path.join(scratch.path, "repo");
    });
    const kept = await fixture.runtime.keepScratchpadWorkspace("other", scratch.workspaceId, { name: "Kept" });
    expect(kept.name).toBe("Kept");
    expect(fixture.store.getState().workspaces.find((item: any) => item.id === scratch.workspaceId)?.name).toBe("Kept");
    expect(fixture.store.getState().scratchpads).toHaveLength(0);

    const movedScratch = await fixture.runtime.createScratchpadWorkspace("other");
    await fs.writeFile(path.join(movedScratch.path, "payload.txt"), "payload");
    await fixture.store.mutate((draft: any) => {
      const ws = draft.workspaces.find((item: any) => item.id === movedScratch.workspaceId);
      ws.gitRoots = [movedScratch.path, path.join(movedScratch.path, "repo")];
      ws.activeRootPath = movedScratch.path;
      ws.panels[0].cwd = path.join(movedScratch.path, "repo");
    });
    const moved = await fixture.runtime.keepScratchpadWorkspace("other", movedScratch.workspaceId, {
      parentPath: destination,
      directoryName: "kept",
    });
    const movedPath = path.join(destination, "kept");
    expect(moved.path).toBe(movedPath);
    await expect(fs.readFile(path.join(movedPath, "payload.txt"), "utf8")).resolves.toBe("payload");
    const movedWs = fixture.store
      .getState()
      .workspaces.find((item: any) => item.id === movedScratch.workspaceId) as any;
    expect(movedWs.cwd).toBe(movedPath);
    if (movedWs.activeRootPath) expect(movedWs.activeRootPath).toBe(movedPath);
    expect(movedWs.gitRoots.map((value: string) => path.normalize(value))).toEqual([
      path.normalize(movedPath),
      path.normalize(path.join(movedPath, "repo")),
    ]);
    expect(path.normalize(movedWs.panels[0].cwd)).toBe(path.normalize(path.join(movedPath, "repo")));
  });

  test.each(["native", "editor"] as const)(
    "creates the first mobile workspace via %s even if git discovery fails",
    async (entry) => {
      const port = await getFreePort();
      const profileId = "mobile-profile";
      const fixture = await createFixture({
        initialState: {
          profiles: [
            { id: "default", name: "Desktop", workspaceIds: [] },
            { id: profileId, name: "Mobile", workspaceIds: [] },
          ],
          workspaces: [],
          activeWorkspaceId: "",
          windowSlots: [{ id: "win-main", profileId: "default", activeWorkspaceId: "" }],
          settings: { remoteAccess: { enabled: true, host: "127.0.0.1", port, token: "workspace-test-token" } },
        },
      });
      fixtures.push(fixture);
      const home = await fs.mkdtemp(path.join(os.tmpdir(), "mobile-first-workspace-"));
      tempPaths.push(home);
      const directory = path.join(home, "works", "First");
      // The native picker requires an existing folder. The editor creates it on save.
      if (entry === "native") await fs.mkdir(directory, { recursive: true });
      const inputPath = "~/works/First/";
      vi.spyOn(fixture.runtime, "consumeMobileWebSessionTicket").mockReturnValueOnce({
        pairId: "test-pair",
        deviceId: "test-device",
        profileId,
        allowedOrigin: `http://127.0.0.1:${port}`,
        transport: "legacy",
        requiredCapability: "remote.webSession",
        expiresAt: Date.now() + 60_000,
      });
      vi.spyOn(fixture.runtime, "isMobileSessionStillAuthorized").mockImplementation(
        (deviceId, requestedProfile) => deviceId === "test-device" && requestedProfile === profileId,
      );
      const refreshWorkspaces = fixture.git.refreshWorkspaces.bind(fixture.git);
      const refresh = vi.spyOn(fixture.git, "refreshWorkspaces").mockImplementation(async (workspaces, options) => {
        if (workspaces?.some(({ name }) => name === "First")) throw new Error("Git discovery unavailable");
        return refreshWorkspaces(workspaces, options);
      });
      const before = fixture.store.getState();
      const desktopSlots = structuredClone(before.windowSlots);
      const server = await startRemoteServer({
        runtime: fixture.runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
        staticRoot: process.cwd(),
      });
      const hostHome = vi.spyOn(os, "homedir").mockReturnValue(home);
      try {
        const base = `http://127.0.0.1:${port}`;
        const bootstrap = await fetch(`${base}/api/mobile/session/bootstrap`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ticketId: "mobile-test-ticket", secret: "mobile-test-secret" }),
        });
        expect(bootstrap.status).toBe(204);
        const cookie = (bootstrap.headers.get("set-cookie") ?? "").split(";")[0];
        const create = (desiredProfile: string) => {
          const route = entry === "native" ? "/api/mobile/workspaces/create" : "/api/workspace/save";
          const input =
            entry === "native"
              ? { profileId: desiredProfile, path: inputPath, name: "First" }
              : {
                  workspace: {
                    id: "ws-remote-created",
                    profileId: desiredProfile,
                    cwd: inputPath,
                    name: "First",
                    kind: "terminal",
                    activePanelId: "shell",
                    panels: [{ id: "shell", command: "", shell: true }],
                  },
                };
          return fetch(`${base}${route}`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Cookie: cookie },
            body: JSON.stringify(input),
          });
        };
        expect((await create("default")).status).toBe(403);
        const response = await create(profileId);
        expect(response.status).toBe(200);
        const created = (await response.json()) as { workspaceId?: string };
        const workspaceId = entry === "native" ? created.workspaceId : "ws-remote-created";
        expect(workspaceId).toEqual(expect.any(String));
        expect(refresh).toHaveBeenCalledWith(
          expect.arrayContaining([expect.objectContaining({ id: workspaceId })]),
          expect.any(Object),
        );
        expect(fixture.store.getState().workspaces).toMatchObject([
          { id: workspaceId, name: "First", cwd: directory, profileId, panels: [{ command: "" }] },
        ]);
        expect((await fs.stat(directory)).isDirectory()).toBe(true);
        expect(await fixture.runtime.probeDirectory(inputPath)).toMatchObject({ path: directory });
        expect(fixture.store.getState().windowSlots).toEqual(desktopSlots);
        expect(fixture.store.getState().activeWorkspaceId).toBe("");
        const sessionId = `${workspaceId}:${fixture.store.getState().workspaces[0]?.activePanelId}`;
        expect(fixture.sessionManager.hasSession(sessionId)).toBe(false);
        const select = await fetch(`${base}/api/remote-client/target/activate`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: cookie },
          body: JSON.stringify({ profileId, workspaceId }),
        });
        expect(select.status).toBe(200);
        expect((await select.json()).remoteClient).toMatchObject({ profileId, activeWorkspaceId: workspaceId });
        expect(fixture.sessionManager.hasSession(sessionId)).toBe(true);
        expect(fixture.store.getState().windowSlots).toEqual(desktopSlots);
      } finally {
        hostHome.mockRestore();
        await server.close();
      }
    },
  );

  test("does not overwrite a workspace inserted while the mobile creation is being saved", async () => {
    const profileId = "mobile-profile";
    const fixture = await createFixture({
      initialState: { profiles: [{ id: profileId, name: "Mobile" }], workspaces: [] },
    });
    fixtures.push(fixture);
    const registry = new RemoteClientRegistry();
    fixture.runtime.setRemoteClientRegistry(registry);
    registry.getOrCreate("mobile-session", fixture.store.getState(), profileId);
    const workspace = {
      id: "ws-creating",
      profileId,
      name: "Earlier creation",
      kind: "terminal",
      cwd: os.tmpdir(),
      panels: [],
    };
    const mutate = fixture.store.mutate.bind(fixture.store);
    vi.spyOn(fixture.store, "mutate").mockImplementationOnce(async (commit) => {
      await mutate((draft: AppState) => {
        draft.workspaces.push(normalizeWorkspace(workspace));
      });
      return mutate(commit);
    });
    await expect(
      fixture.runtime.saveWorkspace({ ...workspace, name: "Pending mobile create" }, "remote:mobile-session", {
        mobileCreation: { profileId, directoryChecked: true },
      }),
    ).rejects.toMatchObject({ name: "NativeWorkspaceError", code: "workspace-changed" });
    expect(fixture.store.getState().workspaces).toMatchObject([workspace]);
  });

  test("rejects unsafe names, existing destinations, and symlink replacement on discard", async () => {
    expect(isValidNativeDirectoryName("project0")).toBe(true);
    for (const value of ["", ".", "..", "CON", "aux.txt", "name:", "name.", "name ", "a/b", "a\\b", "a\0b"]) {
      expect(isValidNativeDirectoryName(value)).toBe(false);
    }
    const fixture = await createFixture({
      initialState: { profiles: [{ id: "default", name: "Default", workspaceIds: [] }], workspaces: [] },
    });
    fixtures.push(fixture);
    const destination = await fs.mkdtemp(path.join(os.tmpdir(), "native-destination-"));
    tempPaths.push(destination);
    const first = await fixture.runtime.createScratchpadWorkspace("default");
    await expect(
      fixture.runtime.keepScratchpadWorkspace("default", first.workspaceId, {
        parentPath: destination,
        directoryName: "kept",
      }),
    ).resolves.toMatchObject({ path: path.join(destination, "kept") });
    const second = await fixture.runtime.createScratchpadWorkspace("default");
    await expect(
      fixture.runtime.keepScratchpadWorkspace("default", second.workspaceId, {
        parentPath: destination,
        directoryName: "kept",
      }),
    ).rejects.toThrow(/already exists/);
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "native-outside-"));
    tempPaths.push(outside);
    const record = fixture.store
      .getState()
      .scratchpads?.find((item: any) => item.workspaceId === second.workspaceId) as any;
    await fs.rm(record.path, { recursive: true, force: true });
    await fs.symlink(outside, record.path, "junction");
    await expect(fixture.runtime.discardScratchpadWorkspace("default", second.workspaceId, true)).rejects.toThrow(
      /unsafe/,
    );
    await expect(fs.stat(outside)).resolves.toBeTruthy();
    const discarded = await fixture.runtime.createScratchpadWorkspace("default");
    await fs.writeFile(path.join(discarded.path, "delete.txt"), "delete");
    await expect(
      fixture.runtime.discardScratchpadWorkspace("default", discarded.workspaceId, true),
    ).resolves.toMatchObject({
      ok: true,
    });
    await expect(fs.stat(discarded.path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(fixture.store.getState().workspaces.some((item: any) => item.id === discarded.workspaceId)).toBe(false);
  });

  test("filters before the bounded limit and applies deterministic natural sorting", async () => {
    const fixture = await createFixture({
      initialState: { profiles: [{ id: "default", name: "Default", workspaceIds: [] }], workspaces: [] },
    });
    fixtures.push(fixture);
    const browseRoot = await fs.mkdtemp(path.join(os.tmpdir(), "native-browse-"));
    tempPaths.push(browseRoot);
    await Promise.all(Array.from({ length: 501 }, (_, index) => fs.mkdir(path.join(browseRoot, `other-${index}`))));
    await fs.mkdir(path.join(browseRoot, "zzz-match-10"));
    await fs.mkdir(path.join(browseRoot, "zzz-match-2"));

    const unfiltered = await fixture.runtime.listWorkspaceDirectories("default", browseRoot);
    expect(unfiltered.entries).toHaveLength(500);
    expect(unfiltered.truncated).toBe(true);

    const filtered = await fixture.runtime.listWorkspaceDirectories("default", browseRoot, {
      query: "MATCH-",
      sort: "nameAsc",
    });
    expect(filtered.entries.map((entry: any) => entry.name)).toEqual(["zzz-match-2", "zzz-match-10"]);
    expect(filtered.truncated).toBe(false);
    expect(filtered.supportsQuery).toBe(true);
    expect(filtered.shortcuts.some((shortcut: any) => shortcut.name === "Home")).toBe(true);
    expect(filtered.shortcuts.some((shortcut: any) => shortcut.name === "Temp")).toBe(true);

    const descending = await fixture.runtime.listWorkspaceDirectories("default", browseRoot, {
      query: "match-",
      sort: "nameDesc",
    });
    expect(descending.entries.map((entry: any) => entry.name)).toEqual(["zzz-match-10", "zzz-match-2"]);
  });

  test("serializes concurrent keep and discard operations", async () => {
    const fixture = await createFixture({
      initialState: { profiles: [{ id: "default", name: "Default", workspaceIds: [] }], workspaces: [] },
    });
    fixtures.push(fixture);
    const destination = await fs.mkdtemp(path.join(os.tmpdir(), "native-destination-"));
    tempPaths.push(destination);
    const scratch = await fixture.runtime.createScratchpadWorkspace("default");
    await fs.writeFile(path.join(scratch.path, "data.txt"), "data");
    const results = await Promise.allSettled([
      fixture.runtime.keepScratchpadWorkspace("default", scratch.workspaceId, {
        parentPath: destination,
        directoryName: "kept",
      }),
      fixture.runtime.discardScratchpadWorkspace("default", scratch.workspaceId, true),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  });

  test("rolls a filesystem move back when metadata persistence fails", async () => {
    const fixture = await createFixture({
      initialState: { profiles: [{ id: "default", name: "Default", workspaceIds: [] }], workspaces: [] },
    });
    fixtures.push(fixture);
    const destination = await fs.mkdtemp(path.join(os.tmpdir(), "native-destination-"));
    tempPaths.push(destination);
    const scratch = await fixture.runtime.createScratchpadWorkspace("default");
    await fs.writeFile(path.join(scratch.path, "recover.txt"), "recover");
    const source = scratch.path;
    const originalMutate = fixture.store.mutate;
    let fail = true;
    fixture.store.mutate = async (...args: Parameters<typeof fixture.store.mutate>) => {
      if (fail) {
        fail = false;
        throw new Error("persist failed");
      }
      return Reflect.apply(originalMutate, fixture.store, args);
    };
    await expect(
      fixture.runtime.keepScratchpadWorkspace("default", scratch.workspaceId, {
        parentPath: destination,
        directoryName: "rollback",
      }),
    ).rejects.toThrow(/persist failed/);
    await expect(fs.readFile(path.join(source, "recover.txt"), "utf8")).resolves.toBe("recover");
    await expect(fs.stat(path.join(destination, "rollback"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(fixture.store.getState().scratchpads?.some((item: any) => item.workspaceId === scratch.workspaceId)).toBe(
      true,
    );
  });
});
