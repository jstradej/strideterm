import type { ipcMain } from "electron";
import { type Runtime } from "./ipc-support.js";
import { withOperationPromise } from "./effect/runtime.js";
import {
  validateIpc,
  gitPayloadSchema,
  dockerActionSchema,
  dockerSessionSchema,
  dockerLogsOpenSchema,
  dockerLogsUpdateSchema,
  dockerLogsCloseSchema,
  dockerComposeActionSchema,
  dockerInspectSchema,
  dockerTopSchema,
  dockerStatsSchema,
  dockerShellOpenSchema,
  dockerShellWriteSchema,
  dockerShellResizeSchema,
  dockerShellCloseSchema,
  dockerResourceRefSchema,
  dockerRemoveSchema,
  dockerSystemDfSchema,
  dockerPruneSchema,
  dockerVolumeBrowseSchema,
} from "./ipc-schemas.js";

export interface DockerIpcCtx {
  runtime: Runtime;
  handle: (channel: string, listener: Parameters<typeof ipcMain.handle>[1]) => void;
  emitToRenderer: (channel: string, payload: unknown) => void;
}

export function registerDockerIpc(ctx: DockerIpcCtx): void {
  const { runtime, handle, emitToRenderer } = ctx;

  handle("docker:refresh", async () =>
    withOperationPromise({ opId: "docker:refresh" }, () => runtime.refreshDockerState()),
  );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  handle("docker:action", async (_event, actionOrPayload: any, containerIdArg?: any) =>
    withOperationPromise({ opId: "docker:action" }, async () => {
      // Accept both old 2-arg form (action, containerId) and new object form.
      const raw =
        typeof actionOrPayload === "object" && actionOrPayload !== null
          ? actionOrPayload
          : { action: actionOrPayload, containerId: containerIdArg };
      const validated = validateIpc(dockerActionSchema, raw, "docker:action");
      return runtime.dockerAction(validated.action, validated.containerId, validated.backendId, validated.contextName);
    }),
  );
  handle("docker:open-session", async (_event, payload) =>
    withOperationPromise({ opId: "docker:open-session" }, () =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      runtime.openDockerSession(validateIpc(dockerSessionSchema, payload, "docker:open-session") as any),
    ),
  );
  handle("docker:open-lazydocker", async (_event, payload) =>
    withOperationPromise({ opId: "docker:open-lazydocker" }, () =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      runtime.openLazydockerSession(validateIpc(gitPayloadSchema, payload, "docker:open-lazydocker") as any),
    ),
  );
  handle("docker:logs:open", async (_event, payload) =>
    withOperationPromise({ opId: "docker:logs:open" }, async () => {
      const validated = validateIpc(dockerLogsOpenSchema, payload, "docker:logs:open");
      await runtime.dockerLogsOpen(
        validated.sessionId,
        validated.containerId,
        validated.backendId,
        validated.contextName,
        (sessionId: string, data: Buffer) => emitToRenderer("docker:logs:write", { sessionId, data }),
        (sessionId: string, code: number | null) => emitToRenderer("docker:logs:close", { sessionId, code }),
        { timestamps: validated.timestamps, tail: validated.tail },
      );
      return { ok: true };
    }),
  );
  handle("docker:logs:update", async (_event, payload) =>
    withOperationPromise({ opId: "docker:logs:update" }, async () => {
      const v = validateIpc(dockerLogsUpdateSchema, payload, "docker:logs:update");
      const ok = runtime.dockerLogsUpdate(v.sessionId, { timestamps: v.timestamps, tail: v.tail });
      return { ok };
    }),
  );
  handle("docker:logs:close", async (_event, payload) =>
    withOperationPromise({ opId: "docker:logs:close" }, async () => {
      const validated = validateIpc(dockerLogsCloseSchema, payload, "docker:logs:close");
      runtime.dockerLogsClose(validated.sessionId);
      return { ok: true };
    }),
  );
  handle("docker:compose-action", async (_event, payload) =>
    withOperationPromise({ opId: "docker:compose-action" }, async () => {
      const validated = validateIpc(dockerComposeActionSchema, payload, "docker:compose-action");
      return runtime.dockerComposeAction(
        validated.action,
        validated.backendId,
        validated.contextName,
        validated.projectName,
      );
    }),
  );
  handle("docker:inspect", async (_event, payload) =>
    withOperationPromise({ opId: "docker:inspect" }, async () => {
      const v = validateIpc(dockerInspectSchema, payload, "docker:inspect");
      return runtime.dockerInspect(v.containerId, v.backendId, v.contextName);
    }),
  );
  handle("docker:top", async (_event, payload) =>
    withOperationPromise({ opId: "docker:top" }, async () => {
      const v = validateIpc(dockerTopSchema, payload, "docker:top");
      return runtime.dockerTop(v.containerId, v.backendId, v.contextName);
    }),
  );
  handle("docker:stats", async (_event, payload) =>
    withOperationPromise({ opId: "docker:stats" }, async () => {
      const v = validateIpc(dockerStatsSchema, payload, "docker:stats");
      return runtime.dockerStats(v.containerId, v.backendId, v.contextName);
    }),
  );
  handle("docker:shell:open", async (_event, payload) =>
    withOperationPromise({ opId: "docker:shell:open" }, async () => {
      const v = validateIpc(dockerShellOpenSchema, payload, "docker:shell:open");
      await runtime.dockerShellOpen(
        v.sessionId,
        v.containerId,
        v.backendId,
        v.contextName,
        v.cols ?? 80,
        v.rows ?? 24,
        (sid: string, data: string) => emitToRenderer("docker:shell:data", { sessionId: sid, data }),
        (sid: string, code: number | null) => emitToRenderer("docker:shell:close", { sessionId: sid, code }),
      );
      return { ok: true };
    }),
  );
  handle("docker:shell:write", async (_event, payload) =>
    withOperationPromise({ opId: "docker:shell:write" }, async () => {
      const v = validateIpc(dockerShellWriteSchema, payload, "docker:shell:write");
      runtime.dockerShellWrite(v.sessionId, v.data);
      return { ok: true };
    }),
  );
  handle("docker:shell:resize", async (_event, payload) =>
    withOperationPromise({ opId: "docker:shell:resize" }, async () => {
      const v = validateIpc(dockerShellResizeSchema, payload, "docker:shell:resize");
      runtime.dockerShellResize(v.sessionId, v.cols, v.rows);
      return { ok: true };
    }),
  );
  handle("docker:shell:close", async (_event, payload) =>
    withOperationPromise({ opId: "docker:shell:close" }, async () => {
      const v = validateIpc(dockerShellCloseSchema, payload, "docker:shell:close");
      runtime.dockerShellClose(v.sessionId);
      return { ok: true };
    }),
  );
  handle("docker:image:inspect", async (_event, payload) =>
    withOperationPromise({ opId: "docker:image:inspect" }, async () => {
      const v = validateIpc(dockerResourceRefSchema, payload, "docker:image:inspect");
      return runtime.dockerImageInspect(v.resource, v.backendId, v.contextName);
    }),
  );
  handle("docker:volume:inspect", async (_event, payload) =>
    withOperationPromise({ opId: "docker:volume:inspect" }, async () => {
      const v = validateIpc(dockerResourceRefSchema, payload, "docker:volume:inspect");
      return runtime.dockerVolumeInspect(v.resource, v.backendId, v.contextName);
    }),
  );
  handle("docker:network:inspect", async (_event, payload) =>
    withOperationPromise({ opId: "docker:network:inspect" }, async () => {
      const v = validateIpc(dockerResourceRefSchema, payload, "docker:network:inspect");
      return runtime.dockerNetworkInspect(v.resource, v.backendId, v.contextName);
    }),
  );
  handle("docker:image:remove", async (_event, payload) =>
    withOperationPromise({ opId: "docker:image:remove" }, async () => {
      const v = validateIpc(dockerRemoveSchema, payload, "docker:image:remove");
      return runtime.dockerImageRemove(v.resource, v.backendId, v.contextName, !!v.force);
    }),
  );
  handle("docker:volume:remove", async (_event, payload) =>
    withOperationPromise({ opId: "docker:volume:remove" }, async () => {
      const v = validateIpc(dockerRemoveSchema, payload, "docker:volume:remove");
      return runtime.dockerVolumeRemove(v.resource, v.backendId, v.contextName, !!v.force);
    }),
  );
  handle("docker:network:remove", async (_event, payload) =>
    withOperationPromise({ opId: "docker:network:remove" }, async () => {
      const v = validateIpc(dockerRemoveSchema, payload, "docker:network:remove");
      return runtime.dockerNetworkRemove(v.resource, v.backendId, v.contextName);
    }),
  );
  handle("docker:image:pull", async (_event, payload) =>
    withOperationPromise({ opId: "docker:image:pull" }, async () => {
      const v = validateIpc(dockerResourceRefSchema, payload, "docker:image:pull");
      return runtime.dockerImagePull(v.resource, v.backendId, v.contextName);
    }),
  );
  handle("docker:image:prune", async (_event, payload) =>
    withOperationPromise({ opId: "docker:image:prune" }, async () => {
      const v = validateIpc(dockerPruneSchema, payload, "docker:image:prune");
      return runtime.dockerImagePrune(v.backendId, v.contextName, !!v.all);
    }),
  );
  handle("docker:volume:prune", async (_event, payload) =>
    withOperationPromise({ opId: "docker:volume:prune" }, async () => {
      const v = validateIpc(dockerPruneSchema, payload, "docker:volume:prune");
      return runtime.dockerVolumePrune(v.backendId, v.contextName);
    }),
  );
  handle("docker:network:prune", async (_event, payload) =>
    withOperationPromise({ opId: "docker:network:prune" }, async () => {
      const v = validateIpc(dockerPruneSchema, payload, "docker:network:prune");
      return runtime.dockerNetworkPrune(v.backendId, v.contextName);
    }),
  );
  handle("docker:builder:prune", async (_event, payload) =>
    withOperationPromise({ opId: "docker:builder:prune" }, async () => {
      const v = validateIpc(dockerPruneSchema, payload, "docker:builder:prune");
      return runtime.dockerBuilderPrune(v.backendId, v.contextName, !!v.all);
    }),
  );
  handle("docker:system:df", async (_event, payload) =>
    withOperationPromise({ opId: "docker:system:df" }, async () => {
      const v = validateIpc(dockerSystemDfSchema, payload, "docker:system:df");
      return runtime.dockerSystemDf(v.backendId, v.contextName);
    }),
  );
  handle("docker:volume:list", async (_event, payload) =>
    withOperationPromise({ opId: "docker:volume:list" }, async () => {
      const v = validateIpc(dockerVolumeBrowseSchema, payload, "docker:volume:list");
      return runtime.dockerVolumeList(v.volumeName, v.backendId, v.contextName, v.subPath);
    }),
  );
  handle("docker:volume:read", async (_event, payload) =>
    withOperationPromise({ opId: "docker:volume:read" }, async () => {
      const v = validateIpc(dockerVolumeBrowseSchema, payload, "docker:volume:read");
      return runtime.dockerVolumeReadFile(v.volumeName, v.backendId, v.contextName, v.subPath);
    }),
  );
}
