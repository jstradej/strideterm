import type { InjectionKey, Ref, ShallowRef } from "vue";

// Opens the central search. Without a source it starts in Files, or in Sessions when the workspace has no folder.
export const quickOpenKey: InjectionKey<(source?: string) => void> = Symbol("quick-open");

// Only the workspace header registers issue search. The separate Inbox keeps its own filters and drafts.
export interface IssueSource {
  value: string;
  label: string;
}
export interface IssueSearch {
  readonly sources: readonly IssueSource[];
  open(source?: string): void;
  leave(): boolean;
}
export const issueSearchKey: InjectionKey<ShallowRef<IssueSearch | null>> = Symbol("issue-search");
// Every source the central search can switch to, in tab order.
export const searchSourcesKey: InjectionKey<Readonly<Ref<readonly IssueSource[]>>> = Symbol("search-sources");

export function parseFileQuery(input: string) {
  let query = input.trim();
  const coordinates: number[] = [];
  for (let i = 0; i < 2; i++) {
    const colon = query.lastIndexOf(":");
    if (colon < 0) break;
    const value = query.slice(colon + 1);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) break;
    coordinates.unshift(Math.max(1, Number(value)));
    query = query.slice(0, colon);
  }
  return {
    query: query.replaceAll("\\", "/").replace(/^\.\//, "").trim(),
    line: coordinates[0],
    column: coordinates[1],
  };
}

export type { FileMatch } from "../../electron/shared/file-search.js";
