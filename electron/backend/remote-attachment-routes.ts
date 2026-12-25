import path from "node:path";
import * as attachmentTransfer from "./attachment-transfer.js";
import * as attachments from "./attachments.js";
import type { Runtime, MobileSessionRecord } from "./remote-server-support.js";
import { validateIpc, mobileAttachmentOperationSchema } from "./ipc-schemas.js";
import {
  attachmentUploadBeginSchema,
  attachmentUploadChunkSchema,
  attachmentTransferSchema,
  attachmentReadSchema,
} from "../shared/attachment-upload.js";
import {
  deriveSessionKey,
  publicKeyFromRaw,
  decodeCanonicalPublicKey,
  openEnvelope,
  sealEnvelope,
} from "./mobile/mobile-crypto.js";
import { AttachmentPolicyError } from "./attachment-file-policy.js";

const ATTACHMENT_PROTOCOL_VERSION = 1;

const ATTACHMENT_INFO = Buffer.from("strideterm/attachments/v1", "utf8");

const ATTACHMENT_AAD = (
  direction: "request" | "response",
  pairId: string,
  source: string,
  target: string,
  requestId: string,
  sessionKeyVersion: number,
) =>
  Buffer.from(
    `strideterm-attachment-v1|1|${sessionKeyVersion}|${direction}|${pairId}|${source}|${target}|${requestId}`,
    "utf8",
  );

export function resolveAttachmentRoot(runtime: Runtime, workspaceId: string, profileId: string): string {
  const state = (runtime.getPayload() as { appState?: { workspaces?: Array<Record<string, unknown>> } }).appState;
  const workspace = state?.workspaces?.find(
    (candidate) =>
      String(candidate.id ?? "") === workspaceId &&
      String(candidate.profileId ?? "default") === (profileId || "default"),
  );
  if (!workspace) throw new Error("Workspace is not available in this profile");
  const kind = String(workspace.kind ?? "").toLowerCase();
  const panels = Array.isArray(workspace.panels) ? workspace.panels : [];
  const hasUnsupportedPanel = panels.some((panel) => {
    const launch = panel && typeof panel === "object" ? (panel as Record<string, unknown>).launch : null;
    return (
      launch &&
      typeof launch === "object" &&
      ["ssh", "container", "docker"].includes(String((launch as Record<string, unknown>).kind ?? "").toLowerCase())
    );
  });
  if (kind === "ssh" || kind === "container" || kind === "docker" || hasUnsupportedPanel) {
    throw new Error("Attachments are unavailable for SSH or container workspaces");
  }
  const cwd = typeof workspace.cwd === "string" ? workspace.cwd : "";
  if (!cwd || !path.isAbsolute(cwd)) throw new Error("Workspace has no local filesystem root");
  return cwd;
}

export const ATTACHMENT_TRANSFER_ROUTES: Record<
  string,
  (route: string, root: string, body: Record<string, unknown>, owner: string) => Promise<unknown>
> = {
  "/api/attachment/upload/begin": (route, root, body, owner) =>
    attachmentTransfer.begin(root, validateIpc(attachmentUploadBeginSchema, body, route), owner),
  "/api/attachment/upload/chunk": (route, root, body, owner) =>
    attachmentTransfer.chunk(root, validateIpc(attachmentUploadChunkSchema, body, route), owner),
  "/api/attachment/upload/finish": (route, root, body, owner) =>
    attachmentTransfer.finish(root, validateIpc(attachmentTransferSchema, body, route), owner),
  "/api/attachment/upload/cancel": (route, root, body, owner) =>
    attachmentTransfer.cancel(root, validateIpc(attachmentTransferSchema, body, route), owner),
  "/api/attachment/read": (route, root, body) =>
    attachmentTransfer.read(root, validateIpc(attachmentReadSchema, body, route)),
};

export function targetBelongsToCaller(
  runtime: Runtime,
  targetId: string,
  callerProfileId: string,
  sessionTarget = false,
): boolean {
  if (!callerProfileId) return true;
  const parts = targetId.split(":");
  const workspaceId = sessionTarget && parts.length > 1 ? parts.slice(0, -1).join(":") : targetId;
  if (runtime.getWorkspaceProfileId) return runtime.getWorkspaceProfileId(workspaceId) === callerProfileId;
  const payload = runtime.getPayload() as { appState?: { workspaces?: Array<Record<string, unknown>> } };
  const workspace = payload.appState?.workspaces?.find((candidate) => String(candidate.id ?? "") === workspaceId);
  return workspace !== undefined && String(workspace.profileId || "default") === callerProfileId;
}

