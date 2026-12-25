import { computed, ref, type Ref } from "vue";
import type { BranchTreeNode } from "./BranchTreePane.vue";
import { isRemoteRef, resolveBaseRef } from "./base-ref.js";
import { buildBranchForest, type BranchForestNode } from "./branch-forest.js";

export interface LocalBranch {
  name: string;
  isCurrent: boolean;
  upstream: string;
  ahead: number;
  behind: number;
  lastCommit: string;
  lastSubject: string;
  lastAuthor: string;
  lastRelativeDate: string;
  lastCommitTimestamp: number;
  merged: boolean;
  worktreePath?: string;
}

export interface GraphCommit {
  hash: string;
  shortHash: string;
  parents: string[];
  subject: string;
  author: string;
  relativeDate: string;
  isoDate: string;
  refs: string[];
}

export interface UseBranchTreeOptions {
  props: {
    readonly workspaceId: string;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    readonly snapshot: Record<string, any>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    readonly gitUi: Record<string, any>;
    readonly activeRootPath: string;
    readonly profileId: string;
    readonly baseBranch: string;
    readonly remoteNames: string[];
  };
  search: Ref<string>;
  showLocal: Ref<boolean>;
  showRemotes: Ref<boolean>;
  showTags: Ref<boolean>;
  showMerged: Ref<boolean>;
  branchDateFilter: Ref<"all" | "day" | "week" | "month" | "custom">;
  branchCustomSince: Ref<string>;
  branchSort: Ref<"name" | "newest" | "oldest">;
  historyPreferences: Readonly<Ref<{ favorites: string[] }>>;
  graphRequested: Readonly<Ref<boolean>>;
}

