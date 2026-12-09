import { computed, onBeforeUnmount, ref } from "vue";
import {
  GITHUB_ATTACHMENT_MAX_FILES,
  GITHUB_ATTACHMENT_MAX_TOTAL_BYTES,
  checkGitHubAttachmentFile,
  decodeGitHubTextFile,
  githubAttachmentTypeOfName,
  githubUnattachableKind,
  parseAttachmentStep,
  sniffGitHubAttachmentType,
  OPERATION_KIND_GITHUB_ISSUE_ATTACHMENTS,
  type GitHubAttachmentFileResult,
  type GitHubAttachmentFileState,
  type GitHubCliStatus,
} from "../../electron/shared/github-issue-attachments.js";
import type { OperationFinished } from "../../electron/shared/operation-events.js";
import { userFacingMessage } from "../lib/error-message.js";
import { rlog } from "../lib/renderer-log.js";
import { useAppStore } from "../stores/app.js";
import { bytesToBase64 } from "./useAttachmentUpload.js";

export type DraftFileState = "ready" | "sending" | GitHubAttachmentFileState;

export interface DraftFile {
  id: string;
  file: File;
  name: string;
  size: number;
  /** Why the file can not be uploaded (type, size, count); the file stays listed so the user sees it. */
  problem: string;
  state: DraftFileState;
  /** `gh`'s answer for a failed or uncertain file. */
  message: string;
  /** A type `gh` does not attach: the only way to add it is GitHub's own web page. */
  addOnGitHub?: true;
}

/** A text file `gh` will not attach, read so its content can go into the issue text instead. */
export interface GitHubTextFile {
  name: string;
  text: string;
}

/** Text files are read whole to be put into an issue, whose text is limited to 65,536 characters anyway. */
const TEXT_FILE_MAX_BYTES = 256 * 1024;

export interface GitHubAttachmentTarget {
  repository: string;
  issueNumber: number;
}

let nextId = 0;

function sameFamily(type: string | undefined): string | undefined {
  return type === "mp4" || type === "mov" ? "mp4" : type;
}

/**
 * The files a user wants to add to a GitHub issue, and the `gh` they will go through.
 *
 * Nothing here talks to `gh` until the card is opened or a file is added (`activate`), and the files are
 * uploaded only by `upload`, which the caller runs AFTER the issue exists.
 */
