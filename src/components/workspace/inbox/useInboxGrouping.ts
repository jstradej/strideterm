import { computed } from "vue";
import { daysSince, isUnread } from "../prRowFormat.js";
import type { useInboxPaneState } from "./useInboxPaneState.js";
import type { useInboxFilters } from "./useInboxFilters.js";
import type { InboxItem } from "./useInboxFilters.js";

export type GroupRow =
  | { id: string; type: "row"; item: InboxItem }
  | { id: string; type: "toggle"; open: boolean; label: string; sub: string };
export interface InboxGroupingDeps
  extends
    Pick<ReturnType<typeof useInboxPaneState>, "ui" | "inbox" | "activeTab">,
    Pick<
      ReturnType<typeof useInboxFilters>,
      "matchesActiveFilters" | "sortItems" | "activityOf" | "olderOpenGroups" | "tabItems" | "repoKey"
    > {}

export function useInboxGrouping(ctx: InboxGroupingDeps) {
  const { ui, inbox, matchesActiveFilters, activeTab, sortItems, activityOf, olderOpenGroups, tabItems, repoKey } = ctx;

  // Sub-buckets for the "Needs attention" tab (Azure DevOps and GitLab): route reviews-of-mine /
  // commented-on / mine-as-author into the same screen but split by source.
  // First-match wins (no double-counting); the catch-all "other" bucket
  // always returns true so anything that didn't match earlier falls through.
  const attentionBuckets = [
    {
      bucket: "reviewer",
      label: "You were asked to review",
      hint: "PRs where you are an explicit reviewer with new activity since you last looked.",
      test: (item: { role?: string }) => item.role === "reviewer",
    },
    {
      bucket: "author",
      label: "Your PRs need a look",
      hint: "Pull requests you opened that received a vote, comment, or build update since you last visited.",
      test: (item: { role?: string }) => item.role === "author",
    },
    {
      bucket: "comments",
      label: "New comments on PRs you watch",
      hint: "Comments / replies on pull requests you neither own nor review but follow.",
      test: (item: { role?: string; attentionReason?: string }) =>
        item.role !== "reviewer" && item.role !== "author" && /comment|reply|mention/i.test(item.attentionReason || ""),
    },
    {
      bucket: "other",
      label: "Other activity",
      hint: "Everything else flagged for your attention (build status changes, conflict, etc.).",
      test: () => true,
    },
  ];

  const reasonBuckets = [
    {
      bucket: "waiting-review",
      label: "Waiting for your review",
      hint: "You (or a group you belong to) were asked to review, or the PR changed after your vote.",
      codes: ["review-requested", "group-review-requested", "push-after-approval", "push-after-feedback"],
      // The heading says it; a "Your review" chip on every row only repeats it.
      implied: ["review-requested"],
    },
    {
      bucket: "yours",
      label: "Your pull requests",
      hint: "Pull requests you opened that need changes, have conflicts or failed to merge.",
      codes: ["changes-requested", "conflicts", "merge-failed"],
    },
    { bucket: "replies", label: "Replies to you", hint: "Someone replied to your comments.", codes: ["replies"] },
    {
      bucket: "other",
      label: "Other activity",
      hint: "Everything else flagged for your attention.",
      codes: [] as string[],
    },
  ];

  const attentionGroupedItems = computed(() => {
    if (!ui.value?.hasAttentionBuckets) return [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const items: any[] = [...(inbox.value.needsAttention || [])].filter(matchesActiveFilters);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const buckets: { bucket: string; label: string; hint: string; implied?: string[]; items: any[] }[] =
      attentionBuckets.map((b) => ({
        bucket: b.bucket,
        label: b.label,
        hint: b.hint,
        items: [],
      }));
    if (items.some((item) => Array.isArray(item.attentionReasons) && item.attentionReasons.length)) {
      const byCode = reasonBuckets.map((b) => ({
        bucket: b.bucket,
        label: b.label,
        hint: b.hint,
        implied: b.implied,
        items: [] as typeof items,
      }));
      for (const item of items) {
        const code = item.attentionReasons?.[0]?.code;
        const index = reasonBuckets.findIndex((b) => b.codes.includes(code));
        byCode[index === -1 ? byCode.length - 1 : index].items.push(item);
      }
      return byCode.filter((b) => b.items.length);
    }
    outer: for (const item of items) {
      for (let i = 0; i < attentionBuckets.length; i++) {
        if (attentionBuckets[i].test(item)) {
          buckets[i].items.push(item);
          continue outer;
        }
      }
    }
    return buckets.filter((b) => b.items.length);
  });

  const OLDER_THAN_DAYS = 30;

  function buildGroup(
    base: {
      key: string;
      kind: "repo" | "bucket";
      project: string;
      label: string;
      hint: string;
      impliedReasonCodes?: string[];
    },
    items: InboxItem[],
  ) {
    const key = `${activeTab.value}:${base.key}`;
    const recent: InboxItem[] = [];
    const older: InboxItem[] = [];
    for (const item of sortItems(items)) {
      ((daysSince(activityOf(item)) ?? 0) >= OLDER_THAN_DAYS ? older : recent).push(item);
    }
    const asRow = (item: InboxItem): GroupRow => ({ id: item.prKey, type: "row", item });
    const rows: GroupRow[] = recent.map(asRow);
    if (older.length) {
      const open = olderOpenGroups.has(key);
      const days = older.map((item) => Math.floor(daysSince(activityOf(item)) ?? 0));
      const newest = Math.min(...days);
      const oldest = Math.max(...days);
      rows.push({
        id: `older:${key}`,
        type: "toggle",
        open,
        label: open ? `Hide ${older.length} older pull requests` : `${older.length} older than ${OLDER_THAN_DAYS} days`,
        sub: open ? "" : `· last activity ${newest === oldest ? `${newest} d` : `${newest} d – ${oldest} d`} ago`,
      });
      if (open) rows.push(...older.map(asRow));
    }
    return {
      ...base,
      key,
      items,
      rows,
      unread: items.filter(isUnread).length,
      attention: items.filter((item) => item.hasAttention).length,
    };
  }

  // The "Needs attention" tab of Azure DevOps and GitLab groups by why a PR needs attention; every other tab (and
  // GitHub) groups by repository.
  const displayGroups = computed(() => {
    if (ui.value?.hasAttentionBuckets && activeTab.value === "attention") {
      return attentionGroupedItems.value.map((bucket) =>
        buildGroup(
          {
            key: bucket.bucket,
            kind: "bucket",
            project: "",
            label: bucket.label,
            hint: bucket.hint,
            impliedReasonCodes: bucket.implied,
          },
          bucket.items,
        ),
      );
    }
    const groups = new Map<string, InboxItem[]>();
    for (const item of tabItems(activeTab.value).filter(matchesActiveFilters) as InboxItem[]) {
      const repo = repoKey(item);
      if (!groups.has(repo)) groups.set(repo, []);
      groups.get(repo)!.push(item);
    }
    return [...groups.entries()].map(([repo, items]) => {
      const first = items[0];
      // GitHub: owner / repo. GitLab: the group path (any number of subgroups) / project, split at the last slash.
      const split = ui.value?.repoOwnerSplit ?? "none";
      const slash = split === "last-slash" ? repo.lastIndexOf("/") : repo.indexOf("/");
      const [project, name] =
        split === "none"
          ? [first.project?.name || "", first.repository?.name || ""]
          : slash < 0
            ? ["", repo]
            : [repo.slice(0, slash), repo.slice(slash + 1)];
      return buildGroup({ key: repo, kind: "repo", project, label: name, hint: "" }, items);
    });
  });

  return { displayGroups };
}