export function useBranchTree(options: UseBranchTreeOptions) {
  const { props, search, showLocal, showRemotes, showTags, showMerged } = options;
  const { branchDateFilter, branchCustomSince, branchSort, historyPreferences, graphRequested } = options;

  // Ctrl/Cmd-click multi-selection of local branches for bulk delete.
  // A plain click clears this; Ctrl/Cmd-click toggles a ref in the set.
  // We keep the Set in a ref and replace it wholesale to ensure reactivity.
  const multiSelectedRefs = ref<Set<string>>(new Set());

  const branchesLoading = computed(() => props.gitUi?.branchesLoading === true);
  const branchesError = computed(() => String(props.gitUi?.branchesError || ""));

  // True while the first branch list AND first graph fetch are both pending —
  // we hide the (empty) panes behind a spinner instead of flashing "No commits
  // found" / "No branches" during the cold start.
  const isInitialLoading = computed(() => {
    const haveBranches = !!props.gitUi?.branchList;
    const haveGraph = (props.gitUi?.graph?.commits?.length ?? 0) > 0 || !!props.gitUi?.graphError;
    return (branchesLoading.value && !haveBranches) || (props.gitUi?.graphLoading === true && !haveGraph);
  });

  interface RemoteBranch {
    name: string;
    remote: string;
    shortName: string;
    lastCommit: string;
    lastSubject: string;
    lastAuthor: string;
    lastRelativeDate: string;
    lastCommitTimestamp: number;
    isDefault: boolean;
  }
  interface TagEntry {
    name: string;
    hash?: string;
    shortHash?: string;
    subject?: string;
  }

  const branchList = computed<{
    current: string;
    upstream: string;
    local: LocalBranch[];
    remotes: RemoteBranch[];
    defaultBranch: string;
    defaultRemote: string;
  }>(() => {
    const bl = props.gitUi?.branchList || {};
    return {
      current: bl.current || "",
      upstream: bl.upstream || "",
      local: (bl.local as LocalBranch[]) || [],
      remotes: (bl.remotes as RemoteBranch[]) || [],
      defaultBranch: bl.defaultBranch || String(props.snapshot?.defaultBranch || ""),
      defaultRemote: bl.defaultRemote || String(props.snapshot?.defaultRemote || ""),
    };
  });

  const tags = computed<TagEntry[]>(() => (props.gitUi?.tags as TagEntry[]) || []);

  const isDirty = computed(() => !!props.snapshot?.dirty);

  const localShortNames = computed(() => new Set(branchList.value.local.map((b) => b.name)));

  // Names of all remotes for the local/remote distinction in BranchSelectPopover.
  // Always merge the parent's prop (from snapshot.remotes) with names observed
  // in branchList.remotes — `git remote -v` may list a subset (e.g. only
  // origin) while the user has tracking branches from other remotes (`vk/…`,
  // `jdoe/…`). Union covers both.
  const effectiveRemoteNames = computed<string[]>(() => {
    const fromProps = props.remoteNames || [];
    const fromBranchList = branchList.value.remotes.map((r) => r.remote);
    return Array.from(new Set([...fromProps, ...fromBranchList].filter(Boolean)));
  });
  const branchTreeStateKey = computed(
    () =>
      `git-branches-expanded:${encodeURIComponent(props.profileId || "default")}:${encodeURIComponent(props.workspaceId)}:${encodeURIComponent(props.activeRootPath || "")}`,
  );

  // --- Build the hierarchical branch tree ----------------------------------
  //
  // Sections:
  //   HEAD          → single node pointing at the current branch
  //   Local         → tree of local branches, split by "/" so feature/foo
  //                   appears under a collapsible "feature" folder
  //   Remote/<r>    → one section per remote name (origin, upstream, …) with
  //                   the same `/`-split sub-tree
  //   Tags          → flat list of tag names
  //
  // `search` filters branch/tag names case-insensitively; folders are kept
  // when at least one descendant matches.

  // Epoch-seconds cutoff for the branch date filter. 0 means "no filter".
  // Custom mode reads the date input as local midnight; invalid input → no
  // filter rather than dropping every branch silently.
  function branchDateCutoff(): number {
    const now = Math.floor(Date.now() / 1000);
    switch (branchDateFilter.value) {
      case "day":
        return now - 86400;
      case "week":
        return now - 7 * 86400;
      case "month":
        return now - 30 * 86400;
      case "custom": {
        if (!branchCustomSince.value) return 0;
        const t = Date.parse(branchCustomSince.value);
        return Number.isNaN(t) ? 0 : Math.floor(t / 1000);
      }
      default:
        return 0;
    }
  }

  const branchTree = computed<BranchTreeNode[]>(() => {
    const q = search.value.trim().toLowerCase();
    const head = branchList.value.current;
    const cutoff = branchDateCutoff();
    const sortMode = branchSort.value;
    const out: BranchTreeNode[] = [];

    if (head) {
      out.push({
        key: "head",
        kind: "section",
        label: "HEAD (Current Branch)",
        icon: "★",
        children: [
          {
            key: `head:${head}`,
            kind: "branch-local",
            label: head,
            ref: head,
            isCurrent: true,
            upstream: branchList.value.upstream,
            children: [],
          },
        ],
      });
    }

    // Build a `/`-split forest from a list of names, via the shared pure
    // helper in ./branch-forest.ts (also used by BranchSelectPopover.vue).
    type ForestEntry = { shortName: string; ref: string; meta: BranchTreeNode["meta"]; kind: BranchTreeNode["kind"] };

    const localEntries: ForestEntry[] = branchList.value.local.map((branch) => ({
      shortName: branch.name,
      ref: branch.name,
      kind: "branch-local",
      meta: {
        ahead: branch.ahead,
        behind: branch.behind,
        upstream: branch.upstream,
        merged: branch.merged,
        lastCommit: branch.lastCommit,
        lastSubject: branch.lastSubject,
        lastAuthor: branch.lastAuthor,
        lastRelativeDate: branch.lastRelativeDate,
        lastCommitTimestamp: branch.lastCommitTimestamp,
        isCurrent: branch.isCurrent,
        ...(branch.worktreePath ? { worktreePath: branch.worktreePath } : {}),
      },
    }));
    const remoteEntries: ForestEntry[] = branchList.value.remotes.map((branch) => ({
      shortName: branch.shortName,
      ref: branch.name,
      kind: "branch-remote",
      meta: {
        remote: branch.remote,
        lastCommit: branch.lastCommit,
        lastSubject: branch.lastSubject,
        lastAuthor: branch.lastAuthor,
        lastRelativeDate: branch.lastRelativeDate,
        lastCommitTimestamp: branch.lastCommitTimestamp,
        hasLocal: localShortNames.value.has(branch.shortName),
        isDefault: branch.isDefault,
      },
    }));

    function toBranchTreeNodes(nodes: BranchForestNode<ForestEntry>[]): BranchTreeNode[] {
      return nodes.map((n) => {
        if (n.kind === "folder") {
          return { key: n.key, kind: "folder", label: n.label, ref: "", children: toBranchTreeNodes(n.children) };
        }
        return {
          key: n.key,
          kind: n.payload.kind,
          label: n.label,
          ref: n.ref,
          isCurrent: n.payload.kind === "branch-local" && n.ref === head,
          meta: n.payload.meta,
          children: [],
        };
      });
    }

    function buildForest(entries: ForestEntry[], keyPrefix: string): BranchTreeNode[] {
      const filtered = q ? entries.filter((e) => e.shortName.toLowerCase().includes(q)) : entries;
      const forest = buildBranchForest(
        filtered.map((entry) => ({ path: entry.shortName, ref: entry.ref, payload: entry })),
        keyPrefix,
        (a, b) => {
          if (sortMode === "newest" || sortMode === "oldest") {
            const ta = a.payload.meta?.lastCommitTimestamp || 0;
            const tb = b.payload.meta?.lastCommitTimestamp || 0;
            if (ta !== tb) return sortMode === "newest" ? tb - ta : ta - tb;
            return a.label.localeCompare(b.label);
          }
          // "name" mode — current branch always floats to the top.
          const aCurrent = a.payload.kind === "branch-local" && a.ref === head;
          const bCurrent = b.payload.kind === "branch-local" && b.ref === head;
          if (aCurrent && !bCurrent) return -1;
          if (!aCurrent && bCurrent) return 1;
          return a.label.localeCompare(b.label);
        },
      );
      return toBranchTreeNodes(forest);
    }

    const important = new Map<
      string,
      { entry: ForestEntry; isDefault: boolean; isBase: boolean; isFavorite: boolean }
    >();
    function passesImportantFilters(entry: ForestEntry): boolean {
      if (entry.kind === "branch-local") {
        if (!showLocal.value || (showMerged.value && !entry.meta?.merged && !entry.meta?.isCurrent)) return false;
        return cutoff === 0 || !!entry.meta?.isCurrent || (entry.meta?.lastCommitTimestamp || 0) >= cutoff;
      }
      if (entry.kind === "branch-remote") {
        return (
          showRemotes.value &&
          (cutoff === 0 ||
            ((entry.meta?.lastCommitTimestamp || 0) > 0 && (entry.meta?.lastCommitTimestamp || 0) >= cutoff))
        );
      }
      return false;
    }
    function addImportant(entry: ForestEntry | undefined, reason: "base" | "favorite" | "default") {
      if (!entry || !passesImportantFilters(entry)) return;
      const identity = `${entry.kind}:${entry.ref}`;
      const current = important.get(identity) || { entry, isDefault: false, isBase: false, isFavorite: false };
      if (reason === "default") current.isDefault = true;
      if (reason === "base") current.isBase = true;
      if (reason === "favorite") current.isFavorite = true;
      important.set(identity, current);
    }

    const defaultRemoteRef =
      branchList.value.defaultRemote && branchList.value.defaultBranch
        ? `${branchList.value.defaultRemote}/${branchList.value.defaultBranch}`
        : "";
    const defaultRemote =
      remoteEntries.find((entry) => entry.ref === defaultRemoteRef) ||
      remoteEntries.find((entry) => entry.meta?.remote === branchList.value.defaultRemote && entry.meta?.isDefault) ||
      remoteEntries.find((entry) => entry.meta?.isDefault);
    if (defaultRemote) addImportant(defaultRemote, "default");
    else
      addImportant(
        localEntries.find((entry) => entry.ref === branchList.value.defaultBranch),
        "default",
      );

    const baseResolution = resolveBaseRef(
      props.baseBranch,
      [...localEntries.map((entry) => entry.ref), ...remoteEntries.map((entry) => entry.ref)],
      effectiveRemoteNames.value,
      branchList.value.defaultRemote,
    );
    const baseEntry = isRemoteRef(baseResolution.opRef, effectiveRemoteNames.value)
      ? remoteEntries.find((entry) => entry.ref === baseResolution.opRef)
      : localEntries.find((entry) => entry.ref === baseResolution.opRef);
    addImportant(baseEntry, "base");

    for (const favorite of historyPreferences.value.favorites) {
      addImportant(
        localEntries.find((entry) => entry.ref === favorite),
        "favorite",
      );
      addImportant(
        remoteEntries.find((entry) => entry.ref === favorite),
        "favorite",
      );
    }

    const importantNodes = Array.from(important.values())
      .filter(({ entry }) => !q || entry.ref.toLowerCase().includes(q))
      .map(
        ({ entry, isDefault, isBase, isFavorite }) =>
          ({
            key: `important:${entry.kind}:${entry.ref}`,
            kind: entry.kind,
            label: entry.ref,
            ref: entry.ref,
            isCurrent: entry.kind === "branch-local" && entry.ref === head,
            meta: { ...entry.meta, isDefault: isDefault || entry.meta?.isDefault, isBase, isFavorite },
            children: [],
          }) satisfies BranchTreeNode,
      );
    if (importantNodes.length) {
      out.push({
        key: "important",
        kind: "section",
        label: "Important",
        icon: "★",
        children: importantNodes,
        meta: { count: importantNodes.length },
      });
    }

    // ---- Local ----
    if (showLocal.value) {
      const locals = localEntries
        .filter((entry) => !showMerged.value || entry.meta?.merged || entry.meta?.isCurrent)
        // Date cutoff: drop branches older than the cutoff EXCEPT the current
        // branch — hiding HEAD while it's still checked out is jarring. A
        // timestamp of 0 means "unknown" (old git output); we drop those when
        // the user has actively asked for a recent-activity filter.
        .filter((entry) => cutoff === 0 || entry.meta?.isCurrent || (entry.meta?.lastCommitTimestamp || 0) >= cutoff);
      const localTree = buildForest(locals, "local");
      if (localTree.length) {
        out.push({
          key: "local",
          kind: "section",
          label: "Local",
          icon: "⌥",
          children: localTree,
          meta: { count: locals.length },
        });
      }
    }

    // ---- Remotes ----
    if (showRemotes.value) {
      const byRemote = new Map<string, ForestEntry[]>();
      for (const r of remoteEntries) {
        // Same cutoff as locals. Remote tips don't have an "isCurrent"
        // escape hatch, so they're filtered strictly.
        if (cutoff !== 0 && !((r.meta?.lastCommitTimestamp || 0) > 0 && (r.meta?.lastCommitTimestamp || 0) >= cutoff))
          continue;
        const remote = String(r.meta?.remote || "");
        const list = byRemote.get(remote) || [];
        list.push(r);
        byRemote.set(remote, list);
      }
      const remoteNames = Array.from(byRemote.keys()).sort();
      for (const remoteName of remoteNames) {
        const entries = byRemote.get(remoteName) || [];
        const subTree = buildForest(entries, `remote:${remoteName}`);
        if (!subTree.length) continue;
        out.push({
          key: `remote:${remoteName}`,
          kind: "section",
          label: `Remote · ${remoteName}`,
          icon: "☁",
          children: subTree,
          meta: { count: entries.length },
        });
      }
    }

    // ---- Tags ----
    const tagNames = showTags.value
      ? tags.value.map((t) => t.name).filter((n) => !q || n.toLowerCase().includes(q))
      : [];
    if (tagNames.length) {
      const mapped = tagNames.map((name) => ({
        shortName: name,
        ref: name,
        kind: "tag" as const,
        meta: { tag: true },
      }));
      out.push({
        key: "tags",
        kind: "section",
        label: "Tags",
        icon: "🏷",
        children: buildForest(mapped, "tag"),
        meta: { count: tagNames.length },
      });
    }

    return out;
  });

  // --- Commit graph state (per-branch filter applied via gitLoadGraph) ----

  const graphLoading = computed(() => props.gitUi?.graphLoading === true);
  const graphLoadingMore = computed(() => props.gitUi?.graphLoadingMore === true);
  const graphPending = computed(() => !graphRequested.value && !props.gitUi?.branchList);
  const graphError = computed(() => String(props.gitUi?.graphError || ""));
  const rawCommits = computed<GraphCommit[]>(() => (props.gitUi?.graph?.commits as GraphCommit[]) || []);
  const head = computed(() => String(props.gitUi?.graph?.head || ""));
  const refs = computed<Record<string, string>>(() => (props.gitUi?.graph?.refs as Record<string, string>) || {});

  return {
    multiSelectedRefs,
    branchesLoading,
    branchesError,
    isInitialLoading,
    branchList,
    tags,
    isDirty,
    effectiveRemoteNames,
    branchTreeStateKey,
    branchTree,
    graphLoading,
    graphLoadingMore,
    graphPending,
    graphError,
    rawCommits,
    head,
    refs,
  };
}
