import { computed, ref, watch } from "vue";
import { useDevelopmentIssueSelection } from "../../../../composables/useDevelopmentIssueSelection.js";
import { supportsDevelopmentBatch } from "../../../../lib/issue-development.js";
import { jiraIssueProjectKey } from "../jira-branch-name.js";
import { useJiraPaneContext } from "./jira-pane-context.js";
import type { JiraIssue } from "./jira-pane-types.js";

export function useJiraBatchSelection() {
  const { connectionId, hasBranchConnections, openIssue, openBranchBatch, selected, store } = useJiraPaneContext();
  const canSelectBatch = computed(
    () => hasBranchConnections.value && supportsDevelopmentBatch(store.getApi(), store.payload),
  );
  const selection = useDevelopmentIssueSelection<JiraIssue>(
    (issue) => (issue.ref ? JSON.stringify([issue.ref.connectionId, issue.ref.issueId]) : ""),
    (issue) => (issue.ref ? JSON.stringify([issue.ref.connectionId, jiraIssueProjectKey(issue)]) : ""),
  );
  const preparingBatch = ref(false);
  watch([() => store.myActiveProfileId, connectionId, canSelectBatch], selection.clearSelection);

  async function configureBatch() {
    const issues = selection.batchSelection.value;
    const first = issues[0];
    if (!first?.ref || issues.length < 2 || !canSelectBatch.value || preparingBatch.value) return;
    preparingBatch.value = true;
    try {
      if (
        first.ref.issueId !== selected.value?.ref?.issueId ||
        first.ref.connectionId !== selected.value.ref.connectionId
      )
        await openIssue(first);
      if (selection.batchSelection.value === issues && canSelectBatch.value) {
        await openBranchBatch(issues);
        selection.clearSelection();
      }
    } finally {
      preparingBatch.value = false;
    }
  }
  return { ...selection, canSelectBatch, preparingBatch, configureBatch };
}
