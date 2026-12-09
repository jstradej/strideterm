/** A row of Combobox.vue. */
export interface ComboboxOption {
  value: string;
  label: string;
  /** Muted secondary text after the label. */
  hint?: string;
}

type ListRepositories = (_payload: { connectionId: string }, _options: { quiet: boolean }) => Promise<unknown>;

interface RepositoryEntry {
  fullName?: unknown;
  defaultBranch?: unknown;
}

// One list per connection for the session, shared by every repository field. A failed load is
// not kept, so the next open retries.
const cache = new Map<string, Promise<ComboboxOption[]>>();

/** Forgets every loaded list (tests). */
export function resetGitHubRepositoryCacheForTests(): void {
  cache.clear();
}

function toOptions(repositories: unknown): ComboboxOption[] {
  if (!Array.isArray(repositories)) return [];
  const seen = new Set<string>();
  const options: ComboboxOption[] = [];
  for (const entry of repositories as RepositoryEntry[]) {
    const fullName = typeof entry?.fullName === "string" ? entry.fullName : "";
    if (!fullName || seen.has(fullName.toLowerCase())) continue;
    seen.add(fullName.toLowerCase());
    options.push({
      value: fullName,
      label: fullName,
      ...(typeof entry.defaultBranch === "string" && entry.defaultBranch && { hint: entry.defaultBranch }),
    });
  }
  return options.sort((a, b) => a.value.localeCompare(b.value));
}

/** The connection's repositories as combobox options; concurrent callers share one request. */
export function loadGitHubRepositoryOptions(connectionId: string, list: ListRepositories): Promise<ComboboxOption[]> {
  const cached = cache.get(connectionId);
  if (cached) return cached;
  const request = Promise.resolve()
    // The field shows a failed load itself, so a remote client raises no request-issue banner for it.
    .then(() => list({ connectionId }, { quiet: true }))
    .then(
      (result) => toOptions((result as { repositories?: unknown } | undefined)?.repositories),
      (error: unknown) => {
        cache.delete(connectionId);
        throw error;
      },
    );
  cache.set(connectionId, request);
  return request;
}
