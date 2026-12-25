/* eslint-disable @typescript-eslint/no-explicit-any -- Jira Cloud/DC payload shapes are versioned and normalized at this boundary. */
import { Agent, FormData } from "undici";
import { JiraRequestError } from "./jira-request-error.js";
import { type JiraRequestStage } from "./jira-transport-errors.js";
import { safeUrl } from "./jira-manager-support.js";
import type { JiraConnection } from "./jira-manager-support.js";
import type { JiraManager } from "./jira-manager.js";

export async function linkedWork(
  this: JiraManager,
  connection: JiraConnection,
  issueId: string,
): Promise<Array<{ id: string; url: string; title: string; relationship?: string }>> {
  const response = await this.request(connection, `/issue/${encodeURIComponent(issueId)}/remotelink`);
  const rows = (await this.readJson(response)) as Array<Record<string, any>>;
  return (Array.isArray(rows) ? rows : []).slice(0, 100).flatMap((row) => {
    const url = String(row.object?.url || "");
    try {
      const parsed = new URL(url);
      if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password) return [];
    } catch {
      return [];
    }
    return [
      {
        id: String(row.id || ""),
        url,
        title: String(row.object?.title || "Linked work"),
        ...(row.relationship ? { relationship: String(row.relationship) } : {}),
      },
    ];
  });
}

/** Exact remote-link lookup for safe reconciliation of an ambiguous PR link POST. */
export async function hasRemoteLink(
  this: JiraManager,
  connection: JiraConnection,
  issueId: string,
  globalId: string,
): Promise<boolean> {
  if (!globalId || globalId.length > 1000) throw new Error("Remote link id is invalid.");
  const response = await this.request(
    connection,
    `/issue/${encodeURIComponent(issueId)}/remotelink?globalId=${encodeURIComponent(globalId)}`,
  );
  const rows = (await this.readJson(response)) as Array<Record<string, unknown>>;
  return Array.isArray(rows) && rows.some((row) => row.globalId === globalId);
}

export async function attachmentBytes(
  this: JiraManager,
  connection: JiraConnection,
  issueId: string,
  attachmentId: string,
  options: { maxBytes?: number; maxDurationMs?: number; imageOnly?: boolean } = {},
): Promise<{ fileName: string; mediaType: string; bytes: Uint8Array }> {
  if (!/^\d{1,32}$/.test(attachmentId)) throw new Error("Invalid Jira attachment id.");
  const deadlineAt = Date.now() + Math.min(25_000, Math.max(1, options.maxDurationMs ?? 25_000));
  const maxBytes = Math.min(10 * 1024 * 1024, Math.max(1, options.maxBytes || 10 * 1024 * 1024));
  const issueResponse = await this.request(
    connection,
    `/issue/${encodeURIComponent(issueId)}?fields=attachment`,
    this.remainingBudget(deadlineAt),
  );
  const issue = (await this.readJson(issueResponse)) as { fields?: { attachment?: Array<Record<string, any>> } };
  const attachment = (issue.fields?.attachment || []).find((item) => String(item.id) === attachmentId);
  if (!attachment) throw new Error("Jira attachment was not found on this issue.");
  if (options.imageOnly && !/^image\/[a-z0-9.+-]+$/i.test(String(attachment.mimeType || "")))
    throw new Error("Jira attachment is not an image.");
  let contentResponse: Response;
  if (connection.deployment === "cloud") {
    // Cloud's documented attachment-content endpoint supports redirect=false,
    // so credentials never follow a redirect to another host.
    contentResponse = await this.request(
      connection,
      `/attachment/content/${encodeURIComponent(attachmentId)}?redirect=false`,
      this.remainingBudget(deadlineAt),
      maxBytes,
      "Jira attachment exceeds the configured size limit.",
    );
  } else {
    // DC metadata may point at Jira's browser origin even when API traffic is
    // routed through a different APIM origin. Extract only the exact secure
    // attachment path for this ID, then send it to the configured API gateway
    // with the same auth and mTLS as every other Jira API call.
    const gatewayBase = safeUrl(connection.apiBaseUrl, "Jira API URL");
    const apiRoot = this.apiRoot(connection);
    const webOrigin = safeUrl(connection.webUrl, "Jira web URL").origin;
    const marker = `/secure/attachment/${attachmentId}/`;
    const contentValue = String(attachment.content || "");
    const metadataUrl = contentValue ? new URL(contentValue) : undefined;
    if (metadataUrl && metadataUrl.origin !== apiRoot.origin && metadataUrl.origin !== webOrigin)
      throw new Error("Jira Data Center attachment URL is outside the configured host and context path.");
    const markerIndex = metadataUrl?.pathname.lastIndexOf(marker) ?? -1;
    if (metadataUrl && (markerIndex < 0 || metadataUrl.pathname.indexOf("..") >= 0))
      throw new Error("Jira Data Center attachment URL is outside the configured host and context path.");
    const attachmentPath = metadataUrl
      ? metadataUrl.pathname.slice(markerIndex)
      : `${marker}${encodeURIComponent(String(attachment.filename || `attachment-${attachmentId}`))}`;
    const content = new URL(`${gatewayBase.origin}${gatewayBase.pathname.replace(/\/$/, "")}${attachmentPath}`);
    if (connection.auth.kind !== "dc-apim") {
      const contextPath = gatewayBase.pathname.replace(/\/$/, "");
      const expectedPrefix = `${contextPath}${marker}`;
      const directContent = metadataUrl ?? new URL(`${apiRoot.origin}${contextPath}${attachmentPath}`);
      if (directContent.origin !== apiRoot.origin || !directContent.pathname.startsWith(expectedPrefix))
        throw new Error("Jira Data Center attachment URL is outside the configured host and context path.");
      content.href = directContent.href;
    }
    let release: (() => void) | undefined;
    let dispatcher: Agent | undefined;
    let destroyDispatcher = false;
    let stage: JiraRequestStage = "acquire";
    try {
      release = await this.requestScheduler.acquire(connection.id, deadlineAt);
      stage = "auth";
      const headers = await this.untilDeadline(this.authHeaders(connection), deadlineAt);
      stage = "connect";
      dispatcher = await this.createDispatcher(connection);
      stage = "read";
      contentResponse = await this.checkResponse(
        await this.fetchReadResponse(
          content,
          headers,
          deadlineAt,
          maxBytes,
          "Jira attachment exceeds the configured size limit.",
          dispatcher,
        ),
      );
      this.noteSuccess(connection);
    } catch (error) {
      destroyDispatcher = true;
      throw this.failRequest(
        connection,
        error,
        stage,
        content,
        "Jira attachment request failed or exceeded its time limit.",
      );
    } finally {
      if (destroyDispatcher) await dispatcher?.destroy().catch(() => undefined);
      else await dispatcher?.close().catch(() => dispatcher?.destroy());
      release?.();
    }
  }
  const response = contentResponse;
  const length = Number(response.headers.get("content-length") || 0);
  if (length > maxBytes) throw new Error("Jira attachment exceeds the configured size limit.");
  if (!response.body) throw new Error("Jira attachment response had no content.");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error("Jira attachment exceeds the configured size limit.");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return {
    fileName: String(attachment.filename || `attachment-${attachmentId}`),
    mediaType: String(attachment.mimeType || "application/octet-stream"),
    bytes,
  };
}

