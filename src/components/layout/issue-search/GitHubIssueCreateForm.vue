<template>
  <article
    v-if="issueCreation"
    class="jira-header-search__github-issue jira-header-search__github-card"
    @keydown.esc.stop="closeGitHubIssueCreation"
  >
    <h3>New GitHub issue</h3>
    <p class="jira-header-search__meta">GitHub account · {{ issueCreation.account }} · {{ issueCreation.host }}</p>
    <p
      v-if="issueCreationNotice"
      :role="issueCreationNoticeIsError ? 'alert' : 'status'"
      class="jira-header-search__notice"
      :class="{ 'jira-header-search__notice--error': issueCreationNoticeIsError }"
    >
      {{ issueCreationNotice }}
    </p>
    <template v-if="issueCreationResult?.state === 'created'">
      <a :href="issueCreationResult.issue.url" target="_blank" rel="noopener noreferrer">
        {{ issueCreationResult.issue.repository }}#{{ issueCreationResult.issue.number }}
      </a>
      <GitHubAttachmentsCard
        v-if="createAttachments.files.value.length"
        v-model:open="createAttachmentsOpen"
        :draft="createAttachments"
        mode="create"
        :target="createdAttachmentTarget"
        :issue-url="issueCreationResult.issue.url"
        locked
      />
    </template>
    <template v-else-if="issueCreationResult?.state === 'uncertain'">
      <h4>{{ issueCreation.title }}</h4>
      <pre v-if="issueCreation.body">{{ issueCreation.body }}</pre>
      <a :href="issueCreationResult.repositoryUrl" target="_blank" rel="noopener noreferrer">
        Check repository issues on GitHub
      </a>
    </template>
    <form
      v-else
      class="jira-header-search__github-edit jira-header-search__new-issue"
      @submit.prevent="submitGitHubIssueCreation"
      @paste="onCreateFormPaste"
    >
      <label>
        <span>Repository</span>
        <GitHubRepositoryCombobox
          v-model="issueCreation.repository"
          :connection-id="githubAccountId"
          aria-label="Repository"
          placeholder="owner/repo"
          maxlength="200"
          required
          :disabled="savingIssueCreation"
        />
      </label>
      <label>
        <span>Title</span>
        <input
          v-model="issueCreation.title"
          class="input"
          type="text"
          maxlength="256"
          required
          :disabled="savingIssueCreation"
        />
      </label>
      <label>
        <span>Description</span>
        <textarea
          v-model="issueCreation.body"
          class="input textarea"
          :maxlength="gitHubIssueBodyLimit"
          rows="5"
          :disabled="savingIssueCreation"
        />
      </label>
      <GitHubAttachmentsCard
        v-model:open="createAttachmentsOpen"
        :draft="createAttachments"
        mode="create"
        :disabled="savingIssueCreation"
      />
      <footer class="dialog__footer dialog__footer--end">
        <button
          type="button"
          class="button button--ghost"
          :disabled="savingIssueCreation"
          :title="issueCreationNeedsReview ? 'Close the new issue form' : 'Discard the new issue'"
          @click="closeGitHubIssueCreation"
        >
          {{ issueCreationNeedsReview ? "Close" : "Cancel" }}
        </button>
        <button
          type="submit"
          class="button"
          :disabled="savingIssueCreation || issueCreationNeedsReview"
          title="Create this issue on GitHub"
        >
          {{ savingIssueCreation ? "Creating…" : "Create issue" }}
        </button>
      </footer>
    </form>
    <footer
      v-if="issueCreationResult?.state === 'created' || issueCreationResult?.state === 'uncertain'"
      class="dialog__footer dialog__footer--end"
    >
      <button
        type="button"
        class="button button--ghost"
        :disabled="savingIssueCreation"
        title="Close and go back to the search"
        @click="closeGitHubIssueCreation"
      >
        Close
      </button>
      <button
        v-if="issueCreationResult?.state === 'created'"
        type="button"
        :class="['button', canStartGitHubDevelopment && 'button--ghost']"
        title="Show the new issue here"
        @click="viewCreatedGitHubIssue"
      >
        View issue
      </button>
      <button
        v-if="issueCreationResult?.state === 'created' && canStartGitHubDevelopment"
        type="button"
        class="button"
        title="Create a branch and a workspace for this issue."
        @click="startDevelopmentFromCreatedGitHubIssue"
      >
        Start development
      </button>
    </footer>
  </article>
</template>

<script setup lang="ts">
import GitHubAttachmentsCard from "../../common/GitHubAttachmentsCard.vue";
import GitHubRepositoryCombobox from "../../common/GitHubRepositoryCombobox.vue";
import { gitHubIssueBodyLimit } from "../../../../electron/shared/github-issue.js";
import { useIssueSearchContext } from "./issue-search-context.js";

const {
  issueCreation,
  closeGitHubIssueCreation,
  issueCreationNotice,
  issueCreationNoticeIsError,
  issueCreationResult,
  createAttachments,
  createAttachmentsOpen,
  createdAttachmentTarget,
  submitGitHubIssueCreation,
  onCreateFormPaste,
  githubAccountId,
  savingIssueCreation,
  issueCreationNeedsReview,
  canStartGitHubDevelopment,
  viewCreatedGitHubIssue,
  startDevelopmentFromCreatedGitHubIssue,
} = useIssueSearchContext();
</script>

<style scoped src="./jira-header-search.css"></style>
