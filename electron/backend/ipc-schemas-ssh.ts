import { z } from "zod";
import { SSH_FILE_TEXT_MAX_BYTES } from "../shared/ssh-file-events.js";
import { nonEmptyString } from "./ipc-schemas-primitives.js";

const sshLaunchViaSchema = z.enum(["default", "ssh2", "system-ssh", "wsl"]);

const sshInlineAuthSchema = z
  .object({
    methods: z.array(z.enum(["password", "publickey", "keyboard-interactive", "agent"])).default(["publickey"]),
    keyRef: z.string().optional(),
    certRef: z.string().optional(),
    passwordRef: z.string().optional(),
    passphraseRef: z.string().optional(),
    agent: z.enum(["auto", "socket", "pageant", "pipe", "off"]).optional(),
  })
  .passthrough();

export const sshInlineSchema = z
  .object({
    host: nonEmptyString,
    port: z.number().int().min(1).max(65535).optional(),
    username: z.string().optional(),
    hostKeyPolicy: z.enum(["strict", "warn", "accept-new"]).optional(),
    auth: sshInlineAuthSchema,
    advanced: z
      .object({
        launchVia: sshLaunchViaSchema.default("default"),
        portOverride: z.boolean().optional(),
        command: z.string().optional(),
        sshPath: z.string().nullable().optional(),
        agentForward: z.boolean().optional(),
        requireHybridKex: z.boolean().optional(),
        requireMlDsa: z.boolean().optional(),
        keepaliveIntervalMs: z.number().int().min(0).nullable().optional(),
        keepaliveCountMax: z.number().int().min(0).nullable().optional(),
        compression: z.boolean().nullable().optional(),
        wsl: z
          .object({
            distro: z.string().trim().min(1).nullable().optional(),
            user: z
              .string()
              .trim()
              .regex(/^[A-Za-z_][A-Za-z0-9_.-]*$/)
              .nullable()
              .optional(),
            exec: z
              .string()
              .trim()
              .min(1)
              .refine((value) => !value.startsWith("-") && !/[\0\r\n]/.test(value))
              .optional(),
          })
          .passthrough()
          .nullable()
          .optional(),
      })
      .partial()
      .default({}),
  })
  .passthrough();

const sshAuthSchema = z
  .object({
    methods: z.array(z.enum(["password", "publickey", "keyboard-interactive", "agent"])).min(1),
    keyRef: z.string().optional(),
    certRef: z.string().optional(),
    passwordRef: z.string().optional(),
    passphraseRef: z.string().optional(),
    agent: z.enum(["auto", "socket", "pageant", "pipe", "off"]).nullable().optional(),
  })
  .passthrough();

const sshWslSchema = z
  .object({
    distro: z.string().trim().min(1).nullable().optional(),
    user: z
      .string()
      .trim()
      .regex(/^[A-Za-z_][A-Za-z0-9_.-]*$/)
      .nullable()
      .optional(),
    exec: z
      .string()
      .trim()
      .min(1)
      .refine((value) => !value.startsWith("-") && !/[\0\r\n]/.test(value))
      .optional(),
    importFromWsl: z.boolean().optional(),
  })
  .passthrough();

const sshAdvancedSchema = z
  .object({
    keepaliveIntervalMs: z.number().int().min(0).nullable().optional(),
    keepaliveCountMax: z.number().int().min(0).nullable().optional(),
    compression: z.boolean().nullable().optional(),
    agentForward: z.boolean().optional(),
    requireHybridKex: z.boolean().optional(),
    requireMlDsa: z.boolean().optional(),
    env: z.record(z.string(), z.string()).nullable().optional(),
    command: z.string().nullable().optional(),
    sshPath: z.string().nullable().optional(),
    useSystemSsh: z.boolean().optional(),
    launchVia: sshLaunchViaSchema.optional(),
    portOverride: z.boolean().optional(),
    wsl: sshWslSchema.nullable().optional(),
  })
  .passthrough();

export const sshHostCreateSchema = z.object({
  name: z.string().min(1),
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535).optional(),
  username: z.string().optional(),
  auth: sshAuthSchema.optional(),
  jump: z.array(z.string()).optional(),
  hostKeyPolicy: z.enum(["strict", "warn", "accept-new"]).optional(),
  advanced: sshAdvancedSchema.optional(),
  tags: z.array(z.string()).optional(),
});
export type SshHostCreate = z.infer<typeof sshHostCreateSchema>;

export const sshTestStartSchema = z.object({
  profileId: nonEmptyString,
  draft: sshHostCreateSchema.extend({ name: z.string().optional() }),
});
export type SshTestStart = z.infer<typeof sshTestStartSchema>;