export async function uploadAttachment(
  this: JiraManager,
  connection: JiraConnection,
  issueId: string,
  fileName: string,
  mediaType: string,
  bytes: Uint8Array,
): Promise<void> {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(issueId)) throw new Error("Invalid Jira issue id or key.");
  if (!/^[A-Za-z0-9][A-Za-z0-9._ -]{0,127}$/.test(fileName)) throw new Error("Invalid attachment file name.");
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 1 || bytes.byteLength > 10 * 1024 * 1024)
    throw new Error("Jira attachment must be between 1 byte and 10 MiB.");
  const mime = /^[a-z0-9][a-z0-9.+-]{0,63}\/[a-z0-9][a-z0-9.+-]{0,63}$/i.test(mediaType)
    ? mediaType
    : "application/octet-stream";
  const form = new FormData();
  const blobBytes = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(blobBytes).set(bytes);
  form.append("file", new Blob([blobBytes], { type: mime }), fileName);
  const url = new URL(`issue/${encodeURIComponent(issueId)}/attachments`, this.apiRoot(connection));
  const root = this.apiRoot(connection);
  if (url.origin !== root.origin || !url.pathname.startsWith(root.pathname))
    throw new JiraRequestError(
      "configuration-incomplete",
      "The Jira attachment upload was refused because it points outside the configured Jira API.",
      undefined,
      undefined,
      { notSent: true },
    );
  const deadlineAt = Date.now() + 30_000;
  let release: (() => void) | undefined;
  let dispatcher: Agent | undefined;
  let destroyDispatcher = false;
  let stage: JiraRequestStage = "acquire";
  try {
    release = await this.requestScheduler.acquire(connection.id, deadlineAt);
    stage = "auth";
    const headers = await this.untilDeadline(this.authHeaders(connection), deadlineAt);
    headers.set("X-Atlassian-Token", "no-check");
    stage = "connect";
    dispatcher = await this.createDispatcher(connection);
    stage = "read";
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1, deadlineAt - Date.now()));
    try {
      const response = await this.untilDeadline(
        this.fetchImpl(url, {
          method: "POST",
          headers,
          body: form,
          redirect: "error",
          signal: controller.signal,
          ...(dispatcher ? { dispatcher } : {}),
        } as unknown as RequestInit),
        deadlineAt,
        () => controller.abort(),
      );
      await this.checkResponse(response);
      await response.body?.cancel().catch(() => undefined);
      this.noteSuccess(connection);
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    destroyDispatcher = true;
    throw this.failRequest(connection, error, stage, url, "Jira attachment upload failed or exceeded its time limit.");
  } finally {
    if (destroyDispatcher) await dispatcher?.destroy().catch(() => undefined);
    else await dispatcher?.close().catch(() => dispatcher?.destroy());
    release?.();
  }
  this.invalidateAfterWrite(connection.id);
}
