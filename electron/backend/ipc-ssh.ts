import type { ipcMain } from "electron";
import path from "node:path";
import { type FolderGrant, type Runtime } from "./ipc-support.js";
import { withOperationPromise } from "./effect/runtime.js";
import { commanderScope } from "./commander-access.js";
import { validateIpc, commanderSftpCopySchema } from "./ipc-schemas.js";
import { SshFileError } from "./ssh/ssh-file-error.js";
import { createCommanderLocalPolicy } from "./ssh/ssh-file-local-policy.js";
import { isSafeLocalName } from "./ssh/ssh-file-transfers.js";

export interface SshIpcCtx {
  runtime: Runtime;
  handle: (channel: string, listener: Parameters<typeof ipcMain.handle>[1]) => void;
  getWindowIdByWebContentsId: ((webContentsId: number) => string | undefined) | undefined;
  localWorkspace: (sender: Electron.WebContents) => ReturnType<Runtime["commanderWorkspace"]> | null;
  currentGrant: (sender: Electron.WebContents) => FolderGrant | undefined;
  registerSshOwnerWindowClose: (event: Electron.IpcMainInvokeEvent, windowId: string) => void;
  assertSshTestOwner: (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent, payload: unknown) => void;
}

export function registerSshIpc(ctx: SshIpcCtx): void {
  const {
    runtime,
    handle,
    getWindowIdByWebContentsId,
    localWorkspace,
    currentGrant,
    registerSshOwnerWindowClose,
    assertSshTestOwner,
  } = ctx;

  // --- SSH ---
  handle("ssh:hosts:list", async () =>
    withOperationPromise({ opId: "ssh:hosts:list" }, () => runtime["ssh:hosts:list"]()),
  );
  handle("ssh:capabilities:get", async (_event, payload) =>
    withOperationPromise({ opId: "ssh:capabilities:get" }, () => runtime["ssh:capabilities:get"](payload)),
  );
  handle("ssh:hosts:create", async (_event, payload) =>
    withOperationPromise({ opId: "ssh:hosts:create" }, () => runtime["ssh:hosts:create"](payload)),
  );
  handle("ssh:hosts:update", async (_event, payload) =>
    withOperationPromise({ opId: "ssh:hosts:update" }, () => runtime["ssh:hosts:update"](payload)),
  );
  handle("ssh:hosts:delete", async (_event, payload) =>
    withOperationPromise({ opId: "ssh:hosts:delete" }, () => runtime["ssh:hosts:delete"](payload)),
  );
  handle("ssh:hosts:duplicate", async (_event, payload) =>
    withOperationPromise({ opId: "ssh:hosts:duplicate" }, () => runtime["ssh:hosts:duplicate"](payload)),
  );
  handle("ssh:hosts:test", async (_event, payload) =>
    withOperationPromise({ opId: "ssh:hosts:test" }, () => runtime["ssh:hosts:test"](payload)),
  );
  handle("ssh:test:start", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    registerSshOwnerWindowClose(event, windowId);
    const result = await withOperationPromise({ opId: "ssh:test:start" }, () =>
      runtime.sshTestStart(payload, windowId),
    );
    return result;
  });
  handle("ssh:test:stop", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "ssh:test:stop" }, () => runtime.sshTestStop(payload, windowId));
  });
  handle("ssh:tmux:list", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    registerSshOwnerWindowClose(event, windowId);
    return withOperationPromise({ opId: "ssh:tmux:list" }, () => runtime.sshTmuxList(payload, windowId));
  });
  handle("ssh:tmux:preview", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    registerSshOwnerWindowClose(event, windowId);
    return withOperationPromise({ opId: "ssh:tmux:preview" }, () => runtime.sshTmuxPreview(payload, windowId));
  });
  handle("ssh:tmux:cancel", (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return runtime.sshTmuxCancel(payload, windowId);
  });
  handle("ssh:keys:list", async () =>
    withOperationPromise({ opId: "ssh:keys:list" }, () => runtime["ssh:keys:list"]()),
  );
  handle("ssh:keys:import", async (_event, payload) =>
    withOperationPromise({ opId: "ssh:keys:import" }, () => runtime["ssh:keys:import"](payload)),
  );
  handle("ssh:keys:generate", async (_event, payload) =>
    withOperationPromise({ opId: "ssh:keys:generate" }, () => runtime["ssh:keys:generate"](payload)),
  );
  handle("ssh:keys:delete", async (_event, payload) =>
    withOperationPromise({ opId: "ssh:keys:delete" }, () => runtime["ssh:keys:delete"](payload)),
  );
  handle("ssh:keys:rename", async (_event, payload) =>
    withOperationPromise({ opId: "ssh:keys:rename" }, () => runtime["ssh:keys:rename"](payload)),
  );
  handle("ssh:keys:transfer:start", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    registerSshOwnerWindowClose(event, windowId);
    return withOperationPromise({ opId: "ssh:keys:transfer:start" }, () =>
      runtime.sshKeysTransferStart(payload, windowId),
    );
  });
  handle("ssh:keys:transfer:stop", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "ssh:keys:transfer:stop" }, () =>
      runtime.sshKeysTransferStop(payload, windowId),
    );
  });
  handle("ssh:certs:list", async () =>
    withOperationPromise({ opId: "ssh:certs:list" }, () => runtime["ssh:certs:list"]()),
  );
  handle("ssh:certs:import", async (_event, payload) =>
    withOperationPromise({ opId: "ssh:certs:import" }, () => runtime["ssh:certs:import"](payload)),
  );
  handle("ssh:certs:delete", async (_event, payload) =>
    withOperationPromise({ opId: "ssh:certs:delete" }, () => runtime["ssh:certs:delete"](payload)),
  );
  handle("ssh:auth:answer", async (event, payload) => {
    assertSshTestOwner(event, payload);
    return withOperationPromise({ opId: "ssh:auth:answer" }, () => runtime["ssh:auth:answer"](payload));
  });
  handle("ssh:auth:cancel", async (event, payload) => {
    assertSshTestOwner(event, payload);
    return withOperationPromise({ opId: "ssh:auth:cancel" }, () => runtime["ssh:auth:cancel"](payload));
  });
  handle("ssh:host-key:accept", async (event, payload) => {
    assertSshTestOwner(event, payload);
    return withOperationPromise({ opId: "ssh:host-key:accept" }, () => runtime["ssh:host-key:accept"](payload));
  });
  handle("ssh:host-key:reject", async (event, payload) => {
    assertSshTestOwner(event, payload);
    return withOperationPromise({ opId: "ssh:host-key:reject" }, () => runtime["ssh:host-key:reject"](payload));
  });
  handle("ssh:config:preview", async (_event, payload) =>
    withOperationPromise({ opId: "ssh:config:preview" }, () => runtime["ssh:config:preview"](payload)),
  );
  handle("ssh:config:import", async (_event, payload) =>
    withOperationPromise({ opId: "ssh:config:import" }, () => runtime["ssh:config:import"](payload)),
  );
  handle("ssh:known-hosts:import", async (_event, payload) =>
    withOperationPromise({ opId: "ssh:known-hosts:import" }, () => runtime["ssh:known-hosts:import"](payload)),
  );
  // SSH file browser and transfers. A transfer start answers at once; the outcome arrives as
  // `ssh-file:transfer-finished` (and in the payload's `sshFileTransfers`). A failure crosses IPC as a coded value.
  const sshFileViewerId = (event: Electron.IpcMainInvokeEvent) => getWindowIdByWebContentsId?.(event.sender.id) ?? "";
  handle("ssh-file:realpath", async (event, payload) =>
    withOperationPromise({ opId: "ssh-file:realpath" }, () => runtime.sshFileRealpath(payload, sshFileViewerId(event))),
  );
  handle("ssh-file:list", async (event, payload) =>
    withOperationPromise({ opId: "ssh-file:list" }, () => runtime.sshFileList(payload, sshFileViewerId(event))),
  );
  handle("ssh-file:preview", async (event, payload) =>
    withOperationPromise({ opId: "ssh-file:preview" }, () => runtime.sshFilePreview(payload, sshFileViewerId(event))),
  );
  handle("ssh-file:save-text", async (event, payload) =>
    withOperationPromise({ opId: "ssh-file:save-text" }, () =>
      runtime.sshFileSaveText(payload, sshFileViewerId(event)),
    ),
  );
  handle("ssh-file:mkdir", async (event, payload) =>
    withOperationPromise({ opId: "ssh-file:mkdir" }, () => runtime.sshFileMkdir(payload, sshFileViewerId(event))),
  );
  handle("ssh-file:paste-image", async (event, payload) =>
    withOperationPromise({ opId: "ssh-file:paste-image" }, () =>
      runtime.sshFilePasteImage(payload, sshFileViewerId(event)),
    ),
  );
  handle("ssh-file:rename", async (event, payload) =>
    withOperationPromise({ opId: "ssh-file:rename" }, () => runtime.sshFileRename(payload, sshFileViewerId(event))),
  );
  handle("ssh-file:delete", async (event, payload) =>
    withOperationPromise({ opId: "ssh-file:delete" }, () => runtime.sshFileDelete(payload, sshFileViewerId(event))),
  );
  handle("ssh-file:upload", async (event, payload) =>
    withOperationPromise({ opId: "ssh-file:upload" }, () => runtime.sshFileUpload(payload, sshFileViewerId(event))),
  );
  handle("ssh-file:download", async (event, payload) =>
    withOperationPromise({ opId: "ssh-file:download" }, () => runtime.sshFileDownload(payload, sshFileViewerId(event))),
  );
  handle("ssh-file:commander-copy", async (event, payload) =>
    withOperationPromise({ opId: "ssh-file:commander-copy" }, async () => {
      const input = validateIpc(commanderSftpCopySchema, payload, "ssh-file:commander-copy");
      const { sender } = event;
      const workspace = localWorkspace(sender);
      const grant = currentGrant(sender);
      if (
        !workspace ||
        workspace.id !== input.workspaceId ||
        (input.localRoot !== workspace.cwd && input.localRoot !== grant?.root)
      ) {
        throw new SshFileError("outside-roots", "Choose a folder in the current local Commander workspace.");
      }
      if (
        path.isAbsolute(input.localDirectory) ||
        input.localDirectory.includes("\0") ||
        !path.posix.isAbsolute(input.remoteDirectory) ||
        input.remoteDirectory.includes("\0") ||
        !input.names.every((name) => isSafeLocalName(name))
      ) {
        throw new SshFileError("io", "Invalid folder or file name.");
      }
      const root = path.resolve(input.localRoot);
      const directory = path.resolve(root, input.localDirectory);
      const usesGrant = input.localRoot !== workspace.cwd;
      const scope = commanderScope(workspace);
      const local = await createCommanderLocalPolicy(root, usesGrant, () => {
        const active = localWorkspace(sender);
        return Boolean(active && commanderScope(active) === scope && (!usesGrant || currentGrant(sender) === grant));
      });
      await local.assertWritableDir(directory);
      return runtime.commanderSftpCopy(input, sshFileViewerId(event), directory, local);
    }),
  );
  handle("ssh-file:transfer-cancel", async (event, payload) =>
    withOperationPromise({ opId: "ssh-file:transfer-cancel" }, () =>
      runtime.sshFileTransferCancel(payload, sshFileViewerId(event)),
    ),
  );
}
