import { computed, ref, watch } from "vue";
import type { CommanderSftpCopy } from "../../../../electron/backend/ipc-schemas.js";
import { useAppStore } from "../../../stores/app.js";
import { useNotificationStore } from "../../../stores/notifications.js";
import { SshFileConflictError, useSshFileTransfersStore } from "../../../stores/ssh-file-transfers.js";
import type { CallableTransport } from "../../../transport.js";
import { isNavigable } from "../sftp/sftp-helpers.js";
import type { CommanderEntry } from "./commander-helpers.js";

import type { CommanderSshTarget as RemoteSource } from "./commander-source.js";
export type { RemoteSource };
export function target({ workspaceId, panelId }: RemoteSource) {
  return { workspaceId, panelId };
}
export function remotePath(path: string) {
  return "/" + path.replace(/^\/+/, "");
}
export function remoteRelative(path: string) {
  const segments: string[] = [];
  for (const item of path.split("/")) {
    if (item === "..") segments.pop();
    else if (item && item !== ".") segments.push(item);
  }
  return segments.join("/");
}

export function useCommanderSftp(refresh: () => void, focus: () => void) {
  const app = useAppStore();
  const notices = useNotificationStore();
  const transfers = useSshFileTransfersStore();
  const owned = ref(new Set<string>());
  const api = () => app.getApi() as CallableTransport;
  const runs = computed(() => Array.from(owned.value, (id) => transfers.runs[id]).filter(Boolean));
  watch(
    () => runs.value.filter((run) => run.state !== "running").map((run) => run.transferId),
    (ids, previous) => {
      if (ids.some((id) => !previous.includes(id))) refresh();
    },
  );
  async function list(host: RemoteSource, path: string) {
    const listing = await api().sshFileList({ ...target(host), path: remotePath(path) });
    const entries: CommanderEntry[] = listing.entries
      .filter((e) => e.name && !e.name.includes("/") && e.name !== ".." && e.name !== ".")
      .map((entry) => ({
        name: entry.name,
        kind: isNavigable(entry) ? "directory" : "file",
        relativePath: path ? path + "/" + entry.name : entry.name,
        size: entry.size,
        modifiedAt: new Date(entry.mtimeMs).toISOString(),
        isHidden: entry.name.startsWith("."),
        extension: entry.name.includes(".") ? entry.name.split(".").pop() : "",
      }));
    return { entries, truncated: listing.truncated };
  }
  async function initialPath(host: RemoteSource) {
    return remoteRelative((await api().sshFileRealpath(target(host))).path);
  }

  function prompt(host: RemoteSource, path: string, entry?: CommanderEntry) {
    let pending = false;
    const close = () => {
      app.closeDialog();
      focus();
    };
    app.openDialog("PromptDialog", {
      eyebrow: "SFTP · " + host.label,
      title: entry ? "Rename" : "New Folder",
      subtitle: remotePath(path),
      label: entry ? "New name" : "Folder name",
      value: entry?.name ?? "",
      submitLabel: entry ? "Rename" : "Create",
      pattern: "^(?!\\.{1,2}$)[^/\\u0000]+$",
      invalidHint: "Choose a name without /, other than . or ..",
      onCancel: close,
      onSubmit: async (name: string) => {
        if (pending || !name || name === "." || name === ".." || name.includes("/")) return;
        if (entry?.name === name) return close();
        pending = true;
        const to = remotePath(path ? path + "/" + name : name);
        try {
          if (entry) await api().sshFileRename({ ...target(host), from: remotePath(entry.relativePath), to });
          else await api().sshFileMkdir({ ...target(host), path: to });
          close();
          refresh();
        } catch (error) {
          notices.showError(entry ? "Could not rename" : "Could not create folder", error);
        } finally {
          pending = false;
        }
      },
    });
  }

  async function remove(host: RemoteSource, entry: CommanderEntry) {
    if (
      !(await app.confirmInApp({
        title: "Delete remote item?",
        message:
          host.label +
          " · " +
          remotePath(entry.relativePath) +
          (entry.kind === "directory" ? "\nThe folder and all its contents will be permanently deleted." : ""),
        confirmLabel: "Delete",
        cancelLabel: "Cancel",
        danger: true,
      }))
    )
      return;
    try {
      await api().sshFileDelete({
        ...target(host),
        paths: [remotePath(entry.relativePath)],
        recursive: entry.kind === "directory",
      });
      refresh();
    } catch (error) {
      notices.showError("Could not delete remote item", error);
    } finally {
      focus();
    }
  }

  function askConflict(conflicts: string[]) {
    return new Promise<"skip" | "overwrite" | null>((resolve) => {
      function close(policy: "skip" | "overwrite" | null) {
        app.closeDialog();
        resolve(policy);
      }
      app.openDialog("SftpConflictDialog", { conflicts, onCancel: () => close(null), onChoose: close });
    });
  }

  async function transfer(
    host: RemoteSource,
    request: CommanderSftpCopy | { direction: "upload"; localPaths: string[]; remoteDir: string },
    current: () => boolean,
  ) {
    let conflict: "fail" | "skip" | "overwrite" = "fail";
    while (current()) {
      try {
        const id = await transfers.start(
          request.direction,
          { ...target(host), ...request, conflict },
          { hostLabel: host.label },
        );
        owned.value.add(id);
        return true;
      } catch (error) {
        if (!(error instanceof SshFileConflictError)) throw error;
        const policy = await askConflict(error.conflicts);
        if (!policy) return false;
        conflict = policy;
      }
    }
    return false;
  }

  async function upload(host: RemoteSource, path: string, files?: File[]) {
    try {
      const paths = files
        ? files.map((file) => api().getPathForDroppedFile(file))
        : await api().browsePaths({ files: true, directories: false, title: "Upload files to " + host.label });
      if (!paths.length) return;
      if (paths.some((p) => !p)) throw new Error("Select files from this computer.");
      await transfer(host, { direction: "upload", localPaths: paths, remoteDir: remotePath(path) }, () => true);
    } catch (error) {
      notices.showError("Could not upload files", error);
    } finally {
      focus();
    }
  }
  return {
    list,
    initialPath,
    prompt,
    remove,
    upload,
    transfer,
    runs,
    speeds: computed(() => transfers.speeds),
    dismiss: (id: string) => {
      owned.value.delete(id);
      transfers.dismiss(id);
    },
    cancel: (id: string) => notices.runWithToast("Could not cancel transfer", () => transfers.cancel(id)),
  };
}