export const sshTestStopSchema = z.object({ sessionId: nonEmptyString });
export type SshTestStop = z.infer<typeof sshTestStopSchema>;

const sshHostPatchSchema = z
  .object({
    name: z.string().min(1).optional(),
    host: z.string().min(1).optional(),
    port: z.number().int().min(1).max(65535).nullable().optional(),
    username: z.string().nullable().optional(),
    auth: sshAuthSchema.partial().optional(),
    jump: z.array(z.string()).optional(),
    hostKeyPolicy: z.enum(["strict", "warn", "accept-new"]).nullable().optional(),
    advanced: sshAdvancedSchema.partial().nullable().optional(),
    tags: z.array(z.string()).optional(),
  })
  .passthrough();

export const sshHostUpdateSchema = z.object({
  id: z.string().min(1),
  patch: sshHostPatchSchema,
});
export type SshHostUpdate = z.infer<typeof sshHostUpdateSchema>;

export const sshHostDeleteSchema = z.object({ id: z.string() });
export type SshHostDelete = z.infer<typeof sshHostDeleteSchema>;

export const sshKeyImportSchema = z.object({
  label: z.string(),
  privateKey: z.string().min(1),
  passphrase: z.string().optional(),
});
export type SshKeyImport = z.infer<typeof sshKeyImportSchema>;
export const sshKeyRenameSchema = z.object({
  id: nonEmptyString,
  label: z.string().min(1).max(60),
});
export type SshKeyRename = z.infer<typeof sshKeyRenameSchema>;
export const sshKeyTransferStartSchema = z
  .object({
    profileId: nonEmptyString,
    hostId: nonEmptyString.optional(),
    draft: sshHostCreateSchema.extend({ name: z.string().optional() }).optional(),
    keyId: nonEmptyString,
  })
  .refine((value) => Boolean(value.hostId) !== Boolean(value.draft), {
    message: "Provide exactly one saved host ID or host draft.",
    path: ["hostId"],
  });
export type SshKeyTransferStart = z.infer<typeof sshKeyTransferStartSchema>;
export const sshKeyTransferStopSchema = z.object({ operationId: nonEmptyString });
export type SshKeyTransferStop = z.infer<typeof sshKeyTransferStopSchema>;
export const sshKeyGenerateSchema = z.object({
  kind: z.enum(["ed25519", "ecdsa", "rsa"]),
  bits: z.number().int().optional(),
  comment: z.string().default(""),
  passphrase: z.string().optional(),
});
export type SshKeyGenerate = z.infer<typeof sshKeyGenerateSchema>;

export const sshKeyDeleteSchema = z.object({ id: z.string().min(1) });
export const sshCertDeleteSchema = z.object({ id: z.string().min(1) });

export const sshCertImportSchema = z.object({
  keyId: z.string(),
  certificate: z.string().min(1),
});
export type SshCertImport = z.infer<typeof sshCertImportSchema>;

export const sshAuthAnswerSchema = z.object({
  sessionId: z.string(),
  answers: z.array(z.string()),
  // Generation token echoed from the prompt so a stale dialog's answer is not
  // applied to a newer connection that reused the sessionId. Mandatory: every
  // prompt carries a promptId, so a request without one can only be a stale or
  // spoofed client trying to hit the current prompt by sessionId alone.
  promptId: z.string(),
});
export type SshAuthAnswer = z.infer<typeof sshAuthAnswerSchema>;

export const sshAcceptHostKeySchema = z.object({
  sessionId: z.string(),
  mode: z.enum(["once", "permanent"]),
  // Mandatory generation token — see sshAuthAnswerSchema. Accepting a host key
  // for a superseded generation could pin a different server's key to the new
  // connection, so a request without a promptId is rejected at the boundary.
  promptId: z.string(),
});
export type SshAcceptHostKey = z.infer<typeof sshAcceptHostKeySchema>;

export const sshAuthCancelSchema = z.object({
  sessionId: z.string(),
  // Mandatory generation token — see sshAuthAnswerSchema. Cancelling by
  // sessionId alone would let a stale/spoofed client dismiss the CURRENT
  // prompt of a newer connection that reused the id, so the token is required
  // at the boundary and re-checked unconditionally in the manager.
  promptId: z.string(),
});
export type SshAuthCancel = z.infer<typeof sshAuthCancelSchema>;

export const sshRejectHostKeySchema = z.object({
  sessionId: z.string(),
  // Mandatory generation token — see sshAcceptHostKeySchema. Rejecting the
  // wrong generation would abort a newer connection's host-key decision, so a
  // request without a promptId is rejected at the boundary.
  promptId: z.string(),
});
export type SshRejectHostKey = z.infer<typeof sshRejectHostKeySchema>;

