import { z } from "zod";
import { gitHubWorkItemOrigin } from "./github-work-item.js";

export const gitHubProjectDraftIdentitySchema = z.strictObject({
  connectionId: z.string().min(1).max(200),
  origin: z
    .string()
    .max(512)
    .refine((value) => gitHubWorkItemOrigin(value) === value),
  projectId: z.string().min(1).max(500),
  itemId: z.string().min(1).max(500),
});
export type GitHubProjectDraftIdentity = z.infer<typeof gitHubProjectDraftIdentitySchema>;

export function sameGitHubProjectDraft(
  a: GitHubProjectDraftIdentity | undefined,
  b: GitHubProjectDraftIdentity,
): boolean {
  return Boolean(
    a &&
    a.connectionId === b.connectionId &&
    a.origin === b.origin &&
    a.projectId === b.projectId &&
    a.itemId === b.itemId,
  );
}

export const gitHubProjectPageRetryMessage = "GitHub could not load more cards. Try this page again.";

export interface SavedGitHubProject {
  projectId: string;
  viewId?: string;
  title: string;
  viewName?: string;
  layout?: "BOARD_LAYOUT" | "TABLE_LAYOUT" | "ROADMAP_LAYOUT";
  url: string;
  accountId: string;
}

export interface GitHubProjectBoard {
  title: string;
  url: string;
  viewer: string;
  viewerCanUpdate?: boolean;
  layout?: "BOARD_LAYOUT" | "TABLE_LAYOUT" | "ROADMAP_LAYOUT";
  fields: Array<{ id: string; name: string; options: Array<{ id: string; name: string }> }>;
  items: Array<{
    id: string;
    type: "ISSUE" | "PULL_REQUEST" | "DRAFT_ISSUE";
    contentId?: string;
    title: string;
    url?: string;
    number?: number;
    repository?: string;
    draft?: boolean;
    draftDetail?: { body: string; truncated: boolean; author?: string };
    assignees: string[];
    fields: Record<string, string>;
    fieldsPartial: boolean;
  }>;
  sourceDraft?: GitHubProjectBoard["items"][number];
  hiddenItemIds?: string[];
  partial: boolean;
  nextCursor: string | null;
}

export interface GitHubProjectFieldChange {
  itemId: string;
  expectedItemType?: GitHubProjectBoard["items"][number]["type"];
  expectedContentId?: string;
  fieldId: string;
  fieldName: string;
  expectedOptionId: string | null;
  expectedOptionName: string | null;
  targetOptionId: string | null;
  targetOptionName: string | null;
}

export type GitHubProjectFieldChangeResult = (
  | { state: "confirmed" | "conflict"; optionId: string | null }
  | { state: "rejected"; optionId: string | null; rejectionMessage?: string }
  | { state: "uncertain"; optionId?: string | null }
) & { viewerCanUpdate?: false; fieldChanged?: true };
