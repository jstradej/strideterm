import { computed, reactive, ref, nextTick } from "vue";
import { PR_ICONS } from "../prRowFormat.js";
import { type ReviewWorkspaceKind } from "../../../../electron/shared/review-providers.js";
import type { useInboxPaneState } from "./useInboxPaneState.js";
import type { InboxShared } from "./inbox-context.js";

export type SortMode = "activity" | "attention" | "created";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type InboxItem = Record<string, any>;
export interface InboxFiltersDeps extends Pick<
  ReturnType<typeof useInboxPaneState>,
  "providerId" | "ui" | "appStore" | "notifications" | "activeTab" | "repoFilter" | "inboxTabs" | "inbox"
> {
  props: { workspaceId: string; showHeader?: boolean; provider: ReviewWorkspaceKind };
  shared: InboxShared;
}

export function useInboxFilters(ctx: InboxFiltersDeps) {
  const { props, shared, providerId, ui, appStore, notifications, activeTab, repoFilter, inboxTabs, inbox } = ctx;

  const authorFilter = ref<string[]>([]);
  const SORT_MODES: SortMode[] = ["activity", "attention", "created"];
  const SORT_OPTIONS: { value: SortMode; label: string }[] = [
    { value: "activity", label: "Last activity" },
    { value: "attention", label: "Needs attention first" },
    { value: "created", label: "Created" },
  ];
  const sortMode = ref<SortMode>("activity");
  const hideDrafts = ref(false);
  const inboxQuery = ref("");
  const inboxQueryTerms = computed(() => inboxQuery.value.toLowerCase().trim().split(/\s+/).filter(Boolean));
  // Names of picked authors, so a restored pick still reads as a name while that author has no PR in the inbox.
  const savedAuthorNames = ref(new Map<string, string>());
  const savedInboxTabs = ["all", "attention", "needs-review", "my-prs"] as const;
  const savedInboxViewLimit = 20;
  type SavedInboxTab = (typeof savedInboxTabs)[number];
  interface SavedInboxView {
    name: string;
    tab: SavedInboxTab;
    repos: string[];
    sort: SortMode;
    hideDrafts: boolean;
    query: string;
  }
  // Keep the GitHub key stable for existing saved views; each provider gets its own namespace.
  const savedInboxViewsKey = computed(() => {
    if (!providerId.value || !ui.value?.hasSavedInboxViews) return "";
    return `strideterm.${providerId.value}-inbox-views.${encodeURIComponent(JSON.stringify([appStore.myActiveProfileId || "default", props.workspaceId]))}`;
  });
  const savedInboxViews = ref<SavedInboxView[]>([]);
  const inboxViewName = ref("");
  const existingInboxView = computed(() =>
    savedInboxViews.value.some((view) => view.name.toLowerCase() === inboxViewName.value.toLowerCase()),
  );
  const canSaveInboxView = computed(
    () =>
      Boolean(inboxViewName.value) && (existingInboxView.value || savedInboxViews.value.length < savedInboxViewLimit),
  );

  function readInboxViews(key: string): SavedInboxView[] {
    if (!key) return [];
    try {
      const stored: unknown = JSON.parse(localStorage.getItem(key) || "[]");
      if (!Array.isArray(stored)) return [];
      const views = new Map<string, SavedInboxView>();
      for (const value of stored.slice(0, savedInboxViewLimit)) {
        if (!value || typeof value !== "object") continue;
        const { name, tab, repos, sort, hideDrafts: drafts, query } = value as Partial<SavedInboxView>;
        if (typeof name !== "string" || !name.trim() || name.length > 60 || !tab || !savedInboxTabs.includes(tab))
          continue;
        views.set(name.toLowerCase(), {
          name,
          tab,
          repos: stringList(repos),
          sort: sort && SORT_MODES.includes(sort) ? sort : "activity",
          hideDrafts: drafts === true,
          query: typeof query === "string" ? query.slice(0, 120) : "",
        });
      }
      return [...views.values()];
    } catch {
      return [];
    }
  }

  function writeInboxViews(views: SavedInboxView[]) {
    const key = savedInboxViewsKey.value;
    if (!key || views.length > savedInboxViewLimit) return;
    try {
      if (views.length) localStorage.setItem(key, JSON.stringify(views));
      else localStorage.removeItem(key);
      savedInboxViews.value = views;
    } catch (error) {
      notifications.showError("Could not update saved inbox views", error);
    }
  }
  function saveInboxView() {
    const tab = savedInboxTabs.find((entry) => entry === activeTab.value);
    const name = inboxViewName.value;
    if (!tab || !name || name.length > 60) return;
    const views = readInboxViews(savedInboxViewsKey.value);
    const view = {
      name,
      tab,
      repos: [...repoFilter.value],
      sort: sortMode.value,
      hideDrafts: hideDrafts.value,
      query: inboxQuery.value.trim(),
    };
    writeInboxViews([view, ...views.filter((entry) => entry.name.toLowerCase() !== name.toLowerCase())]);
  }
  function removeInboxView(name: string) {
    writeInboxViews(readInboxViews(savedInboxViewsKey.value).filter((entry) => entry.name !== name));
  }
  // The saved views open as a menu from the filter bar; picking one or clicking elsewhere closes it.
  const inboxViewsOpen = ref(false);
  const inboxViewsMenu = ref<HTMLElement | null>(null);
  // A function ref: the filter bar sits inside the v-for over the tabs, where a plain ref would collect an array.
  function setInboxViewsMenu(el: unknown) {
    inboxViewsMenu.value = el instanceof HTMLElement ? el : null;
  }
  function applyInboxView(view: SavedInboxView) {
    inboxViewsOpen.value = false;
    activeTab.value = view.tab;
    repoFilter.value = [...view.repos];
    sortMode.value = view.sort;
    hideDrafts.value = view.hideDrafts;
    inboxQuery.value = view.query;
    inboxViewName.value = view.name;
  }

  function toggled(list: string[], key: string): string[] {
    return list.includes(key) ? list.filter((entry) => entry !== key) : [...list, key];
  }

  // The filters are this client's view preference — the desktop and a phone each keep their own — remembered
  // per inbox workspace, so the next start opens the inbox the way it was left.
  const FILTERS_STORAGE_PREFIX = "strideterm-inbox-filters-v1:";

  function stringList(value: unknown): string[] {
    return Array.isArray(value)
      ? value.filter((entry): entry is string => typeof entry === "string" && entry !== "")
      : [];
  }

  function loadFilters(workspaceId: string) {
    let saved: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(localStorage.getItem(FILTERS_STORAGE_PREFIX + workspaceId) || "{}");
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) saved = parsed as Record<string, unknown>;
    } catch {
      // No storage, or an unreadable entry: start unfiltered.
    }
    repoFilter.value = stringList(saved.repos);
    authorFilter.value = stringList(saved.authors);
    const names = saved.authorNames;
    savedAuthorNames.value = new Map(
      names && typeof names === "object"
        ? Object.entries(names).filter((entry): entry is [string, string] => typeof entry[1] === "string")
        : [],
    );
    sortMode.value = SORT_MODES.includes(saved.sort as SortMode) ? (saved.sort as SortMode) : "activity";
    hideDrafts.value = saved.hideDrafts === true;
  }

  const inboxRoot = ref<HTMLElement | null>(null);
  const focusedPr = ref<{ prKey: string; connectionId: string } | null>(null);

  const activeTabInfo = computed(() => inboxTabs.value.find((t) => t.id === activeTab.value) || inboxTabs.value[0]);

  function tabItems(tabId: string) {
    if (tabId === "all") return inbox.value.recentlyUpdated || [];
    if (tabId === "attention") return inbox.value.needsAttention || [];
    if (tabId === "needs-review") return inbox.value.needsMyReview || [];
    if (tabId === "my-prs") return inbox.value.myPullRequests || [];
    return [];
  }

  // Azure groups by project/repository; GitHub identifies a repo by its full "owner/repo" name and GitLab by its full
  // project path (`group/sub/project`) — the providers' summaries don't share a repository shape, so the key has to
  // branch on provider.
  function repoKey(item: { project?: { name?: string }; repository?: { name?: string; fullName?: string } }) {
    if (ui.value?.repoOwnerSplit !== "none") return item.repository?.fullName || "";
    return `${item.project?.name || ""}/${item.repository?.name || ""}`;
  }

  const icons = PR_ICONS;

  const collapsedGroups = reactive(new Set<string>());
  const olderOpenGroups = reactive(new Set<string>());

  function isDraftItem(item: InboxItem) {
    return Boolean(item.pullRequest?.isDraft || item.pullRequest?.draft);
  }

  function timeOf(value: unknown) {
    const ms = Date.parse(value as string);
    return Number.isNaN(ms) ? 0 : ms;
  }

  function activityOf(item: InboxItem) {
    return item.lastActivityAt || item.lastRemoteActivityAt;
  }

  function createdOf(item: InboxItem) {
    return item.pullRequest?.creationDate || item.pullRequest?.createdAt;
  }

  // Items the repo / author facets are computed from: the whole inbox minus
  // whatever Hide drafts removes, so a chip's count matches what it filters to.
  function facetItems(): InboxItem[] {
    const all: InboxItem[] = inbox.value.recentlyUpdated || [];
    return hideDrafts.value ? all.filter((item) => !isDraftItem(item)) : all;
  }

  // Repo names offered as filter chips. Azure facets them against the author
  // filter (only repos with PRs by the selected authors show up, and vice versa
  // for authorOptions below) — GitHub has no author filter, so it's unfaceted.
  // A picked repo is always offered, even with no PR right now: an active filter
  // must stay visible, never hide the list silently.
  const repoNames = computed(() => {
    const all = facetItems();
    const items =
      ui.value?.hasAuthorFilter && authorFilter.value.length
        ? all.filter((item) => authorFilter.value.includes(authorKey(item)))
        : all;
    return [...new Set([...items.map(repoKey), ...repoFilter.value])].sort();
  });

  // When every Azure repo lives in one project the project becomes the row
  // prefix and the chips only carry the repo name.
  const repoPrefix = computed(() => {
    if (!ui.value?.hasProjectLevel) return "";
    const projects = new Set(repoNames.value.map((key) => key.split("/")[0]));
    return projects.size === 1 && repoNames.value.length ? `${[...projects][0]} /` : "";
  });

  const repoChips = computed(() =>
    repoNames.value.map((key) => ({
      key,
      label: repoPrefix.value ? key.slice(key.indexOf("/") + 1) : key,
    })),
  );

  function authorKey(item: { author?: { id?: string; uniqueName?: string; login?: string; displayName?: string } }) {
    const author = item.author || {};
    return author.id || author.uniqueName || author.login || author.displayName || "unknown-author";
  }

  // Author filter (Azure DevOps and GitLab — GitHub's inbox has no author-filter axis).
  // The current user comes first as "You", then by PR count, then by name.
  const authorOptions = computed(() => {
    if (!ui.value?.hasAuthorFilter) return [];
    const authors = new Map<
      string,
      { key: string; name: string; label: string; uniqueName: string; login: string; count: number; isMe: boolean }
    >();
    for (const item of facetItems()) {
      if (repoFilter.value.length && !repoFilter.value.includes(repoKey(item))) continue;
      const key = authorKey(item);
      let entry = authors.get(key);
      if (!entry) {
        const name = item.author?.displayName || item.author?.uniqueName || "Unknown author";
        entry = {
          key,
          name,
          label: name,
          uniqueName: item.author?.uniqueName || "",
          login: item.author?.login || "",
          count: 0,
          isMe: false,
        };
        authors.set(key, entry);
      }
      entry.count++;
      if (item.role === "author") {
        entry.isMe = true;
        entry.label = "You";
      }
    }
    // Like a picked repo, a picked author stays on offer with no matching PR.
    for (const key of authorFilter.value) {
      if (authors.has(key)) continue;
      const name = authorNameOf(key);
      authors.set(key, { key, name, label: name, uniqueName: "", login: "", count: 0, isMe: false });
    }
    return [...authors.values()].sort(
      (a, b) => Number(b.isMe) - Number(a.isMe) || b.count - a.count || a.name.localeCompare(b.name),
    );
  });

  function authorNameOf(key: string): string {
    const item = (inbox.value.recentlyUpdated || []).find((entry: InboxItem) => authorKey(entry) === key);
    return (
      item?.author?.displayName ||
      item?.author?.uniqueName ||
      item?.author?.login ||
      savedAuthorNames.value.get(key) ||
      "Unknown author"
    );
  }

  // Author chips are fitted to the row: the ones that do not fit move into the
  // "+N more" picker. `null` means "show them all" (not measured / no layout).
  const authorFit = ref<number | null>(null);
  const visibleAuthors = computed(() =>
    authorFit.value == null ? authorOptions.value : authorOptions.value.slice(0, authorFit.value),
  );
  const overflowAuthors = computed(() => (authorFit.value == null ? [] : authorOptions.value.slice(authorFit.value)));
  const overflowSelected = computed(() =>
    overflowAuthors.value.filter((author) => authorFilter.value.includes(author.key)),
  );
  const overflowChipLabel = computed(() => {
    const picked = overflowSelected.value;
    if (picked.length === 1) return picked[0].label;
    return picked.length ? `+${picked.length} authors` : `+${overflowAuthors.value.length} more`;
  });

  const overflowOptions = computed(() => [
    { value: "", label: `+${overflowAuthors.value.length} more` },
    ...overflowAuthors.value.map((author) => ({
      value: author.key,
      label: `${authorFilter.value.includes(author.key) ? "✓ " : ""}${author.label} (${author.count})`,
    })),
  ]);

  // The picker's own value never moves off "+N more", so the same author can be picked again to remove them.
  function onOverflowPick(value: string | number) {
    if (value) authorFilter.value = toggled(authorFilter.value, String(value));
  }

  let authorGroupEl: HTMLElement | null = null;
  let measureEl: HTMLElement | null = null;
  let measurePending = false;

  function scheduleMeasure() {
    if (measurePending) return;
    measurePending = true;
    void nextTick(() => {
      measurePending = false;
      measureAuthors();
    });
  }

  function setAuthorGroup(el: unknown) {
    const next = el as HTMLElement | null;
    if (next === authorGroupEl) return;
    shared.resizeObserver?.disconnect();
    shared.resizeObserver = null;
    authorGroupEl = next;
    if (next && typeof ResizeObserver !== "undefined") {
      shared.resizeObserver = new ResizeObserver(scheduleMeasure);
      shared.resizeObserver.observe(next);
    }
    scheduleMeasure();
  }

  function setMeasure(el: unknown) {
    measureEl = el as HTMLElement | null;
    scheduleMeasure();
  }

  // The label column (52px) plus a 4px gap precede the chips.
  const AUTHOR_LABEL_WIDTH = 56;
  const AUTHOR_GAP = 4;
  const AUTHOR_SELECT_WIDTH = 170;

  function measureAuthors() {
    if (!authorGroupEl || !measureEl || typeof ResizeObserver === "undefined") {
      authorFit.value = null;
      return;
    }
    const widths = Array.from(measureEl.children).map((el) => (el as HTMLElement).offsetWidth);
    const available = authorGroupEl.clientWidth - AUTHOR_LABEL_WIDTH;
    if (available <= 0 || !widths.length || widths.some((width) => width <= 0)) {
      authorFit.value = null;
      return;
    }
    const [allWidth, ...chipWidths] = widths;
    const full = chipWidths.reduce((sum, width) => sum + AUTHOR_GAP + width, allWidth);
    if (full <= available) {
      authorFit.value = chipWidths.length;
      return;
    }
    let used = allWidth + AUTHOR_GAP + AUTHOR_SELECT_WIDTH;
    let fit = 0;
    for (const width of chipWidths) {
      if (used + AUTHOR_GAP + width > available) break;
      used += AUTHOR_GAP + width;
      fit++;
    }
    authorFit.value = fit;
  }

  const hasActiveFilters = computed(() =>
    Boolean(
      repoFilter.value.length ||
      // The text query is available in GitHub and Gitea; providers with an author filter have that separate filter.
      (ui.value?.hasSavedInboxViews && inboxQueryTerms.value.length) ||
      (ui.value?.hasAuthorFilter && authorFilter.value.length) ||
      hideDrafts.value,
    ),
  );

  function matchesActiveFilters(item: InboxItem) {
    if (repoFilter.value.length && !repoFilter.value.includes(repoKey(item))) return false;
    if (hideDrafts.value && isDraftItem(item)) return false;
    if (ui.value?.hasSavedInboxViews && inboxQueryTerms.value.length) {
      const repository = repoKey(item);
      const number = item.pullRequest?.number;
      const text = [
        item.pullRequest?.title,
        repository,
        item.author?.login,
        item.author?.displayName,
        number ? `${repository}#${number}` : "",
      ]
        .join(" ")
        .toLowerCase();
      return inboxQueryTerms.value.every((term) => text.includes(term));
    }
    return !ui.value?.hasAuthorFilter || !authorFilter.value.length || authorFilter.value.includes(authorKey(item));
  }

  function sortItems(items: InboxItem[]): InboxItem[] {
    const byActivity = (a: InboxItem, b: InboxItem) => timeOf(activityOf(b)) - timeOf(activityOf(a));
    if (sortMode.value === "attention") {
      return [...items].sort(
        (a, b) => Number(Boolean(b.hasAttention)) - Number(Boolean(a.hasAttention)) || byActivity(a, b),
      );
    }
    if (sortMode.value === "created") {
      return [...items].sort((a, b) => timeOf(createdOf(b)) - timeOf(createdOf(a)) || byActivity(a, b));
    }
    return [...items].sort(byActivity);
  }

  function isCollapsed(groupKey: string) {
    return collapsedGroups.has(groupKey);
  }

  function toggleGroup(groupKey: string) {
    if (!collapsedGroups.delete(groupKey)) collapsedGroups.add(groupKey);
  }

  function toggleOlder(groupKey: string) {
    if (!olderOpenGroups.delete(groupKey)) olderOpenGroups.add(groupKey);
  }

  return {
    authorFilter,
    SORT_OPTIONS,
    sortMode,
    hideDrafts,
    inboxQuery,
    savedAuthorNames,
    savedInboxViewsKey,
    savedInboxViews,
    inboxViewName,
    existingInboxView,
    canSaveInboxView,
    readInboxViews,
    saveInboxView,
    removeInboxView,
    inboxViewsOpen,
    inboxViewsMenu,
    setInboxViewsMenu,
    applyInboxView,
    toggled,
    FILTERS_STORAGE_PREFIX,
    loadFilters,
    inboxRoot,
    focusedPr,
    activeTabInfo,
    tabItems,
    repoKey,
    icons,
    olderOpenGroups,
    activityOf,
    repoPrefix,
    repoChips,
    authorOptions,
    authorNameOf,
    visibleAuthors,
    overflowAuthors,
    overflowSelected,
    overflowChipLabel,
    overflowOptions,
    onOverflowPick,
    scheduleMeasure,
    setAuthorGroup,
    setMeasure,
    hasActiveFilters,
    matchesActiveFilters,
    sortItems,
    isCollapsed,
    toggleGroup,
    toggleOlder,
  };
}