// ---- SSH file transfer ----
//
// Every request names the SSH tab (or SFTP browser tab) of a workspace; the runtime resolves the connection from it
// and applies the caller's access policy. Remote paths are absolute POSIX paths; local paths are absolute native paths.

const sshFileRemotePath = z.string().min(1).max(4096);
const sshFileLocalPath = z.string().min(1).max(4096);
const sshFileConflictSchema = z.enum(["fail", "overwrite", "skip"]);

const sshFileTargetShape = { workspaceId: nonEmptyString, panelId: nonEmptyString };

export const sshFileRealpathSchema = z.object({ ...sshFileTargetShape, path: sshFileRemotePath.optional() }).strict();
export type SshFileRealpath = z.infer<typeof sshFileRealpathSchema>;

export const sshFileListSchema = z.object({ ...sshFileTargetShape, path: sshFileRemotePath.optional() }).strict();
export type SshFileList = z.infer<typeof sshFileListSchema>;

export const sshFilePreviewSchema = z.object({ ...sshFileTargetShape, path: sshFileRemotePath }).strict();
export type SshFilePreviewRequest = z.infer<typeof sshFilePreviewSchema>;

export const sshFileSaveTextSchema = sshFilePreviewSchema.extend({
  text: z.string().max(SSH_FILE_TEXT_MAX_BYTES),
  revision: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable(),
});
export type SshFileSaveText = z.infer<typeof sshFileSaveTextSchema>;

export const sshFileMkdirSchema = z.object({ ...sshFileTargetShape, path: sshFileRemotePath }).strict();
export type SshFileMkdir = z.infer<typeof sshFileMkdirSchema>;

export const sshFilePasteImageSchema = z.object({ ...sshFileTargetShape, localPath: sshFileLocalPath }).strict();
export type SshFilePasteImage = z.infer<typeof sshFilePasteImageSchema>;

export const sshFileRenameSchema = z
  .object({ ...sshFileTargetShape, from: sshFileRemotePath, to: sshFileRemotePath })
  .strict();
export type SshFileRename = z.infer<typeof sshFileRenameSchema>;

export const sshFileDeleteSchema = z
  .object({
    ...sshFileTargetShape,
    paths: z.array(sshFileRemotePath).min(1).max(1000),
    recursive: z.boolean().optional(),
  })
  .strict();
export type SshFileDelete = z.infer<typeof sshFileDeleteSchema>;

export const sshFileUploadSchema = z
  .object({
    ...sshFileTargetShape,
    localPaths: z.array(sshFileLocalPath).min(1).max(1000),
    remoteDir: sshFileRemotePath,
    conflict: sshFileConflictSchema.default("fail"),
  })
  .strict();
export type SshFileUpload = z.input<typeof sshFileUploadSchema>;

export const sshFileDownloadSchema = z
  .object({
    ...sshFileTargetShape,
    remotePaths: z.array(sshFileRemotePath).min(1).max(1000),
    localDir: sshFileLocalPath,
    conflict: sshFileConflictSchema.default("fail"),
  })
  .strict();
export type SshFileDownload = z.input<typeof sshFileDownloadSchema>;

export const commanderSftpCopySchema = z
  .object({
    ...sshFileTargetShape,
    direction: z.enum(["upload", "download"]),
    localRoot: sshFileLocalPath,
    localDirectory: z.string().max(4096),
    remoteDirectory: sshFileRemotePath,
    names: z.array(z.string().min(1).max(4096)).min(1).max(1000),
    conflict: sshFileConflictSchema.default("fail"),
  })
  .strict();
export type CommanderSftpCopy = z.input<typeof commanderSftpCopySchema>;

export const sshFileTransferCancelSchema = z.object({ transferId: nonEmptyString }).strict();
export type SshFileTransferCancel = z.infer<typeof sshFileTransferCancelSchema>;

export const sshConfigImportSchema = z.object({
  path: z.string().optional(),
  hostIds: z.array(z.string()).optional(),
});
export type SshConfigImport = z.infer<typeof sshConfigImportSchema>;

export const sshKnownHostsImportSchema = z.object({
  path: z.string().optional(),
  action: z.enum(["preview", "confirm"]).default("preview"),
  digest: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  /** Confirm only: the key picked for an address the file lists with several; the suggested one when left out. */
  choices: z.array(z.object({ host: z.string(), port: z.number().int(), fingerprint: z.string() }).strict()).optional(),
});
export type SshKnownHostsImport = z.infer<typeof sshKnownHostsImportSchema>;
