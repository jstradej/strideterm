import { rlog } from "../../../lib/renderer-log.js";
import { computed, ref } from "vue";
import { useGitHubAttachmentDraft, type GitHubTextFile } from "../../../composables/useGitHubAttachmentDraft.js";
import { formatGitHubTextFileBlock } from "../../../../electron/shared/github-issue-attachments.js";
import { gitHubIssueBodyLimit, type GitHubIssue } from "../../../../electron/shared/github-issue.js";
import type { useIssueSearchState } from "./useIssueSearchState.js";
import type { useGitHubIssueEdit } from "./useGitHubIssueEdit.js";

export interface GitHubIssueAttachmentsDeps
  extends
    Pick<
      ReturnType<typeof useIssueSearchState>,
      | "githubAccountId"
      | "selectedGitHubIssue"
      | "issueCreation"
      | "issueCreationResult"
      | "issueCommentDraft"
      | "notifications"
      | "store"
      | "githubConnections"
      | "issueCreationNotice"
      | "failIssueCreationNotice"
    >,
    Pick<ReturnType<typeof useGitHubIssueEdit>, "canEditGitHubIssue" | "issueEditDraft" | "startGitHubIssueEdit"> {}

export function useGitHubIssueAttachments(ctx: GitHubIssueAttachmentsDeps) {
  const {
    githubAccountId,
    selectedGitHubIssue,
    issueCreation,
    issueCreationResult,
    canEditGitHubIssue,
    issueCommentDraft,
    notifications,
    store,
    issueEditDraft,
    startGitHubIssueEdit,
    githubConnections,
    issueCreationNotice,
    failIssueCreationNotice,
  } = ctx;

  // Attachments go through the user's own `gh` login, after the issue exists: see GitHubAttachmentsCard.
  const createAttachments = useGitHubAttachmentDraft(() => githubAccountId.value, {
    offerTextFiles: (textFiles) => offerTextFiles(textFiles, "create"),
  });
  const createAttachmentsOpen = ref(false);
  const createdAttachmentTarget = ref<{ repository: string; issueNumber: number } | null>(null);
  const detailAttachments = useGitHubAttachmentDraft(
    () => selectedGitHubIssue.value?.connectionId || githubAccountId.value,
    { offerTextFiles: (textFiles) => offerTextFiles(textFiles, "detail") },
  );

  /** Where a text file's content goes: the new issue's description, the open issue's description, or a comment. */
  function textFileDestination(form: "create" | "detail"): "description" | "comment" | undefined {
    if (form === "create") return issueCreation.value && !issueCreationResult.value ? "description" : undefined;
    const issue = selectedGitHubIssue.value;
    if (!issue) return undefined;
    const bodyEditable = issue.permissions?.edit !== false && issue.body !== undefined && !issue.bodyTruncated;
    return bodyEditable && canEditGitHubIssue.value && issueCommentDraft.value === null ? "description" : "comment";
  }

  /**
   * `gh` attaches images and videos only, so a text file is offered as text: after the user agrees, its content is
   * appended to the description (or a comment) as a collapsed block, and saved with the rest of that form.
   */
  function textFilesNotInserted(names: string[], reason: string): void {
    notifications.showError(`${names.length === 1 ? names[0] : "The files"} not added`, new Error(reason));
  }

  function offerTextFiles(textFiles: GitHubTextFile[], form: "create" | "detail"): void {
    const names = textFiles.map(({ name }) => name);
    const destination = textFileDestination(form);
    if (!destination) {
      textFilesNotInserted(
        names,
        "The issue form was closed while the file was read. Open it again and add the file there.",
      );
      return;
    }
    const listed = names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
    const target = destination === "description" ? "the issue description" : "a new comment";
    store.openDialog("ConfirmDialog", {
      eyebrow: "GitHub attachments",
      title: "GitHub can't attach this file type",
      message: `GitHub accepts only images and videos as attachments here, so ${listed} can't be attached. Insert ${names.length === 1 ? "its" : "their"} content into ${target} instead? Each file becomes a collapsed section with its name.`,
      confirmLabel: destination === "description" ? "Insert into description" : "Insert into comment",
      onCancel: () => store.closeDialog(),
      onConfirm: () => {
        store.closeDialog();
        insertTextFiles(textFiles, form, destination);
      },
    });
  }

  /** Inserts into the destination the user agreed to; never into another one when that one can no longer take it. */
  function insertTextFiles(
    textFiles: GitHubTextFile[],
    form: "create" | "detail",
    destination: "description" | "comment",
  ): void {
    const names = textFiles.map(({ name }) => name);
    if (!textFileDestination(form)) {
      textFilesNotInserted(names, "The issue form was closed. Open it again and add the file there.");
      return;
    }
    if (form === "detail" && destination === "description" && !issueEditDraft.value) {
      startGitHubIssueEdit();
      if (!issueEditDraft.value) {
        textFilesNotInserted(
          names,
          "The issue description can't be edited right now. Wait a moment and add the file again.",
        );
        return;
      }
    }
    const current =
      form === "create"
        ? (issueCreation.value?.body ?? "")
        : destination === "description"
          ? (issueEditDraft.value?.body ?? "")
          : (issueCommentDraft.value ?? "");
    const blocks = textFiles.map(({ name, text }) => formatGitHubTextFileBlock(name, text));
    const next = [current.replace(/\s+$/, ""), ...blocks].filter(Boolean).join("\n\n");
    if (next.length > gitHubIssueBodyLimit) {
      notifications.showError(
        "The file is too long for GitHub",
        new Error(
          `With the file, the text would have ${next.length.toLocaleString()} characters; GitHub allows ${gitHubIssueBodyLimit.toLocaleString()}. Attach a shorter excerpt, or add the file on GitHub.`,
        ),
      );
      return;
    }
    if (form === "create" && issueCreation.value) issueCreation.value.body = next;
    else if (destination === "description") issueEditDraft.value!.body = next;
    else issueCommentDraft.value = next;
  }
  const detailAttachmentsOpen = ref(false);
  const commentsOpen = ref(false);
  const selectedGitHubHost = computed(() => {
    const account = githubConnections.value.find(({ id }) => id === selectedGitHubIssue.value?.connectionId);
    return URL.parse(account?.hostUrl || "https://github.com")?.host || "github.com";
  });
  const detailAttachmentTarget = computed(() =>
    selectedGitHubIssue.value
      ? { repository: selectedGitHubIssue.value.repository, issueNumber: selectedGitHubIssue.value.number }
      : null,
  );

  function onCreateFormPaste(event: ClipboardEvent): void {
    if (![...(event.clipboardData?.files ?? [])].length) return;
    if (!createAttachments.supported.value) {
      // No attachments card here (phone): say so instead of dropping the file in silence.
      rlog("warn", "[github-issue] pasted file cannot be attached from this device", { action: "paste" });
      failIssueCreationNotice("Files cannot be attached from this device. Add them to the issue from the desktop.");
      return;
    }
    createAttachmentsOpen.value = true;
    createAttachments.handlePaste(event);
  }

  // Resolves to true only when every file was uploaded.
  async function uploadCreatedIssueAttachments(issue: GitHubIssue): Promise<boolean> {
    const target = { repository: issue.repository, issueNumber: issue.number };
    createdAttachmentTarget.value = target;
    createAttachmentsOpen.value = true;
    if (!createAttachments.status.value) await createAttachments.checkStatus();
    if (!createAttachments.usable.value) {
      issueCreationNotice.value =
        "Issue created without its attachments: the GitHub CLI is not ready. Fix it below, then upload them.";
      return false;
    }
    await createAttachments.upload(target);
    const incomplete = createAttachments.failedFiles.value.length || createAttachments.uncertainFiles.value.length;
    issueCreationNotice.value = incomplete
      ? "Issue created. Some attachments were not uploaded."
      : "Issue created and attachments uploaded.";
    return !incomplete;
  }

  return {
    createAttachments,
    createAttachmentsOpen,
    createdAttachmentTarget,
    detailAttachments,
    detailAttachmentsOpen,
    commentsOpen,
    selectedGitHubHost,
    detailAttachmentTarget,
    onCreateFormPaste,
    uploadCreatedIssueAttachments,
  };
}
