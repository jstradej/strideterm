import { ref, shallowRef } from "vue";
import { MAX_BATCH_SIZE } from "../../electron/shared/issue-development.js";

export function useDevelopmentIssueSelection<T>(identity: (_issue: T) => string, group: (_issue: T) => string) {
  const selecting = ref(false);
  const batchSelection = shallowRef<T[]>([]);

  function isSelected(issue: T) {
    return batchSelection.value.some((entry) => identity(entry) === identity(issue));
  }
  function canSelect(issue: T) {
    const first = batchSelection.value[0];
    return (
      isSelected(issue) ||
      Boolean(
        identity(issue) &&
        group(issue) &&
        (!first || (batchSelection.value.length < MAX_BATCH_SIZE && group(first) === group(issue))),
      )
    );
  }
  function toggleIssue(issue: T) {
    if (isSelected(issue))
      batchSelection.value = batchSelection.value.filter((entry) => identity(entry) !== identity(issue));
    else if (canSelect(issue)) batchSelection.value = [...batchSelection.value, issue];
  }
  function clearSelection() {
    selecting.value = false;
    batchSelection.value = [];
  }
  function toggleSelection() {
    if (selecting.value) clearSelection();
    else selecting.value = true;
  }
  return { selecting, batchSelection, isSelected, canSelect, toggleIssue, clearSelection, toggleSelection };
}