export async function handleMobileAttachmentRequest(
  runtime: Runtime,
  session: MobileSessionRecord,
  profileId: string,
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (!session.deviceId || !runtime.getMobileAttachmentContext) throw new Error("Attachment session is unavailable");
  const requestId = typeof body.requestId === "string" ? body.requestId : "";
  const pairId = typeof body.pairId === "string" ? body.pairId : "";
  const source = typeof body.sourceDeviceId === "string" ? body.sourceDeviceId : "";
  const target = typeof body.targetDeviceId === "string" ? body.targetDeviceId : "";
  const version = Number(body.version);
  const sessionKeyVersion = Number(body.sessionKeyVersion);
  const outerIssuedAt = Number(body.issuedAt);
  const outerExpiresAt = Number(body.expiresAt);
  const nonce = typeof body.nonce === "string" ? Buffer.from(body.nonce, "base64url") : Buffer.alloc(0);
  const ciphertext = typeof body.ciphertext === "string" ? Buffer.from(body.ciphertext, "base64url") : Buffer.alloc(0);
  if (
    !requestId ||
    version !== ATTACHMENT_PROTOCOL_VERSION ||
    !pairId ||
    !source ||
    !target ||
    !Number.isInteger(sessionKeyVersion) ||
    nonce.length !== 12 ||
    ciphertext.length < 16
  )
    throw new Error("Invalid attachment envelope");
  if (
    pairId !== session.pairId ||
    source !== session.deviceId ||
    target !== runtime.getMobileAttachmentContext(session.deviceId).desktopDeviceId
  )
    throw new Error("Attachment identity mismatch");
  const context = runtime.getMobileAttachmentContext(session.deviceId);
  const device = context.device;
  if (
    !device ||
    device.revoked ||
    device.state !== "active" ||
    sessionKeyVersion !== device.sessionKeyVersion ||
    !runtime.isMobileSessionStillAuthorized?.(session.deviceId, profileId)
  )
    throw new Error("Attachment device is not authorized");
  if (pairId !== device.pairId) throw new Error("Attachment pairing mismatch");
  const key = deriveSessionKey(
    context.privateKey,
    publicKeyFromRaw(decodeCanonicalPublicKey(device.publicKey)),
    Buffer.from(pairId, "utf8"),
    ATTACHMENT_INFO,
  );
  const opened = openEnvelope(
    ciphertext,
    nonce,
    key,
    ATTACHMENT_AAD("request", pairId, source, target, requestId, sessionKeyVersion),
  );
  const request = validateIpc(
    mobileAttachmentOperationSchema,
    JSON.parse(opened.toString("utf8")),
    "mobile attachment operation",
  ) as {
    operation?: string;
    payload?: Record<string, unknown>;
    issuedAt?: number;
    expiresAt?: number;
  };
  const now = Date.now();
  const issuedAt = request.issuedAt;
  const expiresAt = request.expiresAt;
  if (
    !request.operation ||
    !request.payload ||
    !Number.isSafeInteger(issuedAt) ||
    !Number.isSafeInteger(expiresAt) ||
    outerIssuedAt !== issuedAt ||
    outerExpiresAt !== expiresAt
  )
    throw new Error("Attachment request expired");
  const issuedAtNumber = issuedAt as number;
  const expiresAtNumber = expiresAt as number;
  if (
    expiresAtNumber < now ||
    issuedAtNumber > now + 30_000 ||
    expiresAtNumber <= issuedAtNumber ||
    expiresAtNumber - issuedAtNumber > 60_000
  )
    throw new Error("Attachment request expired");
  const payload = request.payload;
  const workspaceId = typeof payload.workspaceId === "string" ? payload.workspaceId : "";
  const owner = `${pairId}:${session.deviceId}:${profileId}:${workspaceId}`;
  let result: unknown;
  try {
    const root = workspaceId ? resolveAttachmentRoot(runtime, workspaceId, profileId) : "";
    switch (request.operation) {
      case "attachment.begin":
        result = await attachments.begin(
          root,
          String(payload.name ?? ""),
          Number(payload.size),
          String(payload.sha256 ?? ""),
          owner,
          // `idempotencyKey` is genuinely OPTIONAL (mobileAttachmentOperationSchema), and
          // `attachments.begin` treats "a key was provided" and "no key was provided" as two
          // different, both-valid states — coercing an absent key to "" collapsed them: `beginUnlocked`
          // refuses an EMPTY key ("Invalid idempotency key") to catch a caller that sent a blank
          // string on purpose, and that refusal fired on every begin that simply omitted the field.
          payload.idempotencyKey === undefined ? undefined : String(payload.idempotencyKey),
        );
        break;
      case "attachment.chunk":
        result = await attachments.chunk(
          root,
          String(payload.transferId ?? ""),
          Number(payload.offset),
          String(payload.data ?? ""),
          owner,
        );
        break;
      case "attachment.status": {
        const status = (await attachments.status(root, String(payload.transferId ?? ""), owner)) as Record<
          string,
          unknown
        >;
        result =
          "path" in status ? { state: "complete", ...status, offset: status.size } : { state: "receiving", ...status };
        break;
      }
      case "attachment.finish":
        result = await attachments.finish(root, String(payload.transferId ?? ""), owner);
        break;
      case "attachment.cancel":
        result = await attachments.cancel(root, String(payload.transferId ?? ""), owner);
        break;
      case "attachment.list":
        result = await attachments.listWithUsage(root);
        break;
      case "attachment.delete":
        result = await attachments.remove(root, String(payload.transferId ?? ""), String(payload.name ?? ""));
        break;
      default:
        throw new Error("Unknown attachment operation");
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Attachment operation failed";
    const code =
      error instanceof AttachmentPolicyError
        ? error.code
        : /daily receive quota/i.test(message)
          ? "attachment-daily-quota-exceeded"
          : // Busy, not full: deleting a stored file would not help, so it must not read as the storage quota.
            // The phone already knows this code (it is also what a 429 maps to) and says to try again later.
            /concurrent attachment/i.test(message)
            ? "attachment-transfer-limit"
            : /quota exceeded/i.test(message)
              ? "attachment-quota-exceeded"
              : "attachment-failed";
    result = {
      error: { code },
    };
  }
  const response = sealEnvelope(
    Buffer.from(JSON.stringify(result), "utf8"),
    key,
    ATTACHMENT_AAD("response", pairId, source, target, requestId, sessionKeyVersion),
  );
  return {
    version,
    requestId,
    pairId,
    sourceDeviceId: source,
    targetDeviceId: target,
    sessionKeyVersion,
    nonce: response.nonce.toString("base64url"),
    ciphertext: response.ciphertext.toString("base64url"),
  };
}