export function useGitHubAttachmentDraft(
  connectionId: () => string,
  options: {
    /** Called with the text files `gh` would refuse; the caller offers to put their content into the issue text. */
    offerTextFiles?: (files: GitHubTextFile[]) => void;
  } = {},
) {
  const store = useAppStore();
  const files = ref<DraftFile[]>([]);
  const status = ref<GitHubCliStatus | null>(null);
  const checking = ref(false);
  const uploading = ref(false);
  const operationId = ref("");
  /** The files of the upload that is running (or ran last), in the order they are sent. */
  const batch = ref<DraftFile[]>([]);
  const progress = computed(() => ({
    done: batch.value.filter((file) => file.state !== "sending").length,
    total: batch.value.length,
  }));
  const failure = ref("");
  let disposed = false;
  let statusRequest = 0;

  /** Only the desktop can add attachments: issue changes and the host's own `gh` login stay off every remote path. */
  const supported = computed(() => {
    const api = store.getApi();
    return Boolean(api?.getGitHubCliStatus && api.addGitHubIssueAttachments);
  });
  const usable = computed(() => status.value?.ok === true);
  const validFiles = computed(() => files.value.filter((file) => !file.problem));
  const toSend = computed(() => validFiles.value.filter((file) => file.state === "ready" || file.state === "failed"));
  const failedFiles = computed(() => files.value.filter((file) => file.state === "failed"));
  const uncertainFiles = computed(() => files.value.filter((file) => file.state === "uncertain"));
  const uploadedCount = computed(() => files.value.filter((file) => file.state === "uploaded").length);

  async function checkStatus(refresh = false): Promise<void> {
    const api = store.getApi();
    const id = connectionId();
    if (!api?.getGitHubCliStatus || !id) return;
    const request = ++statusRequest;
    checking.value = true;
    try {
      const result = await api.getGitHubCliStatus({ connectionId: id, ...(refresh ? { refresh: true } : {}) });
      if (request === statusRequest && !disposed) status.value = result;
    } catch (cause) {
      if (request !== statusRequest || disposed) return;
      status.value = null;
      failure.value = userFacingMessage(cause, "The GitHub CLI could not be checked.");
      // One surface, one log line: the card shows the failure with "Check again". A background re-check (the
      // window regained focus passes `refresh` too) must never raise a toast, so there is none.
      rlog("warn", "[github-attachments] gh status failed", { message: failure.value, refresh });
    } finally {
      if (request === statusRequest) checking.value = false;
    }
  }

  /** The first time the card opens or a file arrives. A user who adds nothing never causes `gh` to run. */
  function activate(): void {
    if (!supported.value || status.value || checking.value) return;
    void checkStatus();
  }

  async function sniffProblem(file: File, name: string): Promise<string> {
    const declared = githubAttachmentTypeOfName(name);
    try {
      const head = new Uint8Array(await file.slice(0, 4096).arrayBuffer());
      const actual = sniffGitHubAttachmentType(head);
      if (!actual || sameFamily(actual) !== sameFamily(declared)) return "The file's content does not match its type.";
    } catch {
      return "The file could not be read.";
    }
    return "";
  }

  /** The content of a text file, or why it can not go into the issue text. */
  async function readTextFile(file: File): Promise<GitHubTextFile | string> {
    if (file.size > TEXT_FILE_MAX_BYTES) return "Too large to put into the issue text.";
    try {
      const text = decodeGitHubTextFile(new Uint8Array(await file.arrayBuffer()));
      return text === undefined ? "The file is not plain text." : { name: file.name, text };
    } catch {
      return "The file could not be read.";
    }
  }

  async function addFiles(incoming: Iterable<File>): Promise<void> {
    const list = [...incoming];
    if (!list.length) return;
    activate();
    const textFiles: GitHubTextFile[] = [];
    for (const file of list) {
      const unattachable = githubUnattachableKind(file.name);
      if (unattachable) {
        const read = unattachable === "text" && options.offerTextFiles ? await readTextFile(file) : undefined;
        if (read && typeof read !== "string") {
          textFiles.push(read);
          continue;
        }
        if (files.value.some((item) => item.name === file.name && item.size === file.size)) continue;
        files.value.push({
          id: `attachment-${nextId++}`,
          file,
          name: file.name,
          size: file.size,
          problem: `${read ? `${read} ` : ""}GitHub accepts this file type only on its web page, not through the GitHub CLI.`,
          state: "ready",
          message: "",
          addOnGitHub: true,
        });
        continue;
      }
      if (
        files.value.some(
          (item) => item.name === file.name && item.size === file.size && item.file.lastModified === file.lastModified,
        )
      )
        continue;
      let problem = checkGitHubAttachmentFile(file.name, file.size)?.message ?? "";
      if (!problem) problem = await sniffProblem(file, file.name);
      if (!problem && validFiles.value.length >= GITHUB_ATTACHMENT_MAX_FILES)
        problem = `At most ${GITHUB_ATTACHMENT_MAX_FILES} files per upload.`;
      if (
        !problem &&
        validFiles.value.reduce((sum, item) => sum + item.size, file.size) > GITHUB_ATTACHMENT_MAX_TOTAL_BYTES
      )
        problem = "Together the files are too large to upload in one go.";
      files.value.push({
        id: `attachment-${nextId++}`,
        file,
        name: file.name,
        size: file.size,
        problem,
        state: "ready",
        message: "",
      });
    }
    if (textFiles.length) options.offerTextFiles?.(textFiles);
  }

  /** Pasting a screenshot: takes the files off the clipboard and leaves ordinary text pastes alone. */
  function handlePaste(event: ClipboardEvent): void {
    if (!supported.value || uploading.value || !usable.value) return;
    const pasted = [...(event.clipboardData?.files ?? [])];
    if (!pasted.length) return;
    event.preventDefault();
    void addFiles(pasted);
  }

  function remove(id: string): void {
    if (uploading.value) return;
    files.value = files.value.filter((file) => file.id !== id);
  }

  function reset(): void {
    files.value = [];
    failure.value = "";
    operationId.value = "";
  }

  function settle(todo: DraftFile[], results: GitHubAttachmentFileResult[]): void {
    todo.forEach((file, index) => {
      const result = results[index];
      file.state = result?.state ?? "failed";
      file.message = result?.message ?? (result ? "" : "gh gave no answer for this file.");
    });
  }

  function operationResult(outcome: OperationFinished, todo: DraftFile[]): GitHubAttachmentFileResult[] {
    if ("error" in outcome) {
      const uncertain = outcome.error.classification === "interrupted";
      return todo.map(({ name }) => ({
        name,
        state: uncertain ? "uncertain" : "failed",
        message: outcome.error.message,
      }));
    }
    const result = outcome.result.files;
    return Array.isArray(result) ? (result as GitHubAttachmentFileResult[]) : [];
  }

  /** Progress from the state payload's `operations.running[].step`: one letter per finished file. */
  function applyProgress(id: string, todo: DraftFile[]): void {
    const step = store.payload?.operations?.running?.find((operation) => operation.operationId === id)?.step;
    const progress = step ? parseAttachmentStep(step) : undefined;
    if (!progress) return;
    todo.forEach((file, index) => {
      file.state = index < progress.done.length ? progress.done[index]! : "sending";
    });
  }

  function waitForOperation(id: string, todo: DraftFile[]): Promise<OperationFinished> {
    const api = store.getApi();
    return new Promise<OperationFinished>((resolve) => {
      const waiting: { timer?: ReturnType<typeof setInterval>; unsubscribe?: () => void } = {};
      const done = (outcome: OperationFinished) => {
        if (waiting.timer) clearInterval(waiting.timer);
        waiting.unsubscribe?.();
        resolve(outcome);
      };
      const fromPayload = () => store.payload?.operations?.lastResults?.find((result) => result.operationId === id);
      waiting.unsubscribe = api?.onOperationFinished?.((outcome) => {
        if (outcome.operationId === id) done(outcome);
      });
      waiting.timer = setInterval(() => {
        const found = fromPayload();
        if (found) done(found);
        else applyProgress(id, todo);
      }, 700);
      const found = fromPayload();
      if (found) done(found);
    });
  }

  /**
   * Uploads the files that are ready or failed, one `gh` call each on the host, and records an exact result per
   * file. The issue must already exist. Never throws: a failure is shown on the file and in a toast, and is logged.
   */
  async function upload(target: GitHubAttachmentTarget): Promise<void> {
    const api = store.getApi();
    const todo = [...toSend.value];
    if (!todo.length || uploading.value) return;
    if (!api?.addGitHubIssueAttachments) return;
    uploading.value = true;
    failure.value = "";
    batch.value = todo;
    for (const file of todo) {
      file.state = "sending";
      file.message = "";
    }
    try {
      const payloadFiles = [];
      for (const item of todo) {
        payloadFiles.push({ name: item.name, data: bytesToBase64(new Uint8Array(await item.file.arrayBuffer())) });
      }
      const started = await api.addGitHubIssueAttachments({
        connectionId: connectionId(),
        repository: target.repository,
        issueNumber: target.issueNumber,
        files: payloadFiles,
      });
      operationId.value = started.operationId;
      const outcome = await waitForOperation(started.operationId, todo);
      if (outcome.kind !== OPERATION_KIND_GITHUB_ISSUE_ATTACHMENTS) throw new Error("Unexpected operation result.");
      settle(todo, operationResult(outcome, todo));
      const problems = todo.filter((file) => file.state === "failed" || file.state === "uncertain");
      if (problems.length) {
        rlog("warn", "[github-attachments] some files were not uploaded", {
          repository: target.repository,
          issueNumber: target.issueNumber,
          failed: problems.filter((file) => file.state === "failed").length,
          uncertain: problems.filter((file) => file.state === "uncertain").length,
        });
      }
    } catch (cause) {
      const message = userFacingMessage(cause, "The attachments could not be uploaded.");
      failure.value = message;
      for (const file of todo) {
        file.state = "failed";
        file.message = message;
      }
      // One surface, one log line: every file shows the message in the card.
      rlog("warn", "[github-attachments] upload could not start", { message });
    } finally {
      uploading.value = false;
      operationId.value = "";
    }
  }

  onBeforeUnmount(() => {
    disposed = true;
  });

  return {
    files,
    status,
    checking,
    uploading,
    progress,
    failure,
    supported,
    usable,
    validFiles,
    toSend,
    failedFiles,
    uncertainFiles,
    uploadedCount,
    activate,
    checkStatus,
    addFiles,
    handlePaste,
    remove,
    reset,
    upload,
  };
}

export type GitHubAttachmentDraft = ReturnType<typeof useGitHubAttachmentDraft>;
