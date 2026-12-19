import type { InjectionKey, ShallowRef } from "vue";

export const quickOpenKey: InjectionKey<() => void> = Symbol("quick-open");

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
